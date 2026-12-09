// SPDX-License-Identifier: GPL-3.0-or-later
// The input monitor's one system-wide event tap. Every feature that watches
// keys, the mouse or scrolling goes through it; none makes its own.
//
// The tap runs on a thread of its own, at the head of the session's events,
// and runs no JavaScript per event: each event is matched against the rules
// the core pushed down (input_engine.hpp, which is plain C++), and only
// matches are handed to JavaScript, through a thread-safe function. Its
// whole interface is the five calls registered at the end, so it can move
// into another process and keep them.
//
// It never asks for a permission: it starts only if macOS already allows it
// (Input Monitoring to watch; Accessibility too, to change or drop keys).
// Asking is a separate call, made only when the person turns on a feature
// that needs it. Built into launcher_native.node with launcher_native.mm,
// which registers it.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Carbon/Carbon.h>
#include <node_api.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <string>
#include <thread>

#include "input_engine.hpp"

// Turns Caps Lock on or off, for a combo key pressed alone; in
// caps_lock.mm.
bool ToggleCapsLock();
// Whether a press there is on a window's green button where it would take
// the window into full screen; in window_button.mm.
bool FullScreenButtonAt(double x, double y);
// Whether a press there is on the Dock icon of the app in front, while it
// has a window on screen; in dock_click.mm.
bool FrontAppDockIconAt(double x, double y, const std::string &front);

namespace {

napi_value TapNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
napi_value TapBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
napi_value TapNum(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }
napi_value TapStr(napi_env env, const std::string &s) {
  napi_value v; napi_create_string_utf8(env, s.data(), s.size(), &v); return v;
}

bool TapString(napi_env env, napi_value value, std::string *out) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return false;
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok || length > (1u << 20)) return false;
  out->assign(length + 1, '\0');
  napi_get_value_string_utf8(env, value, &(*out)[0], length + 1, &length);
  out->resize(length);
  return true;
}

// ---- What goes up to JavaScript

struct Report {
  std::string kind;
  std::string id;
  std::string app;
  double at = 0;
  bool on = false;
  int count = 0;
  bool hasPoint = false;
  double x = 0, y = 0;
  bool hasScroll = false;
  double dx = 0, dy = 0;
  bool continuous = false;
  uint64_t device = 0;
  // The delimiter that ended an expansion, if one did.
  std::string ended;
  // A followed word as it now is; without one, a word that has ended.
  bool hasWord = false;
  std::string text, before;
};

napi_threadsafe_function gReport = nullptr;

void CallReport(napi_env env, napi_value fn, void *context, void *data) {
  Report *report = static_cast<Report *>(data);
  if (env && fn) {
    napi_value object; napi_create_object(env, &object);
    napi_set_named_property(env, object, "kind", TapStr(env, report->kind));
    if (report->kind == "secure") {
      napi_set_named_property(env, object, "on", TapBool(env, report->on));
    } else if (report->kind == "restarted") {
      napi_set_named_property(env, object, "count", TapNum(env, report->count));
    } else {
      napi_set_named_property(env, object, "id", TapStr(env, report->id));
      napi_set_named_property(env, object, "app", TapStr(env, report->app));
      napi_set_named_property(env, object, "at", TapNum(env, report->at));
      if (report->hasPoint) {
        napi_set_named_property(env, object, "x", TapNum(env, report->x));
        napi_set_named_property(env, object, "y", TapNum(env, report->y));
      }
      if (report->hasScroll) {
        napi_set_named_property(env, object, "dx", TapNum(env, report->dx));
        napi_set_named_property(env, object, "dy", TapNum(env, report->dy));
        napi_set_named_property(env, object, "continuous", TapBool(env, report->continuous));
        // As a string: a 64-bit id doesn't always fit in a JavaScript number.
        napi_set_named_property(env, object, "device",
                                TapStr(env, report->device ? std::to_string(report->device) : std::string()));
      }
      if (!report->ended.empty()) napi_set_named_property(env, object, "ended", TapStr(env, report->ended));
      if (report->hasWord) {
        napi_set_named_property(env, object, "text", TapStr(env, report->text));
        napi_set_named_property(env, object, "before", TapStr(env, report->before));
      }
    }
    napi_value undefined; napi_get_undefined(env, &undefined);
    napi_call_function(env, undefined, fn, 1, &object, nullptr);
  }
  delete report;
}

// From the tap's thread; never waits for JavaScript.
void Send(Report *report) {
  if (!gReport || napi_call_threadsafe_function(gReport, report, napi_tsfn_nonblocking) != napi_ok) delete report;
}

// ---- The app in front

// Kept as it changes, on the main thread, and read by the tap's thread.
std::mutex gFrontLock;
std::string gFrontApp;
id gActivated = nil;

void SetFront(NSRunningApplication *app) {
  const char *bundleId = app.bundleIdentifier.UTF8String;
  std::lock_guard<std::mutex> hold(gFrontLock);
  gFrontApp = bundleId ? bundleId : "";
}

std::string Front() {
  std::lock_guard<std::mutex> hold(gFrontLock);
  return gFrontApp;
}

// ---- The tap

input::Engine gEngine;
std::thread gThread;
std::atomic<bool> gStopping{false};
// The tap thread's run loop, so that stopping can wake it at once.
std::atomic<CFRunLoopRef> gLoop{nullptr};
CFMachPortRef gTap = nullptr;
bool gActive = false;
bool gSecure = false;
int gRestarts = 0;

constexpr CGEventFlags kAllMasks = kCGEventFlagMaskCommand | kCGEventFlagMaskControl | kCGEventFlagMaskAlternate |
                                   kCGEventFlagMaskShift | kCGEventFlagMaskSecondaryFn;

uint32_t ModsOf(CGEventFlags flags) {
  uint32_t mods = 0;
  if (flags & kCGEventFlagMaskCommand) mods |= input::kCmd;
  if (flags & kCGEventFlagMaskControl) mods |= input::kCtrl;
  if (flags & kCGEventFlagMaskAlternate) mods |= input::kOpt;
  if (flags & kCGEventFlagMaskShift) mods |= input::kShift;
  if (flags & kCGEventFlagMaskSecondaryFn) mods |= input::kFn;
  return mods;
}

CGEventFlags MasksOf(uint32_t mods) {
  CGEventFlags flags = 0;
  if (mods & input::kCmd) flags |= kCGEventFlagMaskCommand;
  if (mods & input::kCtrl) flags |= kCGEventFlagMaskControl;
  if (mods & input::kOpt) flags |= kCGEventFlagMaskAlternate;
  if (mods & input::kShift) flags |= kCGEventFlagMaskShift;
  if (mods & input::kFn) flags |= kCGEventFlagMaskSecondaryFn;
  return flags;
}

// A clock that only goes forward, for timing double taps, and the time of
// day, for what is said to JavaScript.
double UptimeMs() {
  return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count();
}
double WallMs() {
  return std::chrono::duration<double, std::milli>(std::chrono::system_clock::now().time_since_epoch()).count();
}

// What a key types, as code points.
std::u32string CharsOf(CGEventRef event) {
  UniChar units[8]; UniCharCount length = 0;
  CGEventKeyboardGetUnicodeString(event, 8, &length, units);
  std::u32string chars;
  for (UniCharCount i = 0; i < length; i++) {
    char32_t c = units[i];
    if (c >= 0xD800 && c <= 0xDBFF && i + 1 < length && units[i + 1] >= 0xDC00 && units[i + 1] <= 0xDFFF) {
      c = 0x10000 + ((c - 0xD800) << 10) + (units[++i] - 0xDC00);
    }
    chars.push_back(c);
  }
  return chars;
}

void SendMatches(std::vector<input::Match> &matches, const std::string &app) {
  if (matches.empty()) return;
  double at = WallMs();
  for (auto &match : matches) {
    Report *report = new Report;
    report->kind = std::move(match.kind);
    report->id = std::move(match.id);
    report->app = app;
    report->at = at;
    report->hasPoint = match.hasPoint;
    report->x = match.x;
    report->y = match.y;
    report->hasScroll = match.hasScroll;
    report->dx = match.dx;
    report->dy = match.dy;
    report->continuous = match.continuous;
    report->device = match.device;
    report->ended = std::move(match.ended);
    report->hasWord = match.hasWord;
    report->text = std::move(match.text);
    report->before = std::move(match.before);
    Send(report);
  }
}

// Which button a mouse event is about: the left and right ones by their
// type, the rest by the number macOS gives them.
int ButtonOf(CGEventType type, CGEventRef event) {
  if (type == kCGEventLeftMouseDown || type == kCGEventLeftMouseUp || type == kCGEventLeftMouseDragged) return 0;
  if (type == kCGEventRightMouseDown || type == kCGEventRightMouseUp || type == kCGEventRightMouseDragged) return 1;
  return (int)CGEventGetIntegerValueField(event, kCGMouseEventButtonNumber);
}

// The device a scroll came from: the registry id of the input device macOS
// read it from. This field isn't in the public headers, so a macOS update
// could take it away; it then reads as 0, and the device is said to be
// unknown rather than anything failing.
constexpr CGEventField kSenderIdField = (CGEventField)87;

// Turns scrolling round on one axis. Each of the three ways macOS gives the
// distance is set, lines first, so the others aren't worked out again from
// it afterwards.
void FlipAxis(CGEventRef event, CGEventField lines, CGEventField fixed, CGEventField points) {
  CGEventSetIntegerValueField(event, lines, -CGEventGetIntegerValueField(event, lines));
  CGEventSetDoubleValueField(event, fixed, -CGEventGetDoubleValueField(event, fixed));
  CGEventSetIntegerValueField(event, points, -CGEventGetIntegerValueField(event, points));
}

// Sets how far a notch made even moves on one axis, in lines. Each of the
// three ways macOS gives the distance is set, lines first, as when turning
// it round.
void SetAxis(CGEventRef event, CGEventField lines, CGEventField fixed, CGEventField points, int count) {
  CGEventSetIntegerValueField(event, lines, count);
  CGEventSetDoubleValueField(event, fixed, count);
  CGEventSetIntegerValueField(event, points, (int64_t)count * input::kPointsPerLine);
}

// ---- A smooth notch's glide

// A frame of it about as often as a display refreshes, from a timer on the
// tap's own thread, which is the only thread that touches the glide. The
// timer runs only while a glide does.
constexpr CFTimeInterval kGlideFrame = 1.0 / 120;
CFRunLoopTimerRef gGlideTimer = nullptr;

void StopGlide() {
  if (!gGlideTimer) return;
  CFRunLoopTimerInvalidate(gGlideTimer);
  CFRelease(gGlideTimer);
  gGlideTimer = nullptr;
}

// Posts one frame as the scrolling of a trackpad, in points, so apps move
// by exactly that much. It carries this process's id, so the tap lets it
// through as Offlane's own rather than shaping it again.
void PostGlide(int dx, int dy) {
  CGEventRef event = CGEventCreateScrollWheelEvent2(nullptr, kCGScrollEventUnitPixel, 2, dy, dx, 0);
  if (!event) return;
  CGEventSetIntegerValueField(event, kCGScrollWheelEventIsContinuous, 1);
  CGEventPost(kCGSessionEventTap, event);
  CFRelease(event);
}

void GlideFrame(CFRunLoopTimerRef timer, void *info) {
  int dx = 0, dy = 0;
  bool more = gEngine.GlideFrame(UptimeMs(), &dx, &dy);
  if (dx != 0 || dy != 0) PostGlide(dx, dy);
  if (!more) StopGlide();
}

// From the tap's callback, on its thread: the glide's frames begin, if they
// haven't.
void StartGlide() {
  if (gGlideTimer) return;
  gGlideTimer =
      CFRunLoopTimerCreate(kCFAllocatorDefault, CFAbsoluteTimeGetCurrent(), kGlideFrame, 0, 0, GlideFrame, nullptr);
  if (gGlideTimer) CFRunLoopAddTimer(CFRunLoopGetCurrent(), gGlideTimer, kCFRunLoopCommonModes);
}

CGEventRef Clicked(CGEventType type, CGEventRef event) {
  input::MouseEvent mouse;
  switch (type) {
    case kCGEventLeftMouseDown: case kCGEventRightMouseDown: case kCGEventOtherMouseDown:
      mouse.type = input::MouseEvent::kDown; break;
    case kCGEventLeftMouseUp: case kCGEventRightMouseUp: case kCGEventOtherMouseUp:
      mouse.type = input::MouseEvent::kUp; break;
    default:
      mouse.type = input::MouseEvent::kDrag; break;
  }
  mouse.button = ButtonOf(type, event);
  mouse.mods = ModsOf(CGEventGetFlags(event));
  CGPoint point = CGEventGetLocation(event);
  mouse.x = point.x;
  mouse.y = point.y;
  mouse.at = UptimeMs();
  std::string app = Front();
  // Looked for only where a rule kept to it would otherwise match.
  mouse.under = [point, &app](input::ButtonTarget target) {
    switch (target) {
      case input::kFullScreenButton: return FullScreenButtonAt(point.x, point.y);
      case input::kFrontAppDockIcon: return FrontAppDockIconAt(point.x, point.y, app);
      default: return false;
    }
  };
  input::Outcome outcome = gEngine.Button(mouse, app);
  SendMatches(outcome.matches, app);
  if (gActive && outcome.action == input::Outcome::kDrop) return nullptr;
  return event;
}

CGEventRef Scrolled(CGEventRef event) {
  input::ScrollEvent scroll;
  scroll.dx = (double)CGEventGetIntegerValueField(event, kCGScrollWheelEventPointDeltaAxis2);
  scroll.dy = (double)CGEventGetIntegerValueField(event, kCGScrollWheelEventPointDeltaAxis1);
  // A slow notch can come to less than a point; which way it went is then
  // read from the fraction of a line it moved, so it can still be shaped.
  if (scroll.dx == 0) scroll.dx = CGEventGetDoubleValueField(event, kCGScrollWheelEventFixedPtDeltaAxis2);
  if (scroll.dy == 0) scroll.dy = CGEventGetDoubleValueField(event, kCGScrollWheelEventFixedPtDeltaAxis1);
  scroll.continuous = CGEventGetIntegerValueField(event, kCGScrollWheelEventIsContinuous) != 0;
  scroll.device = (uint64_t)CGEventGetIntegerValueField(event, kSenderIdField);
  scroll.mods = ModsOf(CGEventGetFlags(event));
  scroll.at = UptimeMs();
  std::string app = Front();
  input::Outcome outcome = gEngine.Scroll(scroll, app);
  SendMatches(outcome.matches, app);
  if (!gActive) return event;
  if (outcome.glide) StartGlide();
  if (outcome.action == input::Outcome::kDrop) return nullptr;
  if (outcome.action == input::Outcome::kChange && outcome.setLines) {
    SetAxis(event, kCGScrollWheelEventDeltaAxis1, kCGScrollWheelEventFixedPtDeltaAxis1,
            kCGScrollWheelEventPointDeltaAxis1, outcome.linesY);
    SetAxis(event, kCGScrollWheelEventDeltaAxis2, kCGScrollWheelEventFixedPtDeltaAxis2,
            kCGScrollWheelEventPointDeltaAxis2, outcome.linesX);
  } else if (outcome.action == input::Outcome::kChange) {
    if (outcome.flipY) {
      FlipAxis(event, kCGScrollWheelEventDeltaAxis1, kCGScrollWheelEventFixedPtDeltaAxis1,
               kCGScrollWheelEventPointDeltaAxis1);
    }
    if (outcome.flipX) {
      FlipAxis(event, kCGScrollWheelEventDeltaAxis2, kCGScrollWheelEventFixedPtDeltaAxis2,
               kCGScrollWheelEventPointDeltaAxis2);
    }
  }
  return event;
}

// The system-defined events that carry the media keys: their subtype, and
// how data1 holds the key's number, whether it is going down or up, and
// whether it repeats.
constexpr CGEventType kSystemDefined = (CGEventType)14;
constexpr short kAuxControlButtons = 8;
constexpr int kMediaDown = 0xA, kMediaUp = 0xB;

CGEventRef MediaPressed(CGEventRef event) {
  @autoreleasepool {
    NSEvent *defined = [NSEvent eventWithCGEvent:event];
    if (!defined || defined.subtype != kAuxControlButtons) return event;
    NSInteger data = defined.data1;
    int state = (int)((data & 0xFF00) >> 8);
    if (state != kMediaDown && state != kMediaUp) return event;
    input::MediaEvent media;
    media.key = (int)((data & 0xFFFF0000) >> 16);
    media.down = state == kMediaDown;
    media.repeat = (data & 0x1) != 0;
    media.at = UptimeMs();
    std::string app = Front();
    input::Outcome outcome = gEngine.Media(media, app);
    SendMatches(outcome.matches, app);
    if (gActive && outcome.action == input::Outcome::kDrop) return nullptr;
    return event;
  }
}

// ---- What a combo key does alone

// Presses a key and lets it go, just after the event the tap is handling.
// The events carry this process's id, so the tap lets them through as
// Offlane's own.
void PressKey(CGEventTapProxy proxy, int key, uint32_t mods) {
  CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  for (bool down : {true, false}) {
    CGEventRef event = CGEventCreateKeyboardEvent(source, (CGKeyCode)key, down);
    if (!event) continue;
    CGEventSetFlags(event, MasksOf(mods));
    CGEventTapPostEvent(proxy, event);
    CFRelease(event);
  }
  if (source) CFRelease(source);
}

void Pressed(CGEventTapProxy proxy, const input::Outcome &outcome) {
  if (outcome.press == input::Outcome::kPressKey) {
    PressKey(proxy, outcome.pressKey, outcome.pressMods);
  } else if (outcome.press == input::Outcome::kPressCapsLock) {
    // Off the tap's thread: the tap mustn't wait on the HID system.
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0), ^{
      ToggleCapsLock();
    });
  }
}

CGEventRef Tapped(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *refcon) {
  if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
    // macOS turns a tap off if it seems slow; it is turned straight back on,
    // and the core is told how often that has happened.
    if (gTap) CGEventTapEnable(gTap, true);
    Report *report = new Report;
    report->kind = "restarted";
    report->count = ++gRestarts;
    Send(report);
    return event;
  }
  // Keys Offlane posts itself, as when it pastes, aren't the person's.
  if (CGEventGetIntegerValueField(event, kCGEventSourceUnixProcessID) == getpid()) return event;
  switch (type) {
    case kCGEventLeftMouseDown: case kCGEventLeftMouseUp: case kCGEventLeftMouseDragged:
    case kCGEventRightMouseDown: case kCGEventRightMouseUp: case kCGEventRightMouseDragged:
    case kCGEventOtherMouseDown: case kCGEventOtherMouseUp: case kCGEventOtherMouseDragged:
      return Clicked(type, event);
    case kCGEventScrollWheel:
      return Scrolled(event);
    case kSystemDefined:
      return MediaPressed(event);
    default:
      break;
  }
  if (type != kCGEventKeyDown && type != kCGEventKeyUp && type != kCGEventFlagsChanged) return event;

  input::KeyEvent key;
  key.type = type == kCGEventKeyDown ? input::KeyEvent::kDown
             : type == kCGEventKeyUp ? input::KeyEvent::kUp
                                     : input::KeyEvent::kFlags;
  CGEventFlags flags = CGEventGetFlags(event);
  key.key = (int)CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
  key.mods = ModsOf(flags);
  key.repeat = CGEventGetIntegerValueField(event, kCGKeyboardEventAutorepeat) != 0;
  key.at = UptimeMs();
  if (type == kCGEventKeyDown) key.chars = CharsOf(event);
  std::string app = Front();
  input::Outcome outcome = gEngine.Key(key, app);
  SendMatches(outcome.matches, app);
  if (!gActive) return event;
  Pressed(proxy, outcome);
  if (outcome.action == input::Outcome::kDrop) return nullptr;
  if (outcome.action == input::Outcome::kChange) {
    CGEventSetIntegerValueField(event, kCGKeyboardEventKeycode, outcome.key);
    CGEventSetFlags(event, (flags & ~kAllMasks) | MasksOf(outcome.mods));
  }
  return event;
}

// Secure Input isn't an event: it is looked at four times a second. While
// it is on, nothing typed is kept or matched, and the core is told.
void LookAtSecureInput(CFRunLoopTimerRef timer, void *info) {
  bool secure = IsSecureEventInputEnabled();
  if (secure == gSecure) return;
  gSecure = secure;
  gEngine.SetSecure(secure);
  Report *report = new Report;
  report->kind = "secure";
  report->on = secure;
  Send(report);
}

CGEventMask Watched() {
  CGEventMask mask = 0;
  for (CGEventType type : {kCGEventKeyDown, kCGEventKeyUp, kCGEventFlagsChanged, kCGEventLeftMouseDown,
                           kCGEventLeftMouseUp, kCGEventLeftMouseDragged, kCGEventRightMouseDown, kCGEventRightMouseUp,
                           kCGEventRightMouseDragged, kCGEventOtherMouseDown, kCGEventOtherMouseUp,
                           kCGEventOtherMouseDragged, kCGEventScrollWheel}) {
    mask |= CGEventMaskBit(type);
  }
  // The media keys and others the system defines (NX_SYSDEFINED).
  mask |= CGEventMaskBit(kSystemDefined);
  return mask;
}

// Starts the tap's thread; whether the tap could be made.
bool StartThread(bool active) {
  std::mutex lock;
  std::condition_variable ready;
  bool done = false, made = false;
  gStopping = false;
  gThread = std::thread([&lock, &ready, &done, &made, active] {
    CFMachPortRef tap = CGEventTapCreate(kCGSessionEventTap, kCGHeadInsertEventTap,
                                         active ? kCGEventTapOptionDefault : kCGEventTapOptionListenOnly, Watched(),
                                         Tapped, nullptr);
    CFRunLoopSourceRef source = tap ? CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) : nullptr;
    {
      std::lock_guard<std::mutex> hold(lock);
      done = true;
      made = source != nullptr;
      if (made) {
        gTap = tap;
        gLoop = CFRunLoopGetCurrent();
      }
      ready.notify_one();
    }
    if (!source) {
      if (tap) CFRelease(tap);
      return;
    }
    CFRunLoopRef loop = CFRunLoopGetCurrent();
    CFRunLoopAddSource(loop, source, kCFRunLoopCommonModes);
    CFRunLoopTimerRef timer = CFRunLoopTimerCreate(kCFAllocatorDefault, CFAbsoluteTimeGetCurrent(), 0.25, 0, 0,
                                                   LookAtSecureInput, nullptr);
    CFRunLoopAddTimer(loop, timer, kCFRunLoopCommonModes);
    CGEventTapEnable(tap, true);
    // Stopping wakes it; it also looks twice a second, in case that came
    // just before it began to wait.
    while (!gStopping) CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.5, false);
    CGEventTapEnable(tap, false);
    // A glide under way stops with the tap; its frames are on this thread.
    StopGlide();
    CFRunLoopTimerInvalidate(timer);
    CFRelease(timer);
    CFRunLoopRemoveSource(loop, source, kCFRunLoopCommonModes);
    CFRelease(source);
    CFMachPortInvalidate(tap);
    CFRelease(tap);
  });
  std::unique_lock<std::mutex> hold(lock);
  ready.wait(hold, [&done] { return done; });
  hold.unlock();
  if (!made) gThread.join();
  return made;
}

// Stops everything and forgets what was typed: nothing is left behind.
void StopAll() {
  if (gThread.joinable()) {
    gStopping = true;
    if (CFRunLoopRef loop = gLoop.load()) CFRunLoopStop(loop);
    gThread.join();
  }
  gLoop = nullptr;
  gTap = nullptr;
  gEngine.Clear();
  gEngine.SetRules(nullptr);
  gEngine.SetSecure(false);
  gSecure = false;
  gRestarts = 0;
  if (gActivated) [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:gActivated];
  gActivated = nil;
  if (gReport) napi_release_threadsafe_function(gReport, napi_tsfn_abort);
  gReport = nullptr;
}

// ---- The calls

// inputAccess(): { listen, post }: whether macOS lets Offlane watch input
// (Input Monitoring) and change it (Accessibility). Never asks.
napi_value InputAccess(napi_env env, napi_callback_info info) {
  napi_value access; napi_create_object(env, &access);
  napi_set_named_property(env, access, "listen", TapBool(env, CGPreflightListenEventAccess()));
  napi_set_named_property(env, access, "post", TapBool(env, CGPreflightPostEventAccess()));
  return access;
}

// askInputAccess("listen" | "post"): has macOS ask the person, the first
// time; whether it is allowed now.
napi_value AskInputAccess(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string what;
  if (argc < 1 || !TapString(env, argv[0], &what)) return TapBool(env, false);
  if (what == "listen") return TapBool(env, CGRequestListenEventAccess());
  if (what == "post") return TapBool(env, CGRequestPostEventAccess());
  return TapBool(env, false);
}

// startInputTap(rules, report): starts the tap with these rules (JSON), in
// place of any tap before, calling report with each match and each change of
// state. False, and nothing started, if the rules are refused or macOS
// doesn't already allow what they need.
napi_value StartInputTap(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 2; napi_value argv[2];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    StopAll();
    std::string text;
    napi_valuetype type = napi_undefined;
    if (argc < 2 || !TapString(env, argv[0], &text) || napi_typeof(env, argv[1], &type) != napi_ok ||
        type != napi_function) {
      return TapBool(env, false);
    }
    std::shared_ptr<const input::Rules> rules = input::ParseRules(text, nullptr);
    if (!rules) return TapBool(env, false);
    bool active = rules->Active();
    if (!CGPreflightListenEventAccess() || (active && !CGPreflightPostEventAccess())) return TapBool(env, false);

    napi_value name; napi_create_string_utf8(env, "inputReport", NAPI_AUTO_LENGTH, &name);
    if (napi_create_threadsafe_function(env, argv[1], nullptr, name, 0, 1, nullptr, nullptr, nullptr, CallReport,
                                        &gReport) != napi_ok) {
      gReport = nullptr;
      return TapBool(env, false);
    }
    // Watching alone doesn't keep the process running.
    napi_unref_threadsafe_function(env, gReport);

    SetFront(NSWorkspace.sharedWorkspace.frontmostApplication);
    gActivated = [NSWorkspace.sharedWorkspace.notificationCenter
        addObserverForName:NSWorkspaceDidActivateApplicationNotification
                    object:nil
                     queue:nil
                usingBlock:^(NSNotification *note) {
                  SetFront(note.userInfo[NSWorkspaceApplicationKey]);
                }];
    gEngine.SetRules(rules, UptimeMs());
    gActive = active;
    if (!StartThread(active)) {
      StopAll();
      return TapBool(env, false);
    }
    return TapBool(env, true);
  }
}

// setInputRules(rules): swaps in new rules whole. False if they are refused,
// or if they would need the tap started again (to change keys where it only
// watched, or the other way round), which the caller then does.
napi_value SetInputRules(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string text;
  if (argc < 1 || !TapString(env, argv[0], &text) || !gThread.joinable()) return TapBool(env, false);
  std::shared_ptr<const input::Rules> rules = input::ParseRules(text, nullptr);
  if (!rules || rules->Active() != gActive) return TapBool(env, false);
  gEngine.SetRules(rules, UptimeMs());
  return TapBool(env, true);
}

// stopInputTap(): stops the tap and forgets everything it kept.
napi_value StopInputTap(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    StopAll();
    return TapNull(env);
  }
}

}  // namespace

void RegisterInputTap(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"inputAccess", InputAccess}, {"askInputAccess", AskInputAccess}, {"startInputTap", StartInputTap},
      {"setInputRules", SetInputRules}, {"stopInputTap", StopInputTap}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
