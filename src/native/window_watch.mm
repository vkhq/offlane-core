// SPDX-License-Identifier: GPL-3.0-or-later
// Watching apps' windows, for quitting an app as its last window closes:
// which apps run with a Dock icon, word as one starts or ends, and, through
// Accessibility, word as one of an app's windows opens or closes and how
// many it has. Nothing here quits anything: that is decided in
// shared/launcher/lastWindow.ts and done with app_control.mm's quitApp.
//
// Accessibility observers send their word on the run loop they are added
// to, the main one, which is the thread Node runs JavaScript on in Electron;
// it is still handed over through a thread-safe function, as displays.mm
// does, so it is never called into JavaScript from inside macOS's callback.
// Built into launcher_native.node with launcher_native.mm, which registers
// it.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <node_api.h>

#include <map>

namespace {

// How long one question to the other app may take before it is given up.
constexpr float kAskSeconds = 0.25f;

napi_value WatchNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
napi_value WatchBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
napi_value WatchNum(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }
napi_value WatchStr(napi_env env, NSString *s) {
  const char *utf8 = s.UTF8String;
  napi_value v; napi_create_string_utf8(env, utf8 ?: "", NAPI_AUTO_LENGTH, &v); return v;
}

bool PidOf(napi_env env, napi_value value, pid_t *pid) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_number) return false;
  int32_t n = 0;
  if (napi_get_value_int32(env, value, &n) != napi_ok || n <= 0 || n == getpid()) return false;
  *pid = n;
  return true;
}

// ---- The apps

// regularApps(): [{ pid, bundleId }, …] of the apps that run with a Dock
// icon. Apps that live in the menu bar, and background agents, are left
// out: they have no last window to close.
napi_value RegularApps(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value list; napi_create_array(env, &list);
    uint32_t place = 0;
    for (NSRunningApplication *app in NSWorkspace.sharedWorkspace.runningApplications) {
      if (app.activationPolicy != NSApplicationActivationPolicyRegular || app.terminated) continue;
      if (app.processIdentifier == getpid()) continue;
      napi_value one; napi_create_object(env, &one);
      napi_set_named_property(env, one, "pid", WatchNum(env, app.processIdentifier));
      napi_set_named_property(env, one, "bundleId", WatchStr(env, app.bundleIdentifier ?: @""));
      napi_set_element(env, list, place++, one);
    }
    return list;
  }
}

napi_threadsafe_function gAppsChanged = nullptr;
id gLaunched = nil;
id gEnded = nil;

void StopApps() {
  NSNotificationCenter *centre = NSWorkspace.sharedWorkspace.notificationCenter;
  if (gLaunched) [centre removeObserver:gLaunched];
  if (gEnded) [centre removeObserver:gEnded];
  gLaunched = nil;
  gEnded = nil;
  if (gAppsChanged) napi_release_threadsafe_function(gAppsChanged, napi_tsfn_abort);
  gAppsChanged = nullptr;
}

// watchApps(fn): calls fn, with nothing, each time an app starts or ends,
// in place of any function given before; watchApps(null) stops. Whether it
// now watches.
napi_value WatchApps(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    StopApps();
    napi_valuetype type = napi_undefined;
    if (argc < 1 || napi_typeof(env, argv[0], &type) != napi_ok || type != napi_function) return WatchBool(env, false);
    napi_value name; napi_create_string_utf8(env, "appsChanged", NAPI_AUTO_LENGTH, &name);
    napi_threadsafe_function fn = nullptr;
    if (napi_create_threadsafe_function(env, argv[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr, nullptr, &fn) != napi_ok) {
      return WatchBool(env, false);
    }
    // Watching alone doesn't keep the process running.
    napi_unref_threadsafe_function(env, fn);
    gAppsChanged = fn;
    NSNotificationCenter *centre = NSWorkspace.sharedWorkspace.notificationCenter;
    void (^tell)(NSNotification *) = ^(NSNotification *note) {
      if (gAppsChanged) napi_call_threadsafe_function(gAppsChanged, nullptr, napi_tsfn_nonblocking);
    };
    gLaunched = [centre addObserverForName:NSWorkspaceDidLaunchApplicationNotification object:nil queue:nil usingBlock:tell];
    gEnded = [centre addObserverForName:NSWorkspaceDidTerminateApplicationNotification object:nil queue:nil usingBlock:tell];
    return WatchBool(env, true);
  }
}

// ---- The windows

napi_threadsafe_function gWindowsChanged = nullptr;
// One observer for each app watched, by process id.
std::map<pid_t, AXObserverRef> gObservers;

// Hands the process id over to JavaScript as a number.
void CallWithPid(napi_env env, napi_value fn, void *context, void *data) {
  if (!env || !fn) return;
  napi_value undefined; napi_get_undefined(env, &undefined);
  napi_value pid = WatchNum(env, (double)(intptr_t)data);
  napi_call_function(env, undefined, fn, 1, &pid, nullptr);
}

void Changed(AXObserverRef observer, AXUIElementRef element, CFStringRef notification, void *refcon) {
  // A window that opens is watched for its closing too.
  if (CFEqual(notification, kAXWindowCreatedNotification)) {
    AXObserverAddNotification(observer, element, kAXUIElementDestroyedNotification, refcon);
  }
  if (gWindowsChanged) napi_call_threadsafe_function(gWindowsChanged, refcon, napi_tsfn_nonblocking);
}

void Unobserve(pid_t pid) {
  auto found = gObservers.find(pid);
  if (found == gObservers.end()) return;
  CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(found->second), kCFRunLoopDefaultMode);
  CFRelease(found->second);
  gObservers.erase(found);
}

// watchWindows(fn): calls fn with an app's process id each time one of its
// windows watched opens or closes, in place of any function given before;
// watchWindows(null) stops, and lets go of every app watched. Whether it
// now watches.
napi_value WatchWindows(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (gWindowsChanged) {
    napi_release_threadsafe_function(gWindowsChanged, napi_tsfn_abort);
    gWindowsChanged = nullptr;
  }
  napi_valuetype type = napi_undefined;
  if (argc < 1 || napi_typeof(env, argv[0], &type) != napi_ok || type != napi_function) {
    while (!gObservers.empty()) Unobserve(gObservers.begin()->first);
    return WatchBool(env, false);
  }
  napi_value name; napi_create_string_utf8(env, "windowsChanged", NAPI_AUTO_LENGTH, &name);
  napi_threadsafe_function fn = nullptr;
  if (napi_create_threadsafe_function(env, argv[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr, CallWithPid, &fn) != napi_ok) {
    return WatchBool(env, false);
  }
  napi_unref_threadsafe_function(env, fn);
  gWindowsChanged = fn;
  return WatchBool(env, true);
}

// observeWindows(pid): watches an app's windows opening and closing;
// whether it now does. Needs Accessibility.
napi_value ObserveWindows(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    pid_t pid = 0;
    if (argc < 1 || !PidOf(env, argv[0], &pid) || !AXIsProcessTrusted() || !gWindowsChanged) return WatchBool(env, false);
    if (gObservers.count(pid)) return WatchBool(env, true);
    AXObserverRef observer = nullptr;
    if (AXObserverCreate(pid, Changed, &observer) != kAXErrorSuccess || !observer) return WatchBool(env, false);
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    if (!app) {
      CFRelease(observer);
      return WatchBool(env, false);
    }
    AXUIElementSetMessagingTimeout(app, kAskSeconds);
    void *refcon = (void *)(intptr_t)pid;
    bool ok = AXObserverAddNotification(observer, app, kAXWindowCreatedNotification, refcon) == kAXErrorSuccess;
    CFTypeRef windows = nullptr;
    if (ok && AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &windows) == kAXErrorSuccess && windows &&
        CFGetTypeID(windows) == CFArrayGetTypeID()) {
      for (CFIndex at = 0; at < CFArrayGetCount((CFArrayRef)windows); at++) {
        CFTypeRef window = CFArrayGetValueAtIndex((CFArrayRef)windows, at);
        if (window && CFGetTypeID(window) == AXUIElementGetTypeID()) {
          AXObserverAddNotification(observer, (AXUIElementRef)window, kAXUIElementDestroyedNotification, refcon);
        }
      }
    }
    if (windows) CFRelease(windows);
    CFRelease(app);
    if (!ok) {
      CFRelease(observer);
      return WatchBool(env, false);
    }
    CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), kCFRunLoopDefaultMode);
    gObservers[pid] = observer;
    return WatchBool(env, true);
  }
}

// unobserveWindows(pid): stops watching an app's windows.
napi_value UnobserveWindows(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  pid_t pid = 0;
  if (argc >= 1 && PidOf(env, argv[0], &pid)) Unobserve(pid);
  return WatchNull(env);
}

// windowCount(pid): how many standard windows an app has, minimised ones
// among them; null without Accessibility, or where it doesn't answer.
napi_value WindowCount(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    pid_t pid = 0;
    if (argc < 1 || !PidOf(env, argv[0], &pid) || !AXIsProcessTrusted()) return WatchNull(env);
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    if (!app) return WatchNull(env);
    AXUIElementSetMessagingTimeout(app, kAskSeconds);
    CFTypeRef windows = nullptr;
    AXError error = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &windows);
    CFRelease(app);
    if (error != kAXErrorSuccess || !windows || CFGetTypeID(windows) != CFArrayGetTypeID()) {
      if (windows) CFRelease(windows);
      // An app with no windows at all may answer that it has no value.
      return error == kAXErrorNoValue ? WatchNum(env, 0) : WatchNull(env);
    }
    double count = 0;
    for (CFIndex at = 0; at < CFArrayGetCount((CFArrayRef)windows); at++) {
      CFTypeRef window = CFArrayGetValueAtIndex((CFArrayRef)windows, at);
      if (!window || CFGetTypeID(window) != AXUIElementGetTypeID()) continue;
      AXUIElementSetMessagingTimeout((AXUIElementRef)window, kAskSeconds);
      CFTypeRef subrole = nullptr;
      if (AXUIElementCopyAttributeValue((AXUIElementRef)window, kAXSubroleAttribute, &subrole) == kAXErrorSuccess && subrole) {
        if (CFGetTypeID(subrole) == CFStringGetTypeID() && CFEqual(subrole, kAXStandardWindowSubrole)) count++;
        CFRelease(subrole);
      }
    }
    CFRelease(windows);
    return WatchNum(env, count);
  }
}

}  // namespace

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterWindowWatch(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"regularApps", RegularApps},       {"watchApps", WatchApps},
      {"watchWindows", WatchWindows},     {"observeWindows", ObserveWindows},
      {"unobserveWindows", UnobserveWindows}, {"windowCount", WindowCount}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
