// SPDX-License-Identifier: GPL-3.0-or-later
// Bluetooth's power, for turning it off while the Mac sleeps: whether macOS
// lets Offlane use Bluetooth, asking it, and reading and switching the
// controller's power. The power calls are IOBluetooth's own preference
// calls, which Apple doesn't document: they are looked up as the module
// loads, so that a macOS without them leaves the module loading, and
// bluetoothSwitchable() says so. Nothing touches Bluetooth unless macOS
// already allows it, and nothing is asked for where the app gives no reason
// to show, which macOS would end the process for. Built into
// launcher_native.node with launcher_native.mm, which registers it.
#import <CoreBluetooth/CoreBluetooth.h>
#import <Foundation/Foundation.h>
#include <dlfcn.h>
#include <node_api.h>

typedef int (*GetPowerFn)(void);
typedef void (*SetPowerFn)(int);

static GetPowerFn getPower = nullptr;
static SetPowerFn setPower = nullptr;

static napi_value BtNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
static napi_value BtBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
static napi_value BtStr(napi_env env, const char *s) {
  napi_value v; napi_create_string_utf8(env, s, NAPI_AUTO_LENGTH, &v); return v;
}

// Finds the two power calls, once.
static void FindPowerCalls() {
  static bool looked = false;
  if (looked) return;
  looked = true;
  void *framework = dlopen("/System/Library/Frameworks/IOBluetooth.framework/IOBluetooth", RTLD_LAZY);
  if (!framework) return;
  getPower = (GetPowerFn)dlsym(framework, "IOBluetoothPreferenceGetControllerPowerState");
  setPower = (SetPowerFn)dlsym(framework, "IOBluetoothPreferenceSetControllerPowerState");
  if (!getPower || !setPower) {
    getPower = nullptr;
    setPower = nullptr;
  }
}

// Whether the app says why it uses Bluetooth: without that, macOS ends a
// process that asks for it, so it is never asked.
static bool CanAsk() {
  return [NSBundle.mainBundle objectForInfoDictionaryKey:@"NSBluetoothAlwaysUsageDescription"] != nil;
}

static bool Allowed() {
  return CBManager.authorization == CBManagerAuthorizationAllowedAlways;
}

// bluetoothSwitchable(): whether the power calls were found.
static napi_value BluetoothSwitchable(napi_env env, napi_callback_info info) {
  FindPowerCalls();
  return BtBool(env, getPower != nullptr && setPower != nullptr);
}

// bluetoothAccess(): 'granted' | 'denied' | 'unasked' | 'unknown'.
static napi_value BluetoothAccess(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    switch (CBManager.authorization) {
      case CBManagerAuthorizationAllowedAlways: return BtStr(env, "granted");
      case CBManagerAuthorizationDenied:
      case CBManagerAuthorizationRestricted: return BtStr(env, "denied");
      case CBManagerAuthorizationNotDetermined: return BtStr(env, CanAsk() ? "unasked" : "unknown");
      default: return BtStr(env, "unknown");
    }
  }
}

// Kept for as long as the core runs: macOS asks while one exists.
static CBCentralManager *asker = nil;

// askBluetoothAccess(): has macOS ask the person, the first time; whether
// it could be asked.
static napi_value AskBluetoothAccess(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    if (CBManager.authorization != CBManagerAuthorizationNotDetermined || !CanAsk()) return BtBool(env, false);
    if (!asker) {
      asker = [[CBCentralManager alloc] initWithDelegate:nil
                                                   queue:nil
                                                 options:@{CBCentralManagerOptionShowPowerAlertKey : @NO}];
    }
    return BtBool(env, true);
  }
}

// bluetoothPower(): whether the controller is on; null where it can't be
// read, or macOS doesn't allow it.
static napi_value BluetoothPower(napi_env env, napi_callback_info info) {
  FindPowerCalls();
  if (!getPower || !Allowed()) return BtNull(env);
  return BtBool(env, getPower() != 0);
}

// setBluetoothPower(on): asks the controller to turn on or off; whether it
// was asked. It changes a moment later.
static napi_value SetBluetoothPower(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  bool on = false;
  if (argc < 1 || napi_get_value_bool(env, argv[0], &on) != napi_ok) return BtBool(env, false);
  FindPowerCalls();
  if (!setPower || !Allowed()) return BtBool(env, false);
  setPower(on ? 1 : 0);
  return BtBool(env, true);
}

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterBluetooth(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"bluetoothSwitchable", BluetoothSwitchable},
      {"bluetoothAccess", BluetoothAccess},
      {"askBluetoothAccess", AskBluetoothAccess},
      {"bluetoothPower", BluetoothPower},
      {"setBluetoothPower", SetBluetoothPower}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
