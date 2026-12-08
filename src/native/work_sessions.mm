// SPDX-License-Identifier: GPL-3.0-or-later
// What Work Sessions needs to keep apps away: being told as each app starts
// or comes to the front, with its bundle id. It watches on its own, apart
// from the watch on the app in front in idle_apps.mm, so that each has one
// owner and turning one off never stops the other. NSWorkspace tells on the
// main thread, which is the one Node calls this on. Built into
// launcher_native.node with launcher_native.mm, which registers it.
#import <AppKit/AppKit.h>
#include <node_api.h>
#include <string>

static napi_value WorkBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }

// What is called as an app starts or comes forward, and the observers that
// tell of it; all null while nothing watches.
static napi_threadsafe_function gStarted = nullptr;
static id gLaunchObserver = nil;
static id gActivateObserver = nil;

// One app's news, carried to Node's thread and freed there.
struct AppNews {
  pid_t pid;
  std::string bundleId;
};

static void CallStarted(napi_env env, napi_value fn, void *context, void *data) {
  AppNews *news = static_cast<AppNews *>(data);
  if (env && fn && news) {
    napi_value args[2], undefined;
    napi_create_double(env, news->pid, &args[0]);
    napi_create_string_utf8(env, news->bundleId.c_str(), news->bundleId.size(), &args[1]);
    napi_get_undefined(env, &undefined);
    napi_call_function(env, undefined, fn, 2, args, nullptr);
  }
  delete news;
}

static void StopWatching() {
  NSNotificationCenter *centre = NSWorkspace.sharedWorkspace.notificationCenter;
  if (gLaunchObserver) [centre removeObserver:gLaunchObserver];
  if (gActivateObserver) [centre removeObserver:gActivateObserver];
  gLaunchObserver = nil;
  gActivateObserver = nil;
  if (gStarted) {
    napi_release_threadsafe_function(gStarted, napi_tsfn_abort);
    gStarted = nullptr;
  }
}

// watchAppStarts(fn): calls fn(pid, bundleId) each time an app starts or
// comes to the front, in place of any function given before; the bundle id
// is empty for an app with none. watchAppStarts(null) stops. Whether it now
// watches.
static napi_value WatchAppStarts(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    StopWatching();
    napi_valuetype type = napi_undefined;
    if (argc < 1 || napi_typeof(env, argv[0], &type) != napi_ok || type != napi_function) return WorkBool(env, false);
    napi_value name; napi_create_string_utf8(env, "appStarted", NAPI_AUTO_LENGTH, &name);
    napi_threadsafe_function fn = nullptr;
    if (napi_create_threadsafe_function(env, argv[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr, CallStarted, &fn) != napi_ok) {
      return WorkBool(env, false);
    }
    // Watching alone doesn't keep the process running.
    napi_unref_threadsafe_function(env, fn);
    gStarted = fn;
    void (^tell)(NSNotification *) = ^(NSNotification *note) {
      NSRunningApplication *app = note.userInfo[NSWorkspaceApplicationKey];
      if (!app || !gStarted) return;
      AppNews *news = new AppNews{app.processIdentifier, app.bundleIdentifier ? app.bundleIdentifier.UTF8String : ""};
      if (napi_call_threadsafe_function(gStarted, news, napi_tsfn_nonblocking) != napi_ok) delete news;
    };
    NSNotificationCenter *centre = NSWorkspace.sharedWorkspace.notificationCenter;
    gLaunchObserver = [centre addObserverForName:NSWorkspaceDidLaunchApplicationNotification object:nil queue:nil usingBlock:tell];
    gActivateObserver = [centre addObserverForName:NSWorkspaceDidActivateApplicationNotification object:nil queue:nil usingBlock:tell];
    return WorkBool(env, true);
  }
}

void RegisterWorkSessions(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "watchAppStarts", NAPI_AUTO_LENGTH, WatchAppStarts, nullptr, &fn);
  napi_set_named_property(env, exports, "watchAppStarts", fn);
}
