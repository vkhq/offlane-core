// SPDX-License-Identifier: GPL-3.0-or-later
// Permission Check's part in the core: who the core is as macOS sees it, and
// what macOS says of, and answers to, a request for Accessibility, Input
// Monitoring, Screen Recording, the camera and the microphone made from the
// core's own process. Which ones are asked, in what order, and what is made
// of the answers is decided in shared/launcher/permissionCheck.ts; this only
// reads and asks. Nothing here asks at start: only probeAsk does, and only
// when the person runs the check. A request whose reason the app's
// Info.plist lacks is never made, as macOS would end the process. Built into
// launcher_native.node with launcher_native.mm, which registers it.
#import <AVFoundation/AVFoundation.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Foundation/Foundation.h>
#import <IOKit/hidsystem/IOHIDLib.h>
#import <Security/Security.h>
#include <libproc.h>
#include <node_api.h>
#include <unistd.h>

#include <string>

static napi_value ProbeNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }

static napi_value ProbeBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }

static napi_value ProbeText(napi_env env, NSString *text) {
  if (!text) return ProbeNull(env);
  napi_value v;
  napi_create_string_utf8(env, text.UTF8String, NAPI_AUTO_LENGTH, &v);
  return v;
}

static bool ProbeString(napi_env env, napi_value value, std::string *out) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return false;
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok || length > 256) return false;
  out->assign(length + 1, '\0');
  napi_get_value_string_utf8(env, value, &(*out)[0], length + 1, &length);
  out->resize(length);
  return true;
}

// The reason key a request needs in the app's Info.plist, or nil for one
// asked in System Settings, which needs none.
static NSString *ReasonKey(const std::string &permission) {
  if (permission == "camera") return @"NSCameraUsageDescription";
  if (permission == "microphone") return @"NSMicrophoneUsageDescription";
  return nil;
}

// Whether the app's Info.plist holds a key with text. The core runs as the
// app's own binary, so its main bundle is the app.
static bool HasReason(NSString *key) {
  id value = [[NSBundle mainBundle] objectForInfoDictionaryKey:key];
  return [value isKindOfClass:[NSString class]] && [(NSString *)value length] > 0;
}

static const char *MediaWord(AVAuthorizationStatus status) {
  switch (status) {
    case AVAuthorizationStatusAuthorized: return "granted";
    case AVAuthorizationStatusDenied: return "denied";
    case AVAuthorizationStatusRestricted: return "restricted";
    case AVAuthorizationStatusNotDetermined: return "not-asked";
  }
  return "unknown";
}

// What macOS says of a permission in this process, as the check names it.
// Accessibility and Screen Recording say only whether they are allowed, not
// whether the person was ever asked.
static const char *StatusOf(const std::string &permission) {
  if (permission == "accessibility") return AXIsProcessTrusted() ? "granted" : "denied";
  if (permission == "input-monitoring") {
    switch (IOHIDCheckAccess(kIOHIDRequestTypeListenEvent)) {
      case kIOHIDAccessTypeGranted: return "granted";
      case kIOHIDAccessTypeDenied: return "denied";
      default: return "not-asked";
    }
  }
  if (permission == "screen-recording") return CGPreflightScreenCaptureAccess() ? "granted" : "denied";
  if (permission == "camera") return MediaWord([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo]);
  if (permission == "microphone") return MediaWord([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio]);
  return "unknown";
}

// probeProcess(): { pid, path, id, team, macos }, with null for what can't
// be read. The signature is the one on disk, as System Settings goes by it.
static napi_value ProbeProcess(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value result;
    napi_create_object(env, &result);
    napi_value pid;
    napi_create_int32(env, getpid(), &pid);
    napi_set_named_property(env, result, "pid", pid);
    char path[PROC_PIDPATHINFO_MAXSIZE];
    int length = proc_pidpath(getpid(), path, sizeof(path));
    napi_set_named_property(env, result, "path",
                            length > 0 ? ProbeText(env, [[NSString alloc] initWithBytes:path length:length encoding:NSUTF8StringEncoding]) : ProbeNull(env));
    NSString *identifier = nil, *team = nil;
    SecCodeRef code = nullptr;
    SecStaticCodeRef onDisk = nullptr;
    CFDictionaryRef signing = nullptr;
    if (SecCodeCopySelf(kSecCSDefaultFlags, &code) == errSecSuccess &&
        SecCodeCopyStaticCode(code, kSecCSDefaultFlags, &onDisk) == errSecSuccess &&
        SecCodeCopySigningInformation(onDisk, kSecCSSigningInformation, &signing) == errSecSuccess && signing) {
      NSDictionary *found = (__bridge NSDictionary *)signing;
      id one = found[(__bridge NSString *)kSecCodeInfoIdentifier];
      id two = found[(__bridge NSString *)kSecCodeInfoTeamIdentifier];
      if ([one isKindOfClass:[NSString class]]) identifier = one;
      if ([two isKindOfClass:[NSString class]]) team = two;
    }
    napi_set_named_property(env, result, "id", ProbeText(env, identifier));
    napi_set_named_property(env, result, "team", ProbeText(env, team));
    if (signing) CFRelease(signing);
    if (onDisk) CFRelease(onDisk);
    if (code) CFRelease(code);
    NSOperatingSystemVersion version = [[NSProcessInfo processInfo] operatingSystemVersion];
    NSString *macos = [NSString stringWithFormat:@"%ld.%ld.%ld", (long)version.majorVersion,
                                                 (long)version.minorVersion, (long)version.patchVersion];
    napi_set_named_property(env, result, "macos", ProbeText(env, macos));
    return result;
  }
}

// probeReasons(keys): those of the keys the app's Info.plist holds, each
// with text.
static napi_value ProbeReasons(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    napi_value found;
    napi_create_array(env, &found);
    bool isArray = false;
    if (argc < 1 || napi_is_array(env, argv[0], &isArray) != napi_ok || !isArray) return found;
    uint32_t count = 0, kept = 0;
    napi_get_array_length(env, argv[0], &count);
    for (uint32_t i = 0; i < count && i < 64; i++) {
      napi_value item;
      std::string key;
      if (napi_get_element(env, argv[0], i, &item) != napi_ok || !ProbeString(env, item, &key)) continue;
      NSString *name = [NSString stringWithUTF8String:key.c_str()];
      if (name && HasReason(name)) napi_set_element(env, found, kept++, ProbeText(env, name));
    }
    return found;
  }
}

// probeStatus(permission): what macOS says of it in the core; never asks.
static napi_value ProbeStatus(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    std::string permission;
    if (argc < 1 || !ProbeString(env, argv[0], &permission)) return ProbeText(env, @"unknown");
    return ProbeText(env, [NSString stringWithUTF8String:StatusOf(permission)]);
  }
}

// Calls the function given with what was answered, once.
static void CallAnswered(napi_env env, napi_value fn, void *context, void *data) {
  std::string *answer = static_cast<std::string *>(data);
  if (env && fn && answer) {
    napi_value arg, undefined;
    napi_get_undefined(env, &undefined);
    napi_create_string_utf8(env, answer->c_str(), NAPI_AUTO_LENGTH, &arg);
    napi_call_function(env, undefined, fn, 1, &arg, nullptr);
  }
  delete answer;
}

// Hands an answer to the function waiting for it, from any thread, and
// lets go of it.
static void Answer(napi_threadsafe_function fn, const char *word) {
  std::string *answer = new std::string(word);
  if (napi_call_threadsafe_function(fn, answer, napi_tsfn_nonblocking) != napi_ok) delete answer;
  napi_release_threadsafe_function(fn, napi_tsfn_release);
}

// probeAsk(permission, done): asks macOS for it, and calls done once with
// what it answered. Accessibility, Input Monitoring and Screen Recording
// answer at once, as the person answers in System Settings; the camera and
// the microphone once the person has. Whether it asked.
static napi_value ProbeAsk(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 2; napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    std::string permission;
    napi_valuetype type = napi_undefined;
    if (argc < 2 || !ProbeString(env, argv[0], &permission) || napi_typeof(env, argv[1], &type) != napi_ok ||
        type != napi_function) {
      return ProbeBool(env, false);
    }
    bool known = permission == "accessibility" || permission == "input-monitoring" ||
                 permission == "screen-recording" || permission == "camera" || permission == "microphone";
    if (!known) return ProbeBool(env, false);
    NSString *reason = ReasonKey(permission);
    if (reason && !HasReason(reason)) return ProbeBool(env, false);

    napi_value name;
    napi_create_string_utf8(env, "permissionAnswered", NAPI_AUTO_LENGTH, &name);
    napi_threadsafe_function fn = nullptr;
    if (napi_create_threadsafe_function(env, argv[1], nullptr, name, 0, 1, nullptr, nullptr, nullptr, CallAnswered,
                                        &fn) != napi_ok) {
      return ProbeBool(env, false);
    }
    if (permission == "accessibility") {
      NSDictionary *options = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt : @YES};
      Answer(fn, AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options) ? "granted" : "denied");
    } else if (permission == "input-monitoring") {
      Answer(fn, CGRequestListenEventAccess() ? "granted" : "denied");
    } else if (permission == "screen-recording") {
      Answer(fn, CGRequestScreenCaptureAccess() ? "granted" : "denied");
    } else {
      AVMediaType media = permission == "camera" ? AVMediaTypeVideo : AVMediaTypeAudio;
      // Called on a queue of macOS's own once the person has answered, or
      // at once where they were asked before.
      [AVCaptureDevice requestAccessForMediaType:media
                               completionHandler:^(BOOL granted) {
                                 Answer(fn, granted ? "granted" : "denied");
                               }];
    }
    return ProbeBool(env, true);
  }
}

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterPermissionCheck(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"probeProcess", ProbeProcess}, {"probeReasons", ProbeReasons}, {"probeStatus", ProbeStatus},
      {"probeAsk", ProbeAsk}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
