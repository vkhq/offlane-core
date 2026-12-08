// SPDX-License-Identifier: GPL-3.0-or-later
// The apps that run, for the launcher to act on one: which run and can be
// seen, whether each is hidden or in front, and hiding one or asking it to
// quit. NSRunningApplication needs no permission for any of it. Built into
// launcher_native.node with launcher_native.mm, which registers it.
#import <AppKit/AppKit.h>
#include <node_api.h>

static napi_value AppBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
static napi_value AppNum(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }
static napi_value AppStr(napi_env env, NSString *s) {
  const char *utf8 = s.UTF8String;
  napi_value v; napi_create_string_utf8(env, utf8 ?: "", NAPI_AUTO_LENGTH, &v); return v;
}

// The running app a call names by its process id, its first argument; nil
// for anything that isn't the id of one, and for this process itself.
static NSRunningApplication *AppOf(napi_env env, napi_value value) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_number) return nil;
  int32_t pid = 0;
  if (napi_get_value_int32(env, value, &pid) != napi_ok || pid <= 0 || pid == getpid()) return nil;
  return [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
}

// runningApps(): [{ pid, bundleId, path, hidden, front }, …]. Background
// agents with no Dock icon and no menu bar item are left out: there is
// nothing of theirs to hide, and they aren't a person's to quit.
static napi_value RunningApps(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value list; napi_create_array(env, &list);
    uint32_t place = 0;
    for (NSRunningApplication *app in NSWorkspace.sharedWorkspace.runningApplications) {
      if (app.activationPolicy == NSApplicationActivationPolicyProhibited || app.terminated) continue;
      napi_value one; napi_create_object(env, &one);
      napi_set_named_property(env, one, "pid", AppNum(env, app.processIdentifier));
      napi_set_named_property(env, one, "bundleId", AppStr(env, app.bundleIdentifier ?: @""));
      napi_set_named_property(env, one, "path", AppStr(env, app.bundleURL.path ?: @""));
      napi_set_named_property(env, one, "hidden", AppBool(env, app.hidden));
      napi_set_named_property(env, one, "front", AppBool(env, app.active));
      napi_set_element(env, list, place++, one);
    }
    return list;
  }
}

// hideApp(pid): hides it, as ⌘H does; whether macOS took the request.
static napi_value HideApp(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    NSRunningApplication *app = argc < 1 ? nil : AppOf(env, argv[0]);
    return AppBool(env, app && [app hide]);
  }
}

// quitApp(pid, force): asks it to quit, as ⌘Q does, so it may ask about
// unsaved changes; with force true, ends it at once. Whether macOS took the
// request, which says nothing of whether the app has gone yet. Anything but
// true for force is the polite way.
static napi_value QuitApp(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 2; napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    NSRunningApplication *app = argc < 1 ? nil : AppOf(env, argv[0]);
    if (!app) return AppBool(env, false);
    bool force = false;
    napi_valuetype type;
    if (argc > 1 && napi_typeof(env, argv[1], &type) == napi_ok && type == napi_boolean) {
      napi_get_value_bool(env, argv[1], &force);
    }
    return AppBool(env, force ? [app forceTerminate] : [app terminate]);
  }
}

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterAppControl(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"runningApps", RunningApps}, {"hideApp", HideApp}, {"quitApp", QuitApp}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
