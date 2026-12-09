// SPDX-License-Identifier: GPL-3.0-or-later
// The green button, for Fill Screen on the Green Button. The event tap
// (input_tap.mm) asks FullScreenButtonAt, as the left button goes down,
// whether the press is on a window's green button where it would take the
// window into full screen; the choice is window_button.hpp's. The core then
// finds that window again by the same point, and fills it, or, where that
// can't be done, presses the button as the click would have. Everything is
// in points from the main display's top left, with y growing downwards, as
// Accessibility places windows and as the tap gives the pointer. Built into
// launcher_native.node with launcher_native.mm, which registers it.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <cmath>
#include <node_api.h>
#include <string>

#include "window_button.hpp"

namespace {

napi_value ButtonNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
napi_value ButtonBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
napi_value ButtonNum(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }

// How long an app is waited for as the tap looks under the pointer. The tap
// holds every click and key meanwhile, and macOS turns off a tap that is
// slow, so an app that hangs is given up on quickly: its click then goes
// through as if Offlane weren't there.
const float kTapWaits = 0.15;
// How long an app is waited for once the click has been caught.
const float kAnswerWithin = 1.0;

// One string attribute of an element; empty if it hasn't one.
std::string StringOf(AXUIElementRef element, CFStringRef attribute) {
  CFTypeRef value = nullptr;
  std::string out;
  if (AXUIElementCopyAttributeValue(element, attribute, &value) == kAXErrorSuccess && value &&
      CFGetTypeID(value) == CFStringGetTypeID()) {
    const char *text = [(__bridge NSString *)value UTF8String];
    if (text) out = text;
  }
  if (value) CFRelease(value);
  return out;
}

bool IsTrue(AXUIElementRef element, CFStringRef attribute) {
  CFTypeRef value = nullptr;
  bool yes = AXUIElementCopyAttributeValue(element, attribute, &value) == kAXErrorSuccess && value &&
             CFGetTypeID(value) == CFBooleanGetTypeID() && CFBooleanGetValue((CFBooleanRef)value);
  if (value) CFRelease(value);
  return yes;
}

bool Settable(AXUIElementRef element, CFStringRef attribute) {
  Boolean settable = false;
  return AXUIElementIsAttributeSettable(element, attribute, &settable) == kAXErrorSuccess && settable;
}

// The element under a point, waiting at most `wait` for its app; null if
// there is none or Offlane may not ask. The caller releases it.
AXUIElementRef CopyElementAt(double x, double y, float wait) {
  if (!std::isfinite(x) || !std::isfinite(y) || !AXIsProcessTrusted()) return nullptr;
  AXUIElementRef everything = AXUIElementCreateSystemWide();
  if (!everything) return nullptr;
  AXUIElementSetMessagingTimeout(everything, wait);
  AXUIElementRef element = nullptr;
  AXError found = AXUIElementCopyElementAtPosition(everything, (float)x, (float)y, &element);
  CFRelease(everything);
  if (found != kAXErrorSuccess || !element) return nullptr;
  AXUIElementSetMessagingTimeout(element, wait);
  return element;
}

// The window an element is in, or the element itself if it is a window;
// null if it says of none. The caller releases it.
AXUIElementRef CopyWindowOf(AXUIElementRef element, float wait) {
  if (StringOf(element, kAXRoleAttribute) == "AXWindow") return (AXUIElementRef)CFRetain(element);
  CFTypeRef window = nullptr;
  if (AXUIElementCopyAttributeValue(element, kAXWindowAttribute, &window) != kAXErrorSuccess || !window) return nullptr;
  if (CFGetTypeID(window) != AXUIElementGetTypeID()) {
    CFRelease(window);
    return nullptr;
  }
  AXUIElementSetMessagingTimeout((AXUIElementRef)window, wait);
  return (AXUIElementRef)window;
}

// What window_button.hpp decides by, for the element under a point.
window_button::Facts FactsOf(AXUIElementRef element, float wait) {
  window_button::Facts facts;
  facts.role = StringOf(element, kAXRoleAttribute);
  facts.subrole = StringOf(element, kAXSubroleAttribute);
  // Only a button's window is worth asking after: most clicks stop here.
  if (facts.role != "AXButton" || facts.subrole != "AXFullScreenButton") return facts;
  AXUIElementRef window = CopyWindowOf(element, wait);
  if (!window) return facts;
  facts.inWindow = true;
  facts.windowSubrole = StringOf(window, kAXSubroleAttribute);
  facts.fullScreen = IsTrue(window, CFSTR("AXFullScreen"));
  facts.sizable = Settable(window, kAXSizeAttribute);
  facts.movable = Settable(window, kAXPositionAttribute);
  CFRelease(window);
  return facts;
}

// Where a window is; false if the app doesn't say.
bool FrameOf(AXUIElementRef window, CGRect *frame) {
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

void SetRect(napi_env env, napi_value object, CGRect rect) {
  napi_set_named_property(env, object, "x", ButtonNum(env, rect.origin.x));
  napi_set_named_property(env, object, "y", ButtonNum(env, rect.origin.y));
  napi_set_named_property(env, object, "width", ButtonNum(env, rect.size.width));
  napi_set_named_property(env, object, "height", ButtonNum(env, rect.size.height));
}

bool NumberOf(napi_env env, napi_value object, const char *name, double *out) {
  napi_value value;
  if (napi_get_named_property(env, object, name, &value) != napi_ok) return false;
  return napi_get_value_double(env, value, out) == napi_ok && std::isfinite(*out);
}

// The point a call was given as its first two arguments.
bool PointOf(napi_env env, size_t argc, napi_value *argv, double *x, double *y) {
  return argc >= 2 && napi_get_value_double(env, argv[0], x) == napi_ok &&
         napi_get_value_double(env, argv[1], y) == napi_ok && std::isfinite(*x) && std::isfinite(*y);
}

// The window under a point, if there is one; the caller releases it.
AXUIElementRef CopyWindowAt(double x, double y) {
  AXUIElementRef element = CopyElementAt(x, y, kAnswerWithin);
  if (!element) return nullptr;
  AXUIElementRef window = CopyWindowOf(element, kAnswerWithin);
  CFRelease(element);
  return window;
}

// windowAt(x, y): the window under a point, as { pid, x, y, width, height,
// resizable, fullScreen }, as focusedWindow gives the one in front; null
// without Accessibility, or with no window there.
napi_value WindowAt(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 2; napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    double x = 0, y = 0;
    if (!PointOf(env, argc, argv, &x, &y)) return ButtonNull(env);
    AXUIElementRef window = CopyWindowAt(x, y);
    if (!window) return ButtonNull(env);
    napi_value result = ButtonNull(env);
    pid_t pid = 0;
    CGRect frame;
    if (AXUIElementGetPid(window, &pid) == kAXErrorSuccess && pid > 0 && FrameOf(window, &frame)) {
      napi_create_object(env, &result);
      napi_set_named_property(env, result, "pid", ButtonNum(env, pid));
      SetRect(env, result, frame);
      napi_set_named_property(env, result, "resizable", ButtonBool(env, Settable(window, kAXSizeAttribute)));
      napi_set_named_property(env, result, "fullScreen", ButtonBool(env, IsTrue(window, CFSTR("AXFullScreen"))));
    }
    CFRelease(window);
    return result;
  }
}

// setWindowFrameAt(x, y, pid, { x, y, width, height }): moves the window
// under a point there, if it is still that app's; where the app then left
// it, or null if nothing could be done to it.
napi_value SetWindowFrameAt(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 4; napi_value argv[4];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    double x = 0, y = 0, left = 0, top = 0, width = 0, height = 0;
    int32_t pid = 0;
    if (!PointOf(env, argc, argv, &x, &y) || argc < 4 || napi_get_value_int32(env, argv[2], &pid) != napi_ok ||
        pid <= 0 || !NumberOf(env, argv[3], "x", &left) || !NumberOf(env, argv[3], "y", &top) ||
        !NumberOf(env, argv[3], "width", &width) || !NumberOf(env, argv[3], "height", &height) || width < 1 ||
        height < 1) {
      return ButtonNull(env);
    }
    AXUIElementRef window = CopyWindowAt(x, y);
    if (!window) return ButtonNull(env);
    napi_value result = ButtonNull(env);
    pid_t owner = 0;
    // Another app's window may have come under the point since it was read.
    if (AXUIElementGetPid(window, &owner) == kAXErrorSuccess && owner == pid) {
      AXUIElementRef app = AXUIElementCreateApplication(pid);
      AXUIElementSetMessagingTimeout(app, kAnswerWithin);
      // An app that animates for assistive apps would move in steps, and
      // end up somewhere else: it is asked not to, for as long as this takes.
      CFStringRef enhanced = CFSTR("AXEnhancedUserInterface");
      bool animates = IsTrue(app, enhanced);
      if (animates) AXUIElementSetAttributeValue(app, enhanced, kCFBooleanFalse);
      CGSize size = CGSizeMake(width, height);
      // The size first, as macOS keeps a window no larger than fits on the
      // display it is on now; then the place; then the size again.
      bool sized = SetSize(window, size);
      bool moved = SetPosition(window, CGPointMake(left, top));
      sized = SetSize(window, size) || sized;
      if (animates) AXUIElementSetAttributeValue(app, enhanced, kCFBooleanTrue);
      CGRect frame;
      if ((sized || moved) && FrameOf(window, &frame)) {
        napi_create_object(env, &result);
        SetRect(env, result, frame);
      }
      CFRelease(app);
    }
    CFRelease(window);
    return result;
  }
}

// pressFullScreenButtonAt(x, y): presses the green button under a point, as
// the click caught there would have; whether there was one to press.
napi_value PressFullScreenButtonAt(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 2; napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    double x = 0, y = 0;
    if (!PointOf(env, argc, argv, &x, &y)) return ButtonBool(env, false);
    AXUIElementRef element = CopyElementAt(x, y, kAnswerWithin);
    if (!element) return ButtonBool(env, false);
    bool pressed = StringOf(element, kAXRoleAttribute) == "AXButton" &&
                   StringOf(element, kAXSubroleAttribute) == "AXFullScreenButton" &&
                   AXUIElementPerformAction(element, kAXPressAction) == kAXErrorSuccess;
    CFRelease(element);
    return ButtonBool(env, pressed);
  }
}

}  // namespace

// For the event tap, on its own thread: whether the left button going down
// here is on a window's green button where it would take the window into
// full screen. Asked only while a rule is kept to that button.
bool FullScreenButtonAt(double x, double y) {
  @autoreleasepool {
    AXUIElementRef element = CopyElementAt(x, y, kTapWaits);
    if (!element) return false;
    bool caught = window_button::CatchesFullScreen(FactsOf(element, kTapWaits));
    CFRelease(element);
    return caught;
  }
}

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterWindowButton(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"windowAt", WindowAt},
      {"setWindowFrameAt", SetWindowFrameAt},
      {"pressFullScreenButtonAt", PressFullScreenButtonAt}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
