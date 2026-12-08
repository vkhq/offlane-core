// SPDX-License-Identifier: GPL-3.0-or-later
// What Window Layouts needs of macOS: the window in front and where it is,
// the displays with the part of each that is free of the menu bar and the
// Dock, and moving a window. Windows are read and moved through
// Accessibility, so without that permission the first two answer null.
// Everything is in points from the main display's top left, with y growing
// downwards, as Accessibility places windows; AppKit counts from the bottom
// left, so the displays are turned over here. Built into launcher_native.node
// with launcher_native.mm, which registers it.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <cmath>
#include <node_api.h>

static napi_value LayoutNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
static napi_value LayoutBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
static napi_value LayoutNum(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }

// Puts a rectangle's four numbers on an object.
static void SetRect(napi_env env, napi_value object, CGRect rect) {
  napi_set_named_property(env, object, "x", LayoutNum(env, rect.origin.x));
  napi_set_named_property(env, object, "y", LayoutNum(env, rect.origin.y));
  napi_set_named_property(env, object, "width", LayoutNum(env, rect.size.width));
  napi_set_named_property(env, object, "height", LayoutNum(env, rect.size.height));
}

static napi_value RectObject(napi_env env, CGRect rect) {
  napi_value object; napi_create_object(env, &object);
  SetRect(env, object, rect);
  return object;
}

// One number of an object; false if it isn't there, or isn't finite.
static bool NumberOf(napi_env env, napi_value object, const char *name, double *out) {
  napi_value value;
  if (napi_get_named_property(env, object, name, &value) != napi_ok) return false;
  return napi_get_value_double(env, value, out) == napi_ok && std::isfinite(*out);
}

// How long an app is waited for: one that hangs must not hang Offlane.
static const float kAnswerWithin = 1.0;

// The app's focused window, or its main one where it has none focused; null
// if it has neither. The caller releases it.
static AXUIElementRef CopyFocusedWindow(AXUIElementRef app) {
  const CFStringRef attributes[] = {kAXFocusedWindowAttribute, kAXMainWindowAttribute};
  for (CFStringRef attribute : attributes) {
    CFTypeRef window = nullptr;
    if (AXUIElementCopyAttributeValue(app, attribute, &window) != kAXErrorSuccess || !window) continue;
    if (CFGetTypeID(window) == AXUIElementGetTypeID()) {
      AXUIElementSetMessagingTimeout((AXUIElementRef)window, kAnswerWithin);
      return (AXUIElementRef)window;
    }
    CFRelease(window);
  }
  return nullptr;
}

// Where a window is; false if the app doesn't say.
static bool FrameOf(AXUIElementRef window, CGRect *frame) {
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

// Whether an attribute of an element is a yes.
static bool IsTrue(AXUIElementRef element, CFStringRef attribute) {
  CFTypeRef value = nullptr;
  bool yes = AXUIElementCopyAttributeValue(element, attribute, &value) == kAXErrorSuccess && value &&
             CFGetTypeID(value) == CFBooleanGetTypeID() && CFBooleanGetValue((CFBooleanRef)value);
  if (value) CFRelease(value);
  return yes;
}

// focusedWindow(): the window in front, as { pid, x, y, width, height,
// resizable, fullScreen }; null without Accessibility, or if the app in
// front has no window.
static napi_value FocusedWindow(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    if (!AXIsProcessTrusted()) return LayoutNull(env);
    NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
    if (!front || front.processIdentifier <= 0) return LayoutNull(env);
    AXUIElementRef app = AXUIElementCreateApplication(front.processIdentifier);
    AXUIElementSetMessagingTimeout(app, kAnswerWithin);
    AXUIElementRef window = CopyFocusedWindow(app);
    napi_value result = LayoutNull(env);
    CGRect frame;
    if (window && FrameOf(window, &frame)) {
      Boolean resizable = false;
      AXUIElementIsAttributeSettable(window, kAXSizeAttribute, &resizable);
      napi_create_object(env, &result);
      napi_set_named_property(env, result, "pid", LayoutNum(env, front.processIdentifier));
      SetRect(env, result, frame);
      napi_set_named_property(env, result, "resizable", LayoutBool(env, resizable));
      napi_set_named_property(env, result, "fullScreen", LayoutBool(env, IsTrue(window, CFSTR("AXFullScreen"))));
    }
    if (window) CFRelease(window);
    CFRelease(app);
    return result;
  }
}

static bool SetSize(AXUIElementRef window, CGSize size) {
  AXValueRef value = AXValueCreate(kAXValueTypeCGSize, &size);
  if (!value) return false;
  bool ok = AXUIElementSetAttributeValue(window, kAXSizeAttribute, value) == kAXErrorSuccess;
  CFRelease(value);
  return ok;
}

static bool SetPosition(AXUIElementRef window, CGPoint at) {
  AXValueRef value = AXValueCreate(kAXValueTypeCGPoint, &at);
  if (!value) return false;
  bool ok = AXUIElementSetAttributeValue(window, kAXPositionAttribute, value) == kAXErrorSuccess;
  CFRelease(value);
  return ok;
}

// setWindowFrame(pid, { x, y, width, height }): moves the app's focused
// window there; where it is afterwards, which is the app's to decide, or
// null if nothing could be done to it.
static napi_value SetWindowFrame(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 2; napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    int32_t pid = 0; double x = 0, y = 0, width = 0, height = 0;
    if (argc < 2 || napi_get_value_int32(env, argv[0], &pid) != napi_ok || pid <= 0) return LayoutNull(env);
    if (!NumberOf(env, argv[1], "x", &x) || !NumberOf(env, argv[1], "y", &y) ||
        !NumberOf(env, argv[1], "width", &width) || !NumberOf(env, argv[1], "height", &height) ||
        width < 1 || height < 1) {
      return LayoutNull(env);
    }
    if (!AXIsProcessTrusted()) return LayoutNull(env);
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    AXUIElementSetMessagingTimeout(app, kAnswerWithin);
    AXUIElementRef window = CopyFocusedWindow(app);
    napi_value result = LayoutNull(env);
    if (window) {
      // An app that animates for assistive apps would move in steps, and
      // end up somewhere else: it is asked not to, for as long as this takes.
      CFStringRef enhanced = CFSTR("AXEnhancedUserInterface");
      bool animates = IsTrue(app, enhanced);
      if (animates) AXUIElementSetAttributeValue(app, enhanced, kCFBooleanFalse);
      CGSize size = CGSizeMake(width, height);
      // The size first, as macOS keeps a window no larger than fits on the
      // display it is on now; then the place; then the size again, for the
      // display it has moved to.
      bool sized = SetSize(window, size);
      bool moved = SetPosition(window, CGPointMake(x, y));
      sized = SetSize(window, size) || sized;
      if (animates) AXUIElementSetAttributeValue(app, enhanced, kCFBooleanTrue);
      CGRect frame;
      if ((sized || moved) && FrameOf(window, &frame)) result = RectObject(env, frame);
      CFRelease(window);
    }
    CFRelease(app);
    return result;
  }
}

// screens(): [{ id, frame, visible }, …], the main display first. `visible`
// is the part without the menu bar (taller beside a notch) and the Dock.
static napi_value Screens(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value list; napi_create_array(env, &list);
    NSArray<NSScreen *> *all = NSScreen.screens;
    if (all.count == 0) return list;
    // The main display's top edge, which the others are counted down from.
    CGFloat top = NSMaxY(all[0].frame);
    uint32_t place = 0;
    for (NSScreen *screen in all) {
      NSNumber *number = screen.deviceDescription[@"NSScreenNumber"];
      if (!number) continue;
      NSRect frame = screen.frame, visible = screen.visibleFrame;
      napi_value one; napi_create_object(env, &one);
      napi_set_named_property(env, one, "id", LayoutNum(env, number.unsignedIntValue));
      napi_set_named_property(env, one, "frame", RectObject(env,
          CGRectMake(frame.origin.x, top - NSMaxY(frame), frame.size.width, frame.size.height)));
      napi_set_named_property(env, one, "visible", RectObject(env,
          CGRectMake(visible.origin.x, top - NSMaxY(visible), visible.size.width, visible.size.height)));
      napi_set_element(env, list, place++, one);
    }
    return list;
  }
}

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterWindowLayout(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"focusedWindow", FocusedWindow},
      {"setWindowFrame", SetWindowFrame},
      {"screens", Screens}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
