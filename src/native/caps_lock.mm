// SPDX-License-Identifier: GPL-3.0-or-later
// Caps Lock's state, for Combo Key. Once Caps Lock is sent as another key,
// the person can no longer turn it off with that key, so the core turns it
// off as Combo Key starts; and a combo key pressed alone may stand for Caps
// Lock, which the event tap (input_tap.mm) turns on or off through
// ToggleCapsLock. Both go through the HID system's own lock state, which is
// what the key itself changes and what its light shows. Built into
// launcher_native.node with launcher_native.mm, which registers it.
#import <Foundation/Foundation.h>
#import <IOKit/IOKitLib.h>
#import <IOKit/hidsystem/IOHIDLib.h>
#import <IOKit/hidsystem/IOHIDParameter.h>
#include <node_api.h>

namespace {

napi_value CapsNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
napi_value CapsBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }

// Opens the HID system for one read or change; MACH_PORT_NULL if it can't.
io_connect_t OpenHidSystem() {
  io_service_t service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching(kIOHIDSystemClass));
  if (!service) return MACH_PORT_NULL;
  io_connect_t connect = MACH_PORT_NULL;
  kern_return_t opened = IOServiceOpen(service, mach_task_self(), kIOHIDParamConnectType, &connect);
  IOObjectRelease(service);
  return opened == KERN_SUCCESS ? connect : MACH_PORT_NULL;
}

// Caps Lock's state into `on`; false where it can't be read.
bool ReadCapsLock(bool *on) {
  io_connect_t connect = OpenHidSystem();
  if (!connect) return false;
  bool state = false;
  kern_return_t read = IOHIDGetModifierLockState(connect, kIOHIDCapsLockState, &state);
  IOServiceClose(connect);
  if (read != KERN_SUCCESS) return false;
  *on = state;
  return true;
}

bool WriteCapsLock(bool on) {
  io_connect_t connect = OpenHidSystem();
  if (!connect) return false;
  kern_return_t written = IOHIDSetModifierLockState(connect, kIOHIDCapsLockState, on);
  IOServiceClose(connect);
  return written == KERN_SUCCESS;
}

// capsLockOn(): whether Caps Lock is on; null where it can't be read.
napi_value CapsLockOn(napi_env env, napi_callback_info info) {
  bool on = false;
  return ReadCapsLock(&on) ? CapsBool(env, on) : CapsNull(env);
}

// setCapsLock(on): turns Caps Lock on or off; whether it could.
napi_value SetCapsLock(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  bool on = false;
  if (argc < 1 || napi_get_value_bool(env, argv[0], &on) != napi_ok) return CapsBool(env, false);
  return CapsBool(env, WriteCapsLock(on));
}

}  // namespace

// For the event tap's thread: turns Caps Lock the other way; whether it
// could.
bool ToggleCapsLock() {
  bool on = false;
  return ReadCapsLock(&on) && WriteCapsLock(!on);
}

void RegisterCapsLock(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"capsLockOn", CapsLockOn}, {"setCapsLock", SetCapsLock}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
