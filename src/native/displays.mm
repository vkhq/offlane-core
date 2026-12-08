// SPDX-License-Identifier: GPL-3.0-or-later
// The Mac's displays, for the launcher to keep them arranged as the person
// saved them: where each one is, by the UUID macOS keeps for it, putting
// each at a place, and being told when they change. Quartz Display Services
// tells of changes on the main thread's run loop, which is the one Node
// calls these on. Built into launcher_native.node with launcher_native.mm,
// which registers it.
#import <ApplicationServices/ApplicationServices.h>
#import <Foundation/Foundation.h>
#include <node_api.h>

static const uint32_t kMaxDisplays = 16;

static napi_value DisplayBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
static napi_value DisplayNum(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }

// A display's UUID, as text; nil if macOS has none for it.
static NSString *UuidOf(CGDirectDisplayID display) {
  CFUUIDRef uuid = CGDisplayCreateUUIDFromDisplayID(display);
  if (!uuid) return nil;
  NSString *text = CFBridgingRelease(CFUUIDCreateString(kCFAllocatorDefault, uuid));
  CFRelease(uuid);
  return text;
}

// The displays that are drawn to, without those that only show another's
// picture: a mirror has no place of its own.
static uint32_t ActiveDisplays(CGDirectDisplayID *displays) {
  CGDirectDisplayID all[kMaxDisplays]; uint32_t count = 0;
  if (CGGetActiveDisplayList(kMaxDisplays, all, &count) != kCGErrorSuccess) return 0;
  uint32_t kept = 0;
  for (uint32_t at = 0; at < count; at++) {
    if (CGDisplayMirrorsDisplay(all[at]) != kCGNullDirectDisplay) continue;
    displays[kept++] = all[at];
  }
  return kept;
}

// displays(): [{ id, x, y, width, height }, …], in points, counted from the
// main display's top left corner.
static napi_value Displays(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value list; napi_create_array(env, &list);
    CGDirectDisplayID displays[kMaxDisplays];
    uint32_t count = ActiveDisplays(displays), place = 0;
    for (uint32_t at = 0; at < count; at++) {
      NSString *uuid = UuidOf(displays[at]);
      const char *utf8 = uuid.UTF8String;
      if (!utf8) continue;
      CGRect bounds = CGDisplayBounds(displays[at]);
      napi_value one, id; napi_create_object(env, &one);
      napi_create_string_utf8(env, utf8, NAPI_AUTO_LENGTH, &id);
      napi_set_named_property(env, one, "id", id);
      napi_set_named_property(env, one, "x", DisplayNum(env, round(bounds.origin.x)));
      napi_set_named_property(env, one, "y", DisplayNum(env, round(bounds.origin.y)));
      napi_set_named_property(env, one, "width", DisplayNum(env, round(bounds.size.width)));
      napi_set_named_property(env, one, "height", DisplayNum(env, round(bounds.size.height)));
      napi_set_element(env, list, place++, one);
    }
    return list;
  }
}

// setDisplayOrigins([{ id, x, y }, …]): puts each display at its place, all
// at once, as System Settings does; whether macOS did. Nothing is moved
// unless every one named is connected and every place is a whole number.
static napi_value SetDisplayOrigins(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    bool isArray = false; uint32_t length = 0;
    if (argc < 1 || napi_is_array(env, argv[0], &isArray) != napi_ok || !isArray) return DisplayBool(env, false);
    if (napi_get_array_length(env, argv[0], &length) != napi_ok || length == 0 || length > kMaxDisplays) {
      return DisplayBool(env, false);
    }
    CGDirectDisplayID displays[kMaxDisplays];
    uint32_t count = ActiveDisplays(displays);
    CGDirectDisplayID which[kMaxDisplays]; int32_t xs[kMaxDisplays], ys[kMaxDisplays];
    for (uint32_t at = 0; at < length; at++) {
      napi_value one, id, x, y;
      char text[64]; size_t textLength = 0;
      if (napi_get_element(env, argv[0], at, &one) != napi_ok ||
          napi_get_named_property(env, one, "id", &id) != napi_ok ||
          napi_get_named_property(env, one, "x", &x) != napi_ok ||
          napi_get_named_property(env, one, "y", &y) != napi_ok ||
          napi_get_value_string_utf8(env, id, text, sizeof text, &textLength) != napi_ok ||
          napi_get_value_int32(env, x, &xs[at]) != napi_ok ||
          napi_get_value_int32(env, y, &ys[at]) != napi_ok) {
        // A value of the wrong kind leaves an exception waiting: it is
        // cleared, as the answer says it all.
        napi_value thrown; bool pending = false;
        if (napi_is_exception_pending(env, &pending) == napi_ok && pending) {
          napi_get_and_clear_last_exception(env, &thrown);
        }
        return DisplayBool(env, false);
      }
      NSString *wanted = [[NSString alloc] initWithBytes:text length:textLength encoding:NSUTF8StringEncoding];
      which[at] = kCGNullDirectDisplay;
      for (uint32_t other = 0; other < count; other++) {
        NSString *uuid = UuidOf(displays[other]);
        if (wanted && uuid && [uuid caseInsensitiveCompare:wanted] == NSOrderedSame) which[at] = displays[other];
      }
      if (which[at] == kCGNullDirectDisplay) return DisplayBool(env, false);
    }
    CGDisplayConfigRef config = nullptr;
    if (CGBeginDisplayConfiguration(&config) != kCGErrorSuccess || !config) return DisplayBool(env, false);
    for (uint32_t at = 0; at < length; at++) {
      if (CGConfigureDisplayOrigin(config, which[at], xs[at], ys[at]) != kCGErrorSuccess) {
        CGCancelDisplayConfiguration(config);
        return DisplayBool(env, false);
      }
    }
    // Kept as System Settings keeps it, so that macOS has the same
    // arrangement in mind for these displays as the person does.
    return DisplayBool(env, CGCompleteDisplayConfiguration(config, kCGConfigurePermanently) == kCGErrorSuccess);
  }
}

// What is called when the displays change; null while nothing watches.
static napi_threadsafe_function gDisplaysChanged = nullptr;

// macOS tells of each display twice: before its change, which says nothing
// yet, and after.
static void DisplaysChanged(CGDirectDisplayID display, CGDisplayChangeSummaryFlags flags, void *context) {
  if (flags & kCGDisplayBeginConfigurationFlag) return;
  if (gDisplaysChanged) napi_call_threadsafe_function(gDisplaysChanged, nullptr, napi_tsfn_nonblocking);
}

// watchDisplays(fn): calls fn, with nothing, each time the displays have
// changed, in place of any function given before. watchDisplays(null)
// stops. Whether it now watches.
static napi_value WatchDisplays(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (gDisplaysChanged) {
    CGDisplayRemoveReconfigurationCallback(DisplaysChanged, nullptr);
    napi_release_threadsafe_function(gDisplaysChanged, napi_tsfn_abort);
    gDisplaysChanged = nullptr;
  }
  napi_valuetype type = napi_undefined;
  if (argc < 1 || napi_typeof(env, argv[0], &type) != napi_ok || type != napi_function) return DisplayBool(env, false);
  napi_value name; napi_create_string_utf8(env, "displaysChanged", NAPI_AUTO_LENGTH, &name);
  napi_threadsafe_function fn = nullptr;
  if (napi_create_threadsafe_function(env, argv[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr, nullptr, &fn) != napi_ok) {
    return DisplayBool(env, false);
  }
  // Watching alone doesn't keep the process running.
  napi_unref_threadsafe_function(env, fn);
  if (CGDisplayRegisterReconfigurationCallback(DisplaysChanged, nullptr) != kCGErrorSuccess) {
    napi_release_threadsafe_function(fn, napi_tsfn_abort);
    return DisplayBool(env, false);
  }
  gDisplaysChanged = fn;
  return DisplayBool(env, true);
}

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterDisplays(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"displays", Displays},
      {"setDisplayOrigins", SetDisplayOrigins},
      {"watchDisplays", WatchDisplays}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
