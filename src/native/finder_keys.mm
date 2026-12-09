// SPDX-License-Identifier: GPL-3.0-or-later
// What Finder Keys reads of macOS once the input monitor has kept a key from
// Finder: what has the keyboard there, so that a name being typed keeps its
// keys, and how often an app has come to the front, so that a cut is
// forgotten once the person went elsewhere. What a key becomes is decided in
// the core (shared/tweaks/finderKeys.ts); the keys are pressed by
// pressShortcut (button_mapper.mm). Built into launcher_native.node with
// launcher_native.mm, which registers it.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <node_api.h>

#include <atomic>

namespace {

napi_value FinderNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }

napi_value FinderString(napi_env env, CFTypeRef value) {
  napi_value v;
  NSString *text = value && CFGetTypeID(value) == CFStringGetTypeID() ? (__bridge NSString *)value : @"";
  napi_create_string_utf8(env, text.UTF8String ?: "", NAPI_AUTO_LENGTH, &v);
  return v;
}

// How often an app has come to the front since this was first asked, and
// what counts it. Counted on the main thread, where NSWorkspace tells of it,
// and read on Node's, which is the same one; atomic all the same.
std::atomic<double> gActivations{0};
id gObserver = nil;

// focusedRole(pid): { role, subrole } of the element that has the keyboard
// in that app, each empty where it has none; null without Accessibility, or
// where the app doesn't answer.
napi_value FocusedRole(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    int32_t pid = 0;
    if (argc < 1 || napi_get_value_int32(env, argv[0], &pid) != napi_ok || pid <= 0) return FinderNull(env);
    if (!AXIsProcessTrusted()) return FinderNull(env);
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    if (!app) return FinderNull(env);
    // A Finder that hangs must not hold the keys up for long.
    AXUIElementSetMessagingTimeout(app, 0.2);
    CFTypeRef focused = nullptr, role = nullptr, subrole = nullptr;
    napi_value result = nullptr;
    if (AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute, &focused) == kAXErrorSuccess && focused &&
        CFGetTypeID(focused) == AXUIElementGetTypeID()) {
      AXUIElementRef element = (AXUIElementRef)focused;
      AXUIElementSetMessagingTimeout(element, 0.2);
      if (AXUIElementCopyAttributeValue(element, kAXRoleAttribute, &role) == kAXErrorSuccess) {
        AXUIElementCopyAttributeValue(element, kAXSubroleAttribute, &subrole);
        napi_create_object(env, &result);
        napi_set_named_property(env, result, "role", FinderString(env, role));
        napi_set_named_property(env, result, "subrole", FinderString(env, subrole));
      }
    }
    if (subrole) CFRelease(subrole);
    if (role) CFRelease(role);
    if (focused) CFRelease(focused);
    CFRelease(app);
    return result ?: FinderNull(env);
  }
}

// activationCount(): how often an app has come to the front since this was
// first called. Only a count is kept: which apps, nothing.
napi_value ActivationCount(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    if (!gObserver) {
      gObserver = [NSWorkspace.sharedWorkspace.notificationCenter
          addObserverForName:NSWorkspaceDidActivateApplicationNotification
                      object:nil
                       queue:nil
                  usingBlock:^(NSNotification *note) {
                    gActivations.store(gActivations.load() + 1);
                  }];
    }
    napi_value v;
    napi_create_double(env, gActivations.load(), &v);
    return v;
  }
}

}  // namespace

void RegisterFinderKeys(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"focusedRole", FocusedRole}, {"activationCount", ActivationCount}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
