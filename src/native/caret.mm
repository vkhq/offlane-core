// SPDX-License-Identifier: GPL-3.0-or-later
// Where the caret is in the field being typed in, for the list of characters
// found by name while typing: the bounds of the text selected in the focused
// element, as Accessibility gives them (AXBoundsForRange of its selected
// range). Needs Accessibility, which the feature already needs to paste.
// Built into launcher_native.node with launcher_native.mm, which registers
// it.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <node_api.h>

static napi_value CaretNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }

static napi_value CaretNum(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }

// caretBounds(): { x, y, width, height } of the caret in the focused field,
// in points from the main display's top left corner; null where the app
// doesn't say, or Accessibility isn't allowed.
static napi_value CaretBounds(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    if (!AXIsProcessTrusted()) return CaretNull(env);
    AXUIElementRef system = AXUIElementCreateSystemWide();
    // An app that hangs must not hang Offlane.
    AXUIElementSetMessagingTimeout(system, 0.2);
    CFTypeRef focused = nullptr, range = nullptr, bounds = nullptr;
    napi_value result = nullptr;
    if (AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute, &focused) == kAXErrorSuccess && focused &&
        CFGetTypeID(focused) == AXUIElementGetTypeID()) {
      AXUIElementRef element = (AXUIElementRef)focused;
      AXUIElementSetMessagingTimeout(element, 0.2);
      if (AXUIElementCopyAttributeValue(element, kAXSelectedTextRangeAttribute, &range) == kAXErrorSuccess && range &&
          CFGetTypeID(range) == AXValueGetTypeID() &&
          AXUIElementCopyParameterizedAttributeValue(element, kAXBoundsForRangeParameterizedAttribute, range,
                                                     &bounds) == kAXErrorSuccess &&
          bounds && CFGetTypeID(bounds) == AXValueGetTypeID()) {
        CGRect rect;
        // Accessibility's places are already from the main display's top
        // left, as the overlays' are.
        if (AXValueGetValue((AXValueRef)bounds, kAXValueTypeCGRect, &rect)) {
          napi_create_object(env, &result);
          napi_set_named_property(env, result, "x", CaretNum(env, rect.origin.x));
          napi_set_named_property(env, result, "y", CaretNum(env, rect.origin.y));
          napi_set_named_property(env, result, "width", CaretNum(env, rect.size.width));
          napi_set_named_property(env, result, "height", CaretNum(env, rect.size.height));
        }
      }
    }
    if (bounds) CFRelease(bounds);
    if (range) CFRelease(range);
    if (focused) CFRelease(focused);
    CFRelease(system);
    return result ?: CaretNull(env);
  }
}

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterCaret(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "caretBounds", NAPI_AUTO_LENGTH, CaretBounds, nullptr, &fn);
  napi_set_named_property(env, exports, "caretBounds", fn);
}
