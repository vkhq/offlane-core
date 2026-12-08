// SPDX-License-Identifier: GPL-3.0-or-later
// What the launcher needs to quit apps left unused: being told as each app
// comes to the front, which processes are playing sound, and whether an
// app has a document with unsaved changes. NSWorkspace tells of the app in
// front on the main thread, which is the one Node calls these on; Core
// Audio's list of processes needs macOS 14; unsaved changes are read
// through Accessibility. Built into launcher_native.node with
// launcher_native.mm, which registers it.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreAudio/CoreAudio.h>
#include <node_api.h>
#include <vector>

static napi_value IdleBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
static napi_value IdleNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }

// What is called when an app comes to the front, and what tells of it;
// both null while nothing watches.
static napi_threadsafe_function gActivated = nullptr;
static id gActivationObserver = nil;

// Called on Node's thread with the process id carried as the data.
static void CallActivated(napi_env env, napi_value fn, void *context, void *data) {
  if (!env || !fn) return;
  napi_value pid, undefined;
  napi_create_double(env, (double)(intptr_t)data, &pid);
  napi_get_undefined(env, &undefined);
  napi_call_function(env, undefined, fn, 1, &pid, nullptr);
}

// watchActivations(fn): calls fn(pid) each time an app comes to the front,
// in place of any function given before. watchActivations(null) stops.
// Whether it now watches.
static napi_value WatchActivations(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    if (gActivationObserver) {
      [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:gActivationObserver];
      gActivationObserver = nil;
    }
    if (gActivated) {
      napi_release_threadsafe_function(gActivated, napi_tsfn_abort);
      gActivated = nullptr;
    }
    napi_valuetype type = napi_undefined;
    if (argc < 1 || napi_typeof(env, argv[0], &type) != napi_ok || type != napi_function) return IdleBool(env, false);
    napi_value name; napi_create_string_utf8(env, "appActivated", NAPI_AUTO_LENGTH, &name);
    napi_threadsafe_function fn = nullptr;
    if (napi_create_threadsafe_function(env, argv[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr, CallActivated, &fn) != napi_ok) {
      return IdleBool(env, false);
    }
    // Watching alone doesn't keep the process running.
    napi_unref_threadsafe_function(env, fn);
    gActivated = fn;
    gActivationObserver = [NSWorkspace.sharedWorkspace.notificationCenter
        addObserverForName:NSWorkspaceDidActivateApplicationNotification
                    object:nil
                     queue:nil
                usingBlock:^(NSNotification *note) {
                  NSRunningApplication *app = note.userInfo[NSWorkspaceApplicationKey];
                  if (!app || !gActivated) return;
                  napi_call_threadsafe_function(gActivated, (void *)(intptr_t)app.processIdentifier, napi_tsfn_nonblocking);
                }];
    return IdleBool(env, true);
  }
}

// soundPlayers(): [{ pid, bundleId }, …], the processes sending sound to an
// output now; null where Core Audio can't list them, as before macOS 14.
static napi_value SoundPlayers(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    if (@available(macOS 14.0, *)) {
      AudioObjectPropertyAddress listed = {kAudioHardwarePropertyProcessObjectList, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
      UInt32 size = 0;
      if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &listed, 0, nullptr, &size) != noErr) return IdleNull(env);
      std::vector<AudioObjectID> processes(size / sizeof(AudioObjectID));
      if (!processes.empty() &&
          AudioObjectGetPropertyData(kAudioObjectSystemObject, &listed, 0, nullptr, &size, processes.data()) != noErr) {
        return IdleNull(env);
      }
      processes.resize(size / sizeof(AudioObjectID));
      napi_value list; napi_create_array(env, &list);
      uint32_t place = 0;
      for (AudioObjectID process : processes) {
        AudioObjectPropertyAddress output = {kAudioProcessPropertyIsRunningOutput, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
        UInt32 running = 0, length = sizeof running;
        if (AudioObjectGetPropertyData(process, &output, 0, nullptr, &length, &running) != noErr || !running) continue;
        AudioObjectPropertyAddress pidOf = {kAudioProcessPropertyPID, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
        pid_t pid = -1; length = sizeof pid;
        if (AudioObjectGetPropertyData(process, &pidOf, 0, nullptr, &length, &pid) != noErr || pid <= 0) continue;
        AudioObjectPropertyAddress bundleOf = {kAudioProcessPropertyBundleID, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
        CFStringRef bundle = nullptr; length = sizeof bundle;
        NSString *bundleId = @"";
        if (AudioObjectGetPropertyData(process, &bundleOf, 0, nullptr, &length, &bundle) == noErr && bundle) {
          bundleId = CFBridgingRelease(bundle);
        }
        napi_value one, pidValue, idValue; napi_create_object(env, &one);
        napi_create_double(env, pid, &pidValue);
        napi_create_string_utf8(env, bundleId.UTF8String ?: "", NAPI_AUTO_LENGTH, &idValue);
        napi_set_named_property(env, one, "pid", pidValue);
        napi_set_named_property(env, one, "bundleId", idValue);
        napi_set_element(env, list, place++, one);
      }
      return list;
    }
    return IdleNull(env);
  }
}

// Whether a window says its content has changed since it was saved. AppKit
// says so of a document's window, titled or not: an untitled one has no
// AXDocument, so that isn't asked for.
static bool WindowEdited(AXUIElementRef window) {
  const CFStringRef attributes[] = {CFSTR("AXEdited"), CFSTR("AXIsEdited")};
  for (CFStringRef attribute : attributes) {
    CFTypeRef value = nullptr;
    if (AXUIElementCopyAttributeValue(window, attribute, &value) != kAXErrorSuccess || !value) continue;
    bool edited = CFGetTypeID(value) == CFBooleanGetTypeID() && CFBooleanGetValue((CFBooleanRef)value);
    CFRelease(value);
    if (edited) return true;
  }
  return false;
}

// editedDocument(pid): whether any of the app's windows has unsaved
// changes; null without Accessibility, for anything that isn't another
// process's id, and where the app doesn't answer.
static napi_value EditedDocument(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    napi_valuetype type = napi_undefined;
    int32_t pid = 0;
    if (argc < 1 || napi_typeof(env, argv[0], &type) != napi_ok || type != napi_number ||
        napi_get_value_int32(env, argv[0], &pid) != napi_ok || pid <= 0 || pid == getpid()) {
      return IdleNull(env);
    }
    if (!AXIsProcessTrusted()) return IdleNull(env);
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    if (!app) return IdleNull(env);
    // An app that hangs isn't waited on long: it is then left open.
    AXUIElementSetMessagingTimeout(app, 0.5);
    CFArrayRef windows = nullptr;
    AXError error = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, (CFTypeRef *)&windows);
    CFRelease(app);
    if (error == kAXErrorNoValue) return IdleBool(env, false);
    if (error != kAXErrorSuccess || !windows) return IdleNull(env);
    bool edited = false;
    for (CFIndex at = 0; at < CFArrayGetCount(windows) && !edited; at++) {
      edited = WindowEdited((AXUIElementRef)CFArrayGetValueAtIndex(windows, at));
    }
    CFRelease(windows);
    return IdleBool(env, edited);
  }
}

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterIdleApps(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"watchActivations", WatchActivations},
      {"soundPlayers", SoundPlayers},
      {"editedDocument", EditedDocument}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
