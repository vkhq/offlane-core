// SPDX-License-Identifier: GPL-3.0-or-later
// What Play Key Guard watches to know when its rule should change: sound
// starting or stopping on the output, the output changing, and apps starting
// or ending. It only says that something changed; the core then reads what
// is playing (soundPlayers, in idle_apps.mm) and which apps run
// (runningApps, in app_control.mm), and decides in shared/tweaks/playKey.ts.
// Built into launcher_native.node with launcher_native.mm, which registers
// it.
#import <AppKit/AppKit.h>
#import <CoreAudio/CoreAudio.h>
#include <node_api.h>

#include <mutex>

namespace {

napi_value PlayBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }

// The function to tell, held under a lock: Core Audio and NSWorkspace call
// from threads of their own while JavaScript may be stopping the watch.
std::mutex gLock;
napi_threadsafe_function gChanged = nullptr;

void Tell() {
  std::lock_guard<std::mutex> hold(gLock);
  if (gChanged) napi_call_threadsafe_function(gChanged, nullptr, napi_tsfn_nonblocking);
}

dispatch_queue_t gQueue = nullptr;
id gLaunched = nil;
id gEnded = nil;
// The output device watched, and the listeners, kept so each can be taken
// off again exactly.
AudioObjectID gDevice = kAudioObjectUnknown;
AudioObjectPropertyListenerBlock gRunning = nil;
AudioObjectPropertyListenerBlock gOutput = nil;

const AudioObjectPropertyAddress kDefaultOutput = {kAudioHardwarePropertyDefaultOutputDevice,
                                                   kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
const AudioObjectPropertyAddress kRunningSomewhere = {kAudioDevicePropertyDeviceIsRunningSomewhere,
                                                      kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};

AudioObjectID DefaultOutput() {
  AudioObjectID device = kAudioObjectUnknown;
  UInt32 size = sizeof device;
  if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &kDefaultOutput, 0, nullptr, &size, &device) != noErr) {
    return kAudioObjectUnknown;
  }
  return device;
}

// Moves the running listener to the output in use now. Only on gQueue, or
// before it has listeners.
void WatchDevice() {
  if (gDevice != kAudioObjectUnknown) {
    AudioObjectRemovePropertyListenerBlock(gDevice, &kRunningSomewhere, gQueue, gRunning);
  }
  gDevice = DefaultOutput();
  if (gDevice != kAudioObjectUnknown &&
      AudioObjectAddPropertyListenerBlock(gDevice, &kRunningSomewhere, gQueue, gRunning) != noErr) {
    gDevice = kAudioObjectUnknown;
  }
}

void StopWatching() {
  NSNotificationCenter *centre = NSWorkspace.sharedWorkspace.notificationCenter;
  if (gLaunched) [centre removeObserver:gLaunched];
  if (gEnded) [centre removeObserver:gEnded];
  gLaunched = nil;
  gEnded = nil;
  if (gQueue) {
    // On the queue, so no listener is running as they are taken off.
    dispatch_sync(gQueue, ^{
      if (gOutput) AudioObjectRemovePropertyListenerBlock(kAudioObjectSystemObject, &kDefaultOutput, gQueue, gOutput);
      if (gDevice != kAudioObjectUnknown) {
        AudioObjectRemovePropertyListenerBlock(gDevice, &kRunningSomewhere, gQueue, gRunning);
      }
      gDevice = kAudioObjectUnknown;
      gOutput = nil;
      gRunning = nil;
    });
  }
  std::lock_guard<std::mutex> hold(gLock);
  if (gChanged) napi_release_threadsafe_function(gChanged, napi_tsfn_abort);
  gChanged = nullptr;
}

// watchPlayback(fn): calls fn, with nothing, each time sound starts or stops
// on the output, the output changes, or an app starts or ends, in place of
// any function given before; watchPlayback(null) stops, leaving nothing
// watched. Whether it now watches.
napi_value WatchPlayback(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    StopWatching();
    napi_valuetype type = napi_undefined;
    if (argc < 1 || napi_typeof(env, argv[0], &type) != napi_ok || type != napi_function) return PlayBool(env, false);
    napi_value name; napi_create_string_utf8(env, "playbackChanged", NAPI_AUTO_LENGTH, &name);
    napi_threadsafe_function fn = nullptr;
    if (napi_create_threadsafe_function(env, argv[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr, nullptr, &fn) != napi_ok) {
      return PlayBool(env, false);
    }
    // Watching alone doesn't keep the process running.
    napi_unref_threadsafe_function(env, fn);
    {
      std::lock_guard<std::mutex> hold(gLock);
      gChanged = fn;
    }
    if (!gQueue) gQueue = dispatch_queue_create("offlane.playback", DISPATCH_QUEUE_SERIAL);
    gRunning = ^(UInt32 count, const AudioObjectPropertyAddress *addresses) {
      Tell();
    };
    gOutput = ^(UInt32 count, const AudioObjectPropertyAddress *addresses) {
      WatchDevice();
      Tell();
    };
    __block bool watching = false;
    dispatch_sync(gQueue, ^{
      if (AudioObjectAddPropertyListenerBlock(kAudioObjectSystemObject, &kDefaultOutput, gQueue, gOutput) != noErr) {
        gOutput = nil;
        return;
      }
      WatchDevice();
      watching = gDevice != kAudioObjectUnknown;
    });
    if (!watching) {
      StopWatching();
      return PlayBool(env, false);
    }
    NSNotificationCenter *centre = NSWorkspace.sharedWorkspace.notificationCenter;
    void (^tell)(NSNotification *) = ^(NSNotification *note) {
      Tell();
    };
    gLaunched = [centre addObserverForName:NSWorkspaceDidLaunchApplicationNotification object:nil queue:nil usingBlock:tell];
    gEnded = [centre addObserverForName:NSWorkspaceDidTerminateApplicationNotification object:nil queue:nil usingBlock:tell];
    return PlayBool(env, true);
  }
}

}  // namespace

void RegisterPlayKey(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "watchPlayback", NAPI_AUTO_LENGTH, WatchPlayback, nullptr, &fn);
  napi_set_named_property(env, exports, "watchPlayback", fn);
}
