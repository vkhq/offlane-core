// SPDX-License-Identifier: GPL-3.0-or-later
// The modifiers held on the keyboard now, for Window Cycler. The event tap
// (input_tap.mm) says when ⌥Tab goes down, but nothing of ⌥ being let go
// of, since only a double tap watches modifier keys; so while the cycler is
// open the core reads them here, every few milliseconds, until ⌥ is up.
// The HID system's state is the keys as they are pressed, not as Offlane
// or another app may have posted them. Built into launcher_native.node
// with launcher_native.mm, which registers it.
#import <CoreGraphics/CoreGraphics.h>
#include <node_api.h>

namespace {

// heldModifiers(): the modifiers held, by the names input rules use.
napi_value HeldModifiers(napi_env env, napi_callback_info info) {
  CGEventFlags flags = CGEventSourceFlagsState(kCGEventSourceStateHIDSystemState);
  const struct { CGEventFlags flag; const char *name; } all[] = {
      {kCGEventFlagMaskCommand, "cmd"},
      {kCGEventFlagMaskControl, "ctrl"},
      {kCGEventFlagMaskAlternate, "opt"},
      {kCGEventFlagMaskShift, "shift"},
      {kCGEventFlagMaskSecondaryFn, "fn"}};
  napi_value list;
  napi_create_array(env, &list);
  uint32_t at = 0;
  for (const auto &one : all) {
    if (!(flags & one.flag)) continue;
    napi_value name;
    napi_create_string_utf8(env, one.name, NAPI_AUTO_LENGTH, &name);
    napi_set_element(env, list, at++, name);
  }
  return list;
}

}  // namespace

void RegisterWindowCycler(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "heldModifiers", NAPI_AUTO_LENGTH, HeldModifiers, nullptr, &fn);
  napi_set_named_property(env, exports, "heldModifiers", fn);
}
