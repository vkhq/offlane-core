// SPDX-License-Identifier: GPL-3.0-or-later
// What Button Mapper asks of macOS once the input monitor has kept a mouse
// button from the app: a shortcut pressed in the app in front, or Mission
// Control opened. Which shortcut, and when, is decided in the core
// (shared/tweaks/buttonMapper.ts); this only carries it out. Built into
// launcher_native.node with launcher_native.mm, which registers it.
//
// The keys carry this process's id, so the event tap (input_tap.mm) lets
// them through as Offlane's own and no rule matches them again.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Carbon/Carbon.h>
#include <node_api.h>

#include <cstring>

namespace {

napi_value MapperBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }

// A modifier's name, as the core gives it, to its flag; 0 for any other.
CGEventFlags FlagOf(napi_env env, napi_value value) {
  char name[8] = {0};
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, name, sizeof name, &length) != napi_ok) return 0;
  if (strcmp(name, "cmd") == 0) return kCGEventFlagMaskCommand;
  if (strcmp(name, "ctrl") == 0) return kCGEventFlagMaskControl;
  if (strcmp(name, "opt") == 0) return kCGEventFlagMaskAlternate;
  if (strcmp(name, "shift") == 0) return kCGEventFlagMaskShift;
  return 0;
}

// The arrows, and the keys macOS reaches through fn on a Mac keyboard:
// macOS sets fn on them itself as they are pressed, and some shortcuts
// (moving between Spaces) are only taken with it set.
bool IsFnKey(CGKeyCode key) {
  switch (key) {
    case kVK_LeftArrow: case kVK_RightArrow: case kVK_UpArrow: case kVK_DownArrow:
    case kVK_Home: case kVK_End: case kVK_PageUp: case kVK_PageDown: case kVK_ForwardDelete:
    case kVK_F1: case kVK_F2: case kVK_F3: case kVK_F4: case kVK_F5: case kVK_F6: case kVK_F7:
    case kVK_F8: case kVK_F9: case kVK_F10: case kVK_F11: case kVK_F12: case kVK_F13: case kVK_F14:
    case kVK_F15: case kVK_F16: case kVK_F17: case kVK_F18: case kVK_F19: case kVK_F20:
      return true;
    default:
      return false;
  }
}

bool IsArrow(CGKeyCode key) {
  return key == kVK_LeftArrow || key == kVK_RightArrow || key == kVK_UpArrow || key == kVK_DownArrow;
}

// pressShortcut(key, mods): presses the key with exactly these modifiers,
// whatever the person holds; whether it was posted. Anything not a key
// code or a known modifier is refused, with nothing pressed.
napi_value PressShortcut(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 2; napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    if (argc < 2) return MapperBool(env, false);
    int32_t key = -1;
    if (napi_get_value_int32(env, argv[0], &key) != napi_ok || key < 0 || key > 127) return MapperBool(env, false);
    bool isArray = false;
    if (napi_is_array(env, argv[1], &isArray) != napi_ok || !isArray) return MapperBool(env, false);
    uint32_t count = 0;
    napi_get_array_length(env, argv[1], &count);
    if (count > 4) return MapperBool(env, false);
    CGEventFlags flags = 0;
    for (uint32_t i = 0; i < count; i++) {
      napi_value item;
      if (napi_get_element(env, argv[1], i, &item) != napi_ok) return MapperBool(env, false);
      CGEventFlags flag = FlagOf(env, item);
      if (!flag) return MapperBool(env, false);
      flags |= flag;
    }
    if (!AXIsProcessTrusted()) return MapperBool(env, false);
    CGKeyCode code = (CGKeyCode)key;
    if (IsFnKey(code)) flags |= kCGEventFlagMaskSecondaryFn;
    if (IsArrow(code)) flags |= kCGEventFlagMaskNumericPad;
    // Its own state: the modifiers the person holds aren't added.
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (!source) return MapperBool(env, false);
    CGEventRef down = CGEventCreateKeyboardEvent(source, code, true);
    CGEventRef up = CGEventCreateKeyboardEvent(source, code, false);
    bool made = down && up;
    if (made) {
      CGEventSetFlags(down, flags); CGEventSetFlags(up, flags);
      CGEventPost(kCGHIDEventTap, down); CGEventPost(kCGHIDEventTap, up);
    }
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    CFRelease(source);
    return MapperBool(env, made);
  }
}

// openMissionControl(): opens Mission Control as its own app does, which
// works whatever its shortcut is set to; whether it was asked to open.
napi_value OpenMissionControl(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    NSWorkspace *workspace = [NSWorkspace sharedWorkspace];
    NSURL *app = [workspace URLForApplicationWithBundleIdentifier:@"com.apple.exposelauncher"];
    if (!app) return MapperBool(env, false);
    NSWorkspaceOpenConfiguration *configuration = [NSWorkspaceOpenConfiguration configuration];
    configuration.activates = YES;
    [workspace openApplicationAtURL:app configuration:configuration completionHandler:nil];
    return MapperBool(env, true);
  }
}

}  // namespace

void RegisterButtonMapper(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"pressShortcut", PressShortcut}, {"openMissionControl", OpenMissionControl}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
