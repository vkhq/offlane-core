// SPDX-License-Identifier: GPL-3.0-or-later
// Window List's part of the native module: every window the system lists,
// with what Accessibility says of each, and raising, closing, minimising
// and moving one window. The system's list says which app a window is of,
// its layer, its place and whether it is on screen, but its title only
// with Screen Recording; Accessibility gives the titles and states of an
// app's windows on the Space shown now, and is matched to the system's
// list by where each window is. A picture of a window is taken with
// ScreenCaptureKit (macOS 14 and later), only with Screen Recording.
// Everything that asks another app, or waits, is done on a worker thread,
// never on the one Node runs JavaScript on. What is listed is handed back
// as plain data for shared/windows/windowList.ts to check, since other
// apps wrote all of it. Built into launcher_native.node with
// launcher_native.mm, which registers it.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <node_api.h>

#include <chrono>
#include <cmath>
#include <map>
#include <string>
#include <vector>

namespace {

// How long one question to another app may take before it is given up.
constexpr float kAskSeconds = 0.25f;
// The most windows listed, whatever the system holds.
constexpr size_t kMaxWindows = 1000;
// How far apart two frames may be and still be one window's, in points.
constexpr double kSameFrame = 1.0;
// How long a picture of a window is waited for.
constexpr int64_t kPictureSeconds = 3;

napi_value WinNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
napi_value WinBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
napi_value WinNum(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }
napi_value WinStr(napi_env env, const std::string &text) {
  napi_value v; napi_create_string_utf8(env, text.c_str(), text.size(), &v); return v;
}

std::string Utf8(CFTypeRef value) {
  if (!value || CFGetTypeID(value) != CFStringGetTypeID()) return "";
  const char *text = [(__bridge NSString *)value UTF8String];
  return text ? std::string(text) : std::string();
}

std::string Utf8(NSString *value) {
  const char *text = value.UTF8String;
  return text ? std::string(text) : std::string();
}

bool PidArg(napi_env env, napi_value value, pid_t *pid) {
  int32_t n = 0;
  if (napi_get_value_int32(env, value, &n) != napi_ok || n <= 0) return false;
  *pid = n;
  return true;
}

bool WindowArg(napi_env env, napi_value value, uint32_t *id) {
  double n = 0;
  if (napi_get_value_double(env, value, &n) != napi_ok || !(n > 0) || n > UINT32_MAX || n != std::floor(n)) {
    return false;
  }
  *id = (uint32_t)n;
  return true;
}

// An attribute's value, which the caller releases; null for none.
CFTypeRef Copy(AXUIElementRef element, CFStringRef attribute) {
  CFTypeRef value = nullptr;
  if (AXUIElementCopyAttributeValue(element, attribute, &value) != kAXErrorSuccess) return nullptr;
  return value;
}

bool IsTrue(AXUIElementRef element, CFStringRef attribute) {
  CFTypeRef value = Copy(element, attribute);
  bool yes = value && CFGetTypeID(value) == CFBooleanGetTypeID() && CFBooleanGetValue((CFBooleanRef)value);
  if (value) CFRelease(value);
  return yes;
}

// Where a window is; false if the app doesn't say.
bool FrameOf(AXUIElementRef window, CGRect *frame) {
  CFTypeRef position = Copy(window, kAXPositionAttribute);
  CFTypeRef size = Copy(window, kAXSizeAttribute);
  CGPoint at = CGPointZero; CGSize extent = CGSizeZero;
  bool ok = position && size && CFGetTypeID(position) == AXValueGetTypeID() &&
            CFGetTypeID(size) == AXValueGetTypeID() &&
            AXValueGetValue((AXValueRef)position, kAXValueTypeCGPoint, &at) &&
            AXValueGetValue((AXValueRef)size, kAXValueTypeCGSize, &extent);
  if (position) CFRelease(position);
  if (size) CFRelease(size);
  if (ok) *frame = CGRectMake(at.x, at.y, extent.width, extent.height);
  return ok;
}

bool SameFrame(CGRect a, CGRect b) {
  return std::fabs(a.origin.x - b.origin.x) <= kSameFrame && std::fabs(a.origin.y - b.origin.y) <= kSameFrame &&
         std::fabs(a.size.width - b.size.width) <= kSameFrame &&
         std::fabs(a.size.height - b.size.height) <= kSameFrame;
}

// An app's windows as Accessibility lists them, which the caller releases;
// null for none.
CFArrayRef CopyWindows(AXUIElementRef app) {
  CFTypeRef value = Copy(app, kAXWindowsAttribute);
  if (value && CFGetTypeID(value) != CFArrayGetTypeID()) {
    CFRelease(value);
    return nullptr;
  }
  return (CFArrayRef)value;
}

// ---- Listing

// What Accessibility says of one of an app's windows.
struct AXInfo {
  CGRect frame;
  std::string title;
  bool minimised = false;
  bool resizable = true;
  bool fullScreen = false;
  bool used = false;
};

// One window of the system's list, with what was matched to it.
struct Listed {
  uint32_t id = 0;
  pid_t pid = 0;
  int layer = 0;
  CGRect frame;
  double alpha = 1;
  bool onScreen = false;
  std::string title;
  bool minimised = false;
  bool resizable = true;
  bool fullScreen = false;
};

// What is known of an app with windows.
struct AppInfo {
  std::string name;
  std::string bundleId;
  bool regular = false;
  bool hidden = false;
};

struct ListRead {
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  double budgetMs = 0;
  bool listed = false;
  std::vector<Listed> windows;
  std::map<pid_t, AppInfo> apps;
};

int IntIn(NSDictionary *info, CFStringRef key, int otherwise) {
  id value = info[(__bridge NSString *)key];
  return [value isKindOfClass:NSNumber.class] ? [value intValue] : otherwise;
}

void ListWindows(napi_env env, void *data) {
  ListRead *read = static_cast<ListRead *>(data);
  @autoreleasepool {
    auto started = std::chrono::steady_clock::now();
    auto spent = [&] {
      return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
    };
    CFArrayRef all = CGWindowListCopyWindowInfo(kCGWindowListOptionAll | kCGWindowListExcludeDesktopElements,
                                                kCGNullWindowID);
    if (!all) return;
    read->listed = true;
    NSArray *list = (__bridge_transfer NSArray *)all;
    for (NSDictionary *info in list) {
      if (read->windows.size() >= kMaxWindows) break;
      if (![info isKindOfClass:NSDictionary.class]) continue;
      Listed one;
      one.layer = IntIn(info, kCGWindowLayer, -1);
      // Only the ordinary windows' layer: menus, the menu bar, the Dock
      // and the panels above them are of no use here.
      if (one.layer != 0) continue;
      one.id = (uint32_t)IntIn(info, kCGWindowNumber, 0);
      one.pid = IntIn(info, kCGWindowOwnerPID, 0);
      NSDictionary *bounds = info[(__bridge NSString *)kCGWindowBounds];
      if (!one.id || one.pid <= 0 || ![bounds isKindOfClass:NSDictionary.class] ||
          !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &one.frame)) {
        continue;
      }
      NSNumber *alpha = info[(__bridge NSString *)kCGWindowAlpha];
      if ([alpha isKindOfClass:NSNumber.class]) one.alpha = alpha.doubleValue;
      NSNumber *onScreen = info[(__bridge NSString *)kCGWindowIsOnscreen];
      one.onScreen = [onScreen isKindOfClass:NSNumber.class] && onScreen.boolValue;
      // Given only with Screen Recording.
      NSString *name = info[(__bridge NSString *)kCGWindowName];
      if ([name isKindOfClass:NSString.class]) one.title = Utf8(name);
      if (!read->apps.count(one.pid)) {
        AppInfo app;
        NSRunningApplication *running = [NSRunningApplication runningApplicationWithProcessIdentifier:one.pid];
        NSString *owner = info[(__bridge NSString *)kCGWindowOwnerName];
        app.name = Utf8(running.localizedName ?: ([owner isKindOfClass:NSString.class] ? owner : @""));
        app.bundleId = Utf8(running.bundleIdentifier ?: @"");
        app.regular = running && running.activationPolicy == NSApplicationActivationPolicyRegular;
        app.hidden = running && running.hidden;
        read->apps[one.pid] = app;
      }
      read->windows.push_back(one);
    }
    // What Accessibility says of each app's windows, while the budget lasts:
    // past it, the windows still listed have only what the system said.
    if (!AXIsProcessTrusted()) return;
    for (auto &[pid, app] : read->apps) {
      if (!app.regular) continue;
      if (spent() > read->budgetMs) break;
      AXUIElementRef element = AXUIElementCreateApplication(pid);
      if (!element) continue;
      AXUIElementSetMessagingTimeout(element, kAskSeconds);
      CFArrayRef windows = CopyWindows(element);
      CFRelease(element);
      if (!windows) continue;
      std::vector<AXInfo> infos;
      for (CFIndex at = 0; at < CFArrayGetCount(windows); at++) {
        AXUIElementRef window = (AXUIElementRef)CFArrayGetValueAtIndex(windows, at);
        if (!window || CFGetTypeID(window) != AXUIElementGetTypeID()) continue;
        AXUIElementSetMessagingTimeout(window, kAskSeconds);
        AXInfo info;
        if (!FrameOf(window, &info.frame)) continue;
        CFTypeRef title = Copy(window, kAXTitleAttribute);
        info.title = Utf8(title);
        if (title) CFRelease(title);
        info.minimised = IsTrue(window, kAXMinimizedAttribute);
        info.fullScreen = IsTrue(window, CFSTR("AXFullScreen"));
        Boolean settable = true;
        if (AXUIElementIsAttributeSettable(window, kAXSizeAttribute, &settable) == kAXErrorSuccess) {
          info.resizable = settable;
        }
        infos.push_back(info);
      }
      CFRelease(windows);
      // Each of the app's windows the system listed takes the one
      // Accessibility put in the same place, the one of the same title
      // where two are.
      for (Listed &one : read->windows) {
        if (one.pid != pid) continue;
        AXInfo *best = nullptr;
        for (AXInfo &info : infos) {
          if (info.used || !SameFrame(info.frame, one.frame)) continue;
          if (!best || (!one.title.empty() && info.title == one.title)) best = &info;
          if (!one.title.empty() && info.title == one.title) break;
        }
        if (!best) continue;
        best->used = true;
        if (one.title.empty()) one.title = best->title;
        one.minimised = best->minimised;
        one.resizable = best->resizable;
        one.fullScreen = best->fullScreen;
      }
    }
  }
}

void ListDone(napi_env env, napi_status status, void *data) {
  ListRead *read = static_cast<ListRead *>(data);
  napi_value answer = WinNull(env);
  if (status == napi_ok && read->listed) {
    napi_create_array_with_length(env, read->windows.size(), &answer);
    uint32_t place = 0;
    for (const Listed &one : read->windows) {
      const AppInfo &app = read->apps[one.pid];
      napi_value window; napi_create_object(env, &window);
      napi_set_named_property(env, window, "id", WinNum(env, one.id));
      napi_set_named_property(env, window, "pid", WinNum(env, one.pid));
      napi_set_named_property(env, window, "app", WinStr(env, app.name));
      napi_set_named_property(env, window, "bundleId", WinStr(env, app.bundleId));
      napi_set_named_property(env, window, "regular", WinBool(env, app.regular));
      napi_set_named_property(env, window, "hidden", WinBool(env, app.hidden));
      napi_set_named_property(env, window, "layer", WinNum(env, one.layer));
      napi_set_named_property(env, window, "x", WinNum(env, one.frame.origin.x));
      napi_set_named_property(env, window, "y", WinNum(env, one.frame.origin.y));
      napi_set_named_property(env, window, "width", WinNum(env, one.frame.size.width));
      napi_set_named_property(env, window, "height", WinNum(env, one.frame.size.height));
      napi_set_named_property(env, window, "alpha", WinNum(env, one.alpha));
      napi_set_named_property(env, window, "onScreen", WinBool(env, one.onScreen));
      napi_set_named_property(env, window, "title", WinStr(env, one.title));
      napi_set_named_property(env, window, "minimised", WinBool(env, one.minimised));
      napi_set_named_property(env, window, "resizable", WinBool(env, one.resizable));
      napi_set_named_property(env, window, "fullScreen", WinBool(env, one.fullScreen));
      napi_set_element(env, answer, place++, window);
    }
  }
  napi_resolve_deferred(env, read->deferred, answer);
  napi_delete_async_work(env, read->work);
  delete read;
}

// windowList(budgetMs): a promise of the windows, front to back for those
// on screen, or of null if the system didn't list them.
napi_value WindowListFn(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  ListRead *read = new ListRead();
  napi_value promise;
  napi_create_promise(env, &read->deferred, &promise);
  double budget = 0;
  if (argc < 1 || napi_get_value_double(env, argv[0], &budget) != napi_ok || !(budget > 0)) {
    napi_resolve_deferred(env, read->deferred, WinNull(env));
    delete read;
    return promise;
  }
  // Never longer than ten seconds, whatever is asked.
  read->budgetMs = budget < 10000 ? budget : 10000;
  napi_value name; napi_create_string_utf8(env, "windowList", NAPI_AUTO_LENGTH, &name);
  napi_create_async_work(env, nullptr, name, ListWindows, ListDone, read, &read->work);
  napi_queue_async_work(env, read->work);
  return promise;
}

// ---- One window

// The Accessibility element of one window of the system's list, matched by
// its place (and its title, where two share one); the caller releases it.
// Null without Accessibility, or where the app doesn't list it, as for a
// window on another Space.
AXUIElementRef CopyWindow(pid_t pid, uint32_t id) {
  if (!AXIsProcessTrusted()) return nullptr;
  CFArrayRef info = CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, id);
  if (!info) return nullptr;
  NSArray *list = (__bridge_transfer NSArray *)info;
  NSDictionary *one = list.firstObject;
  CGRect frame;
  NSDictionary *bounds = [one isKindOfClass:NSDictionary.class] ? one[(__bridge NSString *)kCGWindowBounds] : nil;
  if (![bounds isKindOfClass:NSDictionary.class] ||
      !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &frame) ||
      IntIn(one, kCGWindowOwnerPID, 0) != pid) {
    return nullptr;
  }
  NSString *name = one[(__bridge NSString *)kCGWindowName];
  std::string title = [name isKindOfClass:NSString.class] ? Utf8(name) : "";
  AXUIElementRef app = AXUIElementCreateApplication(pid);
  if (!app) return nullptr;
  AXUIElementSetMessagingTimeout(app, kAskSeconds);
  CFArrayRef windows = CopyWindows(app);
  CFRelease(app);
  if (!windows) return nullptr;
  AXUIElementRef found = nullptr;
  for (CFIndex at = 0; at < CFArrayGetCount(windows); at++) {
    AXUIElementRef window = (AXUIElementRef)CFArrayGetValueAtIndex(windows, at);
    if (!window || CFGetTypeID(window) != AXUIElementGetTypeID()) continue;
    AXUIElementSetMessagingTimeout(window, kAskSeconds);
    CGRect place;
    if (!FrameOf(window, &place) || !SameFrame(place, frame)) continue;
    bool sameTitle = false;
    if (!title.empty()) {
      CFTypeRef its = Copy(window, kAXTitleAttribute);
      sameTitle = Utf8(its) == title;
      if (its) CFRelease(its);
    }
    if (!found || sameTitle) found = window;
    if (sameTitle) break;
  }
  if (found) CFRetain(found);
  CFRelease(windows);
  return found;
}

enum class Doing { Raise, Close, Minimise, Move };

struct WindowWork {
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  Doing doing = Doing::Raise;
  pid_t pid = 0;
  uint32_t id = 0;
  CGRect to = CGRectZero;
  bool done = false;
  bool found = false;
  CGRect frame = CGRectZero;
};

bool SetSize(AXUIElementRef window, CGSize size) {
  AXValueRef value = AXValueCreate(kAXValueTypeCGSize, &size);
  if (!value) return false;
  bool ok = AXUIElementSetAttributeValue(window, kAXSizeAttribute, value) == kAXErrorSuccess;
  CFRelease(value);
  return ok;
}

bool SetPosition(AXUIElementRef window, CGPoint at) {
  AXValueRef value = AXValueCreate(kAXValueTypeCGPoint, &at);
  if (!value) return false;
  bool ok = AXUIElementSetAttributeValue(window, kAXPositionAttribute, value) == kAXErrorSuccess;
  CFRelease(value);
  return ok;
}

void DoWindow(napi_env env, void *data) {
  WindowWork *work = static_cast<WindowWork *>(data);
  @autoreleasepool {
    AXUIElementRef window = CopyWindow(work->pid, work->id);
    work->found = window != nullptr;
    if (!window) return;
    // The app may take a moment to do what it is asked.
    AXUIElementSetMessagingTimeout(window, 1.0f);
    switch (work->doing) {
      case Doing::Raise: {
        if (IsTrue(window, kAXMinimizedAttribute)) {
          AXUIElementSetAttributeValue(window, kAXMinimizedAttribute, kCFBooleanFalse);
        }
        AXUIElementSetAttributeValue(window, kAXMainAttribute, kCFBooleanTrue);
        work->done = AXUIElementPerformAction(window, kAXRaiseAction) == kAXErrorSuccess;
        break;
      }
      case Doing::Close: {
        CFTypeRef button = Copy(window, kAXCloseButtonAttribute);
        if (button && CFGetTypeID(button) == AXUIElementGetTypeID()) {
          work->done = AXUIElementPerformAction((AXUIElementRef)button, kAXPressAction) == kAXErrorSuccess;
        }
        if (button) CFRelease(button);
        break;
      }
      case Doing::Minimise:
        work->done = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute, kCFBooleanTrue) == kAXErrorSuccess;
        break;
      case Doing::Move: {
        // The size first, as macOS keeps a window no larger than fits on
        // the display it is on now; then the place; then the size again,
        // for the display it has moved to.
        bool sized = SetSize(window, work->to.size);
        bool moved = SetPosition(window, work->to.origin);
        sized = SetSize(window, work->to.size) || sized;
        work->done = (sized || moved) && FrameOf(window, &work->frame);
        break;
      }
    }
    CFRelease(window);
  }
}

void WindowDone(napi_env env, napi_status status, void *data) {
  WindowWork *work = static_cast<WindowWork *>(data);
  napi_value answer = WinNull(env);
  @autoreleasepool {
    bool ok = status == napi_ok;
    switch (work->doing) {
      case Doing::Raise: {
        // Its app comes to the front too: on JavaScript's thread, as the
        // module's other activations are. A window on another Space isn't
        // listed by its app, so only the app comes, which takes the person
        // to that Space where macOS is set to.
        NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:work->pid];
        bool active = ok && app && [app activateWithOptions:0];
        if (ok && work->found && work->done) answer = WinStr(env, "window");
        else if (active) answer = WinStr(env, "app");
        break;
      }
      case Doing::Close:
      case Doing::Minimise:
        answer = WinBool(env, ok && work->done);
        break;
      case Doing::Move:
        if (ok && work->done) {
          napi_create_object(env, &answer);
          napi_set_named_property(env, answer, "x", WinNum(env, work->frame.origin.x));
          napi_set_named_property(env, answer, "y", WinNum(env, work->frame.origin.y));
          napi_set_named_property(env, answer, "width", WinNum(env, work->frame.size.width));
          napi_set_named_property(env, answer, "height", WinNum(env, work->frame.size.height));
        }
        break;
    }
  }
  napi_resolve_deferred(env, work->deferred, answer);
  napi_delete_async_work(env, work->work);
  delete work;
}

napi_value Queue(napi_env env, WindowWork *work, napi_value promise, const char *label) {
  napi_value name; napi_create_string_utf8(env, label, NAPI_AUTO_LENGTH, &name);
  napi_create_async_work(env, nullptr, name, DoWindow, WindowDone, work, &work->work);
  napi_queue_async_work(env, work->work);
  return promise;
}

// What a call that was given the wrong arguments answers: as one that found
// nothing to do.
napi_value Refuse(napi_env env, WindowWork *work, napi_value promise) {
  napi_value nothing = work->doing == Doing::Close || work->doing == Doing::Minimise ? WinBool(env, false)
                                                                                      : WinNull(env);
  napi_resolve_deferred(env, work->deferred, nothing);
  delete work;
  return promise;
}

// raiseWindow(pid, windowId): a promise of 'window', 'app' or null.
napi_value RaiseWindow(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  WindowWork *work = new WindowWork();
  work->doing = Doing::Raise;
  napi_value promise; napi_create_promise(env, &work->deferred, &promise);
  if (argc < 2 || !PidArg(env, argv[0], &work->pid) || !WindowArg(env, argv[1], &work->id)) {
    return Refuse(env, work, promise);
  }
  return Queue(env, work, promise, "raiseWindow");
}

// controlWindow(pid, windowId, 'close' | 'minimise'): a promise of whether
// it was done.
napi_value ControlWindow(napi_env env, napi_callback_info info) {
  size_t argc = 3; napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  WindowWork *work = new WindowWork();
  work->doing = Doing::Close;
  napi_value promise; napi_create_promise(env, &work->deferred, &promise);
  char what[16] = {0};
  size_t length = 0;
  if (argc < 3 || !PidArg(env, argv[0], &work->pid) || !WindowArg(env, argv[1], &work->id) ||
      napi_get_value_string_utf8(env, argv[2], what, sizeof what, &length) != napi_ok) {
    return Refuse(env, work, promise);
  }
  std::string asked(what, length);
  if (asked == "minimise") work->doing = Doing::Minimise;
  else if (asked != "close") return Refuse(env, work, promise);
  return Queue(env, work, promise, "controlWindow");
}

// One finite number of an object; false if it isn't there.
bool NumberOf(napi_env env, napi_value object, const char *name, double *out) {
  napi_value value;
  if (napi_get_named_property(env, object, name, &value) != napi_ok) return false;
  return napi_get_value_double(env, value, out) == napi_ok && std::isfinite(*out);
}

// setFrameOfWindow(pid, windowId, { x, y, width, height }): a promise of
// where the window is afterwards, which is the app's to decide, or null.
napi_value SetFrameOfWindow(napi_env env, napi_callback_info info) {
  size_t argc = 3; napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  WindowWork *work = new WindowWork();
  work->doing = Doing::Move;
  napi_value promise; napi_create_promise(env, &work->deferred, &promise);
  double x = 0, y = 0, width = 0, height = 0;
  if (argc < 3 || !PidArg(env, argv[0], &work->pid) || !WindowArg(env, argv[1], &work->id) ||
      !NumberOf(env, argv[2], "x", &x) || !NumberOf(env, argv[2], "y", &y) ||
      !NumberOf(env, argv[2], "width", &width) || !NumberOf(env, argv[2], "height", &height) || width < 1 ||
      height < 1) {
    return Refuse(env, work, promise);
  }
  work->to = CGRectMake(x, y, width, height);
  return Queue(env, work, promise, "setFrameOfWindow");
}

// ---- A picture of a window

struct Picture {
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  uint32_t id = 0;
  double px = 0;
  NSData *png = nil;
};

// A picture as PNG bytes.
NSData *PngOf(CGImageRef image) {
  if (!image) return nil;
  NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:image];
  return [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
}

void TakePicture(napi_env env, void *data) {
  Picture *picture = static_cast<Picture *>(data);
  @autoreleasepool {
    // Never asked for here: only taken once it is allowed.
    if (!CGPreflightScreenCaptureAccess()) return;
    if (@available(macOS 14.0, *)) {
      // What the handlers give back, kept by them however late they come.
      NSMutableArray *box = [NSMutableArray array];
      dispatch_semaphore_t ready = dispatch_semaphore_create(0);
      uint32_t wanted = picture->id;
      double px = picture->px;
      [SCShareableContent
          getShareableContentExcludingDesktopWindows:YES
                                 onScreenWindowsOnly:NO
                                   completionHandler:^(SCShareableContent *content, NSError *error) {
                                     SCWindow *found = nil;
                                     for (SCWindow *window in content.windows) {
                                       if (window.windowID == wanted) { found = window; break; }
                                     }
                                     if (!found || error) { dispatch_semaphore_signal(ready); return; }
                                     SCContentFilter *filter =
                                         [[SCContentFilter alloc] initWithDesktopIndependentWindow:found];
                                     SCStreamConfiguration *config = [[SCStreamConfiguration alloc] init];
                                     CGSize size = found.frame.size;
                                     double scale = std::fmin(1.0, px / std::fmax(1.0, std::fmax(size.width, size.height)));
                                     config.width = (size_t)std::fmax(1.0, std::round(size.width * scale));
                                     config.height = (size_t)std::fmax(1.0, std::round(size.height * scale));
                                     config.showsCursor = NO;
                                     [SCScreenshotManager
                                         captureImageWithFilter:filter
                                                  configuration:config
                                              completionHandler:^(CGImageRef image, NSError *failed) {
                                                NSData *png = failed ? nil : PngOf(image);
                                                if (png) {
                                                  @synchronized(box) { [box addObject:png]; }
                                                }
                                                dispatch_semaphore_signal(ready);
                                              }];
                                   }];
      dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, kPictureSeconds * NSEC_PER_SEC));
      @synchronized(box) { picture->png = box.firstObject; }
    }
  }
}

void PictureDone(napi_env env, napi_status status, void *data) {
  Picture *picture = static_cast<Picture *>(data);
  napi_value answer = WinNull(env);
  if (status == napi_ok && picture->png.length > 0) {
    void *copy = nullptr;
    napi_create_buffer_copy(env, picture->png.length, picture->png.bytes, &copy, &answer);
  }
  napi_resolve_deferred(env, picture->deferred, answer);
  napi_delete_async_work(env, picture->work);
  delete picture;
}

// windowImage(windowId, px): a promise of a PNG of the window, at most px
// either way, or of null.
napi_value WindowImage(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  Picture *picture = new Picture();
  napi_value promise; napi_create_promise(env, &picture->deferred, &promise);
  if (argc < 2 || !WindowArg(env, argv[0], &picture->id) ||
      napi_get_value_double(env, argv[1], &picture->px) != napi_ok || !(picture->px >= 16) ||
      picture->px > 2048) {
    napi_resolve_deferred(env, picture->deferred, WinNull(env));
    delete picture;
    return promise;
  }
  napi_value name; napi_create_string_utf8(env, "windowImage", NAPI_AUTO_LENGTH, &name);
  napi_create_async_work(env, nullptr, name, TakePicture, PictureDone, picture, &picture->work);
  napi_queue_async_work(env, picture->work);
  return promise;
}

// ---- Screen Recording

// screenRecordingAccess(): whether it is allowed; macOS isn't asked.
napi_value ScreenRecordingAccess(napi_env env, napi_callback_info info) {
  return WinBool(env, CGPreflightScreenCaptureAccess());
}

// askScreenRecording(): has macOS ask, the first time only; whether it is
// allowed now.
napi_value AskScreenRecording(napi_env env, napi_callback_info info) {
  return WinBool(env, CGRequestScreenCaptureAccess());
}

}  // namespace

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterWindowList(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"windowList", WindowListFn},
      {"raiseWindow", RaiseWindow},
      {"controlWindow", ControlWindow},
      {"setFrameOfWindow", SetFrameOfWindow},
      {"windowImage", WindowImage},
      {"screenRecordingAccess", ScreenRecordingAccess},
      {"askScreenRecording", AskScreenRecording}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
