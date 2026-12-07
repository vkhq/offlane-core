// SPDX-License-Identifier: GPL-3.0-or-later
// The keyboard's input sources, for the launcher to switch to one as it
// opens and back as it closes: which are turned on in System Settings, which
// is in use, and switching to one. Text Input Sources is asked on the main
// thread, which is the one Node calls these on. Built into
// launcher_native.node with launcher_native.mm, which registers it.
#import <Carbon/Carbon.h>
#import <Foundation/Foundation.h>
#include <node_api.h>

static napi_value SourceNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
static napi_value SourceBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
static napi_value SourceStr(napi_env env, NSString *s) {
  const char *utf8 = s.UTF8String;
  if (!utf8) return SourceNull(env);
  napi_value v; napi_create_string_utf8(env, utf8, NAPI_AUTO_LENGTH, &v); return v;
}

// The keyboard input sources that are turned on and can be switched to,
// with `sourceId` only the one that has it. The caller releases the list.
static CFArrayRef CopySources(NSString *sourceId) {
  NSMutableDictionary *want = [@{
    (__bridge NSString *)kTISPropertyInputSourceCategory : (__bridge NSString *)kTISCategoryKeyboardInputSource,
    (__bridge NSString *)kTISPropertyInputSourceIsSelectCapable : @YES,
    (__bridge NSString *)kTISPropertyInputSourceIsEnabled : @YES,
  } mutableCopy];
  if (sourceId) want[(__bridge NSString *)kTISPropertyInputSourceID] = sourceId;
  return TISCreateInputSourceList((__bridge CFDictionaryRef)want, false);
}

static NSString *PropertyOf(TISInputSourceRef source, CFStringRef key) {
  CFTypeRef value = TISGetInputSourceProperty(source, key);
  if (!value || CFGetTypeID(value) != CFStringGetTypeID()) return nil;
  return (__bridge NSString *)value;
}

// inputSources(): [{ id, name }, …], in the order macOS lists them.
static napi_value InputSources(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value list; napi_create_array(env, &list);
    CFArrayRef sources = CopySources(nil);
    if (!sources) return list;
    uint32_t place = 0;
    for (CFIndex at = 0; at < CFArrayGetCount(sources); at++) {
      TISInputSourceRef source = (TISInputSourceRef)CFArrayGetValueAtIndex(sources, at);
      NSString *sourceId = PropertyOf(source, kTISPropertyInputSourceID);
      NSString *name = PropertyOf(source, kTISPropertyLocalizedName);
      if (!sourceId) continue;
      napi_value one; napi_create_object(env, &one);
      napi_set_named_property(env, one, "id", SourceStr(env, sourceId));
      napi_set_named_property(env, one, "name", SourceStr(env, name ?: sourceId));
      napi_set_element(env, list, place++, one);
    }
    CFRelease(sources);
    return list;
  }
}

// currentInputSource(): the id of the one in use, or null.
static napi_value CurrentInputSource(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    TISInputSourceRef source = TISCopyCurrentKeyboardInputSource();
    if (!source) return SourceNull(env);
    NSString *sourceId = PropertyOf(source, kTISPropertyInputSourceID);
    napi_value answer = sourceId ? SourceStr(env, sourceId) : SourceNull(env);
    CFRelease(source);
    return answer;
  }
}

// selectInputSource(id): switches to one that is turned on; whether macOS
// did. One that isn't turned on is never turned on here.
static napi_value SelectInputSource(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    napi_valuetype type;
    if (argc < 1 || napi_typeof(env, argv[0], &type) != napi_ok || type != napi_string) return SourceBool(env, false);
    char text[256]; size_t length = 0;
    if (napi_get_value_string_utf8(env, argv[0], text, sizeof text, &length) != napi_ok || length == 0) {
      return SourceBool(env, false);
    }
    NSString *sourceId = [[NSString alloc] initWithBytes:text length:length encoding:NSUTF8StringEncoding];
    if (!sourceId) return SourceBool(env, false);
    CFArrayRef sources = CopySources(sourceId);
    if (!sources) return SourceBool(env, false);
    bool done = false;
    if (CFArrayGetCount(sources) > 0) {
      done = TISSelectInputSource((TISInputSourceRef)CFArrayGetValueAtIndex(sources, 0)) == noErr;
    }
    CFRelease(sources);
    return SourceBool(env, done);
  }
}

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterInputSource(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"inputSources", InputSources},
      {"currentInputSource", CurrentInputSource},
      {"selectInputSource", SelectInputSource}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
