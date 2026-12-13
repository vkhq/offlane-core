// SPDX-License-Identifier: GPL-3.0-or-later
// What saved window layouts need of macOS beyond the window in front: every
// window of every app with a place in the Dock, with its title and where it
// is, and moving one of them that isn't in front. Windows are read and
// moved through Accessibility, so without that permission the list is
// empty and nothing moves. Everything is in points from the main display's
// top left, with y growing downwards, as Accessibility places windows.
// Built into launcher_native.node with launcher_native.mm, which registers
// it.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <algorithm>
#include <cmath>
#include <vector>
#include <node_api.h>

static napi_value SetsNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
static napi_value SetsBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
static napi_value SetsNum(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }

static napi_value SetsString(napi_env env, NSString *text) {
  napi_value v;
  napi_create_string_utf8(env, (text ?: @"").UTF8String, NAPI_AUTO_LENGTH, &v);
  return v;
}

static void SetsRect(napi_env env, napi_value object, CGRect rect) {
  napi_set_named_property(env, object, "x", SetsNum(env, rect.origin.x));
  napi_set_named_property(env, object, "y", SetsNum(env, rect.origin.y));
  napi_set_named_property(env, object, "width", SetsNum(env, rect.size.width));
  napi_set_named_property(env, object, "height", SetsNum(env, rect.size.height));
}

static bool SetsNumberOf(napi_env env, napi_value object, const char *name, double *out) {
  napi_value value;
  if (napi_get_named_property(env, object, name, &value) != napi_ok) return false;
  return napi_get_value_double(env, value, out) == napi_ok && std::isfinite(*out);
}

// How long each app is waited for: a layout is many apps, and one that
// hangs must not hang the rest.
static const float kSetsAnswerWithin = 0.25;

// The most windows read of one app, and of all of them.
static const CFIndex kSetsMostPerApp = 40;
static const uint32_t kSetsMost = 200;

static bool SetsFrameOf(AXUIElementRef window, CGRect *frame) {
  CFTypeRef position = nullptr, size = nullptr;
  CGPoint at = CGPointZero; CGSize extent = CGSizeZero;
  bool ok = AXUIElementCopyAttributeValue(window, kAXPositionAttribute, &position) == kAXErrorSuccess && position &&
            AXUIElementCopyAttributeValue(window, kAXSizeAttribute, &size) == kAXErrorSuccess && size &&
            CFGetTypeID(position) == AXValueGetTypeID() && CFGetTypeID(size) == AXValueGetTypeID() &&
            AXValueGetValue((AXValueRef)position, kAXValueTypeCGPoint, &at) &&
            AXValueGetValue((AXValueRef)size, kAXValueTypeCGSize, &extent);
  if (position) CFRelease(position);
  if (size) CFRelease(size);
  if (ok) *frame = CGRectMake(at.x, at.y, extent.width, extent.height);
  return ok;
}

static bool SetsIsTrue(AXUIElementRef element, CFStringRef attribute) {
  CFTypeRef value = nullptr;
  bool yes = AXUIElementCopyAttributeValue(element, attribute, &value) == kAXErrorSuccess && value &&
             CFGetTypeID(value) == CFBooleanGetTypeID() && CFBooleanGetValue((CFBooleanRef)value);
  if (value) CFRelease(value);
  return yes;
}

// A window's title, or an empty string where it has none.
static NSString *SetsTitleOf(AXUIElementRef window) {
  CFTypeRef value = nullptr;
  NSString *title = @"";
  if (AXUIElementCopyAttributeValue(window, kAXTitleAttribute, &value) == kAXErrorSuccess && value &&
      CFGetTypeID(value) == CFStringGetTypeID()) {
    title = [(__bridge NSString *)value copy];
  }
  if (value) CFRelease(value);
  return title;
}

// The file a window shows, as a path, where the app says (AXDocument, a
// file URL); nil for a window with no document, or one not on disk.
static NSString *SetsDocumentOf(AXUIElementRef window) {
  CFTypeRef value = nullptr;
  NSString *found = nil;
  if (AXUIElementCopyAttributeValue(window, kAXDocumentAttribute, &value) == kAXErrorSuccess && value &&
      CFGetTypeID(value) == CFStringGetTypeID()) {
    NSURL *url = [NSURL URLWithString:(__bridge NSString *)value];
    if (url.isFileURL && url.path.length > 0) found = [url.path copy];
  }
  if (value) CFRelease(value);
  return found;
}

// Whether an element is a standard window: not a sheet, a panel or a
// drawer, which a layout doesn't place.
static bool SetsIsStandard(AXUIElementRef window) {
  CFTypeRef value = nullptr;
  bool standard = AXUIElementCopyAttributeValue(window, kAXSubroleAttribute, &value) == kAXErrorSuccess && value &&
                  CFGetTypeID(value) == CFStringGetTypeID() &&
                  CFStringCompare((CFStringRef)value, kAXStandardWindowSubrole, 0) == kCFCompareEqualTo;
  if (value) CFRelease(value);
  return standard;
}

// An app's windows, as Accessibility lists them; null if it lists none.
// The caller releases it.
static CFArrayRef SetsCopyWindows(pid_t pid) {
  AXUIElementRef app = AXUIElementCreateApplication(pid);
  AXUIElementSetMessagingTimeout(app, kSetsAnswerWithin);
  CFTypeRef windows = nullptr;
  bool ok = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &windows) == kAXErrorSuccess && windows &&
            CFGetTypeID(windows) == CFArrayGetTypeID();
  CFRelease(app);
  if (!ok) {
    if (windows) CFRelease(windows);
    return nullptr;
  }
  return (CFArrayRef)windows;
}

// appWindows(): [{ pid, bundleId, name, windows: [{ title, x, y, width,
// height, minimised, fullScreen, document? }] }] for each app with a place in the Dock
// that isn't hidden. A window's place in its list is how setAppWindowFrame
// finds it again. Empty without Accessibility.
static napi_value AppWindows(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value list; napi_create_array(env, &list);
    if (!AXIsProcessTrusted()) return list;
    uint32_t place = 0, total = 0;
    for (NSRunningApplication *app in NSWorkspace.sharedWorkspace.runningApplications) {
      if (total >= kSetsMost) break;
      if (app.activationPolicy != NSApplicationActivationPolicyRegular || app.hidden) continue;
      if (app.processIdentifier <= 0 || !app.bundleIdentifier) continue;
      CFArrayRef windows = SetsCopyWindows(app.processIdentifier);
      if (!windows) continue;
      napi_value own; napi_create_array(env, &own);
      CFIndex count = std::min(CFArrayGetCount(windows), kSetsMostPerApp);
      for (CFIndex i = 0; i < count && total < kSetsMost; i++) {
        AXUIElementRef window = (AXUIElementRef)CFArrayGetValueAtIndex(windows, i);
        napi_value one;
        CGRect frame;
        // Every place in the list is kept, so that a window's place is
        // the same here and when it is moved; one that can't be laid out
        // is a null.
        if (CFGetTypeID(window) != AXUIElementGetTypeID() || !SetsIsStandard(window) ||
            !SetsFrameOf(window, &frame)) {
          one = SetsNull(env);
        } else {
          napi_create_object(env, &one);
          napi_set_named_property(env, one, "title", SetsString(env, SetsTitleOf(window)));
          SetsRect(env, one, frame);
          napi_set_named_property(env, one, "minimised", SetsBool(env, SetsIsTrue(window, kAXMinimizedAttribute)));
          napi_set_named_property(env, one, "fullScreen", SetsBool(env, SetsIsTrue(window, CFSTR("AXFullScreen"))));
          NSString *document = SetsDocumentOf(window);
          if (document) napi_set_named_property(env, one, "document", SetsString(env, document));
          total++;
        }
        napi_set_element(env, own, (uint32_t)i, one);
      }
      CFRelease(windows);
      napi_value entry; napi_create_object(env, &entry);
      napi_set_named_property(env, entry, "pid", SetsNum(env, app.processIdentifier));
      napi_set_named_property(env, entry, "bundleId", SetsString(env, app.bundleIdentifier));
      napi_set_named_property(env, entry, "name", SetsString(env, app.localizedName));
      napi_set_named_property(env, entry, "windows", own);
      napi_set_element(env, list, place++, entry);
    }
    return list;
  }
}

static bool SetsSetSize(AXUIElementRef window, CGSize size) {
  AXValueRef value = AXValueCreate(kAXValueTypeCGSize, &size);
  if (!value) return false;
  bool ok = AXUIElementSetAttributeValue(window, kAXSizeAttribute, value) == kAXErrorSuccess;
  CFRelease(value);
  return ok;
}

static bool SetsSetPosition(AXUIElementRef window, CGPoint at) {
  AXValueRef value = AXValueCreate(kAXValueTypeCGPoint, &at);
  if (!value) return false;
  bool ok = AXUIElementSetAttributeValue(window, kAXPositionAttribute, value) == kAXErrorSuccess;
  CFRelease(value);
  return ok;
}

// setAppWindowFrame(pid, index, title, { x, y, width, height }): moves the
// app's window at that place in its list, if it still has that title;
// where the app then left it, or null if it couldn't be moved.
static napi_value SetAppWindowFrame(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 4; napi_value argv[4];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    int32_t pid = 0, index = -1;
    double x = 0, y = 0, width = 0, height = 0;
    if (argc < 4 || napi_get_value_int32(env, argv[0], &pid) != napi_ok || pid <= 0 ||
        napi_get_value_int32(env, argv[1], &index) != napi_ok || index < 0) {
      return SetsNull(env);
    }
    size_t length = 0;
    if (napi_get_value_string_utf8(env, argv[2], nullptr, 0, &length) != napi_ok || length > 4096) {
      return SetsNull(env);
    }
    std::vector<char> title(length + 1, '\0');
    napi_get_value_string_utf8(env, argv[2], title.data(), title.size(), &length);
    if (!SetsNumberOf(env, argv[3], "x", &x) || !SetsNumberOf(env, argv[3], "y", &y) ||
        !SetsNumberOf(env, argv[3], "width", &width) || !SetsNumberOf(env, argv[3], "height", &height) ||
        width < 1 || height < 1) {
      return SetsNull(env);
    }
    if (!AXIsProcessTrusted()) return SetsNull(env);
    CFArrayRef windows = SetsCopyWindows(pid);
    if (!windows) return SetsNull(env);
    napi_value result = SetsNull(env);
    if (index < CFArrayGetCount(windows)) {
      AXUIElementRef window = (AXUIElementRef)CFArrayGetValueAtIndex(windows, index);
      NSString *wanted = [NSString stringWithUTF8String:title.data()] ?: @"";
      // A window that has gone, and another taken its place, isn't moved.
      if (CFGetTypeID(window) == AXUIElementGetTypeID() && [SetsTitleOf(window) isEqualToString:wanted]) {
        AXUIElementSetMessagingTimeout(window, kSetsAnswerWithin);
        CGSize size = CGSizeMake(width, height);
        // As for the window in front: the size, the place, then the size
        // again for the display it is on now.
        bool sized = SetsSetSize(window, size);
        bool moved = SetsSetPosition(window, CGPointMake(x, y));
        sized = SetsSetSize(window, size) || sized;
        CGRect frame;
        if ((sized || moved) && SetsFrameOf(window, &frame)) {
          napi_create_object(env, &result);
          SetsRect(env, result, frame);
        }
      }
    }
    CFRelease(windows);
    return result;
  }
}

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterWindowSets(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"appWindows", AppWindows},
      {"setAppWindowFrame", SetAppWindowFrame}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
