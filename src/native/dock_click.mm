// SPDX-License-Identifier: GPL-3.0-or-later
// The Dock icon of the app in front, for Dock Click Hides. The event tap
// (input_tap.mm) asks FrontAppDockIconAt, as the left button goes down,
// whether the press is on that icon while the app has a window on screen;
// the choice is dock_click.hpp's. The core then hides the app with the
// launcher's own hideApp. Points are from the main display's top left, with
// y growing downwards, as Accessibility places elements and as the tap
// gives the pointer. It adds no calls of its own to the module; it is built
// into launcher_native.node beside input_tap.mm.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <cmath>
#include <string>

#include "dock_click.hpp"

namespace {

// How long the Dock is waited for as the tap looks under the pointer. The
// tap holds every click and key meanwhile, and macOS turns off a tap that
// is slow, so an app that hangs is given up on quickly: its click then goes
// through as if Offlane weren't there.
const float kTapWaits = 0.15;

std::string Utf8(NSString *text) {
  const char *bytes = text.UTF8String;
  return bytes ? std::string(bytes) : std::string();
}

// One string attribute of an element; empty if it hasn't one.
std::string DockString(AXUIElementRef element, CFStringRef attribute) {
  CFTypeRef value = nullptr;
  std::string out;
  if (AXUIElementCopyAttributeValue(element, attribute, &value) == kAXErrorSuccess && value &&
      CFGetTypeID(value) == CFStringGetTypeID()) {
    out = Utf8((__bridge NSString *)value);
  }
  if (value) CFRelease(value);
  return out;
}

// The bundle id of the app a process belongs to; empty if it has none.
std::string BundleIdOf(pid_t pid) {
  if (pid <= 0) return {};
  return Utf8([NSRunningApplication runningApplicationWithProcessIdentifier:pid].bundleIdentifier);
}

// The bundle id of the app a Dock icon stands for, read from the app's own
// bundle where the icon says it is; empty if it says nowhere.
std::string ItemIdOf(AXUIElementRef element) {
  CFTypeRef url = nullptr;
  std::string out;
  if (AXUIElementCopyAttributeValue(element, kAXURLAttribute, &url) == kAXErrorSuccess && url &&
      CFGetTypeID(url) == CFURLGetTypeID()) {
    CFBundleRef bundle = CFBundleCreate(kCFAllocatorDefault, (CFURLRef)url);
    if (bundle) {
      CFStringRef id = CFBundleGetIdentifier(bundle);
      if (id) out = Utf8((__bridge NSString *)id);
      CFRelease(bundle);
    }
  }
  if (url) CFRelease(url);
  return out;
}

// How many ordinary windows of an app are on screen now, by every process
// with its bundle id. Reading only owners and layers needs no Screen
// Recording.
int WindowsOnScreen(const std::string &bundleId) {
  if (bundleId.empty()) return 0;
  NSArray<NSRunningApplication *> *apps =
      [NSRunningApplication runningApplicationsWithBundleIdentifier:@(bundleId.c_str())];
  if (apps.count == 0) return 0;
  NSMutableSet<NSNumber *> *pids = [NSMutableSet set];
  for (NSRunningApplication *app in apps) [pids addObject:@(app.processIdentifier)];
  CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
                                               kCGNullWindowID);
  if (!list) return 0;
  int count = 0;
  for (NSDictionary *window in (__bridge NSArray *)list) {
    NSNumber *owner = window[(__bridge NSString *)kCGWindowOwnerPID];
    NSNumber *layer = window[(__bridge NSString *)kCGWindowLayer];
    NSNumber *alpha = window[(__bridge NSString *)kCGWindowAlpha];
    if (owner && [pids containsObject:owner] && layer && layer.intValue == 0 && (!alpha || alpha.doubleValue > 0)) {
      count++;
    }
  }
  CFRelease(list);
  return count;
}

// What dock_click.hpp decides by, for the element under a point.
dock_click::Facts FactsOf(AXUIElementRef element, const std::string &front) {
  dock_click::Facts facts;
  facts.role = DockString(element, kAXRoleAttribute);
  facts.subrole = DockString(element, kAXSubroleAttribute);
  // Only an app's icon is worth asking more about: most clicks stop here.
  if (facts.role != "AXDockItem" || facts.subrole != "AXApplicationDockItem") return facts;
  pid_t pid = 0;
  if (AXUIElementGetPid(element, &pid) != kAXErrorSuccess) return facts;
  facts.owner = BundleIdOf(pid);
  if (!dock_click::SameId(facts.owner, dock_click::kDockBundleId)) return facts;
  facts.item = ItemIdOf(element);
  facts.front = front;
  // Windows are counted only for the icon of the app in front.
  if (dock_click::SameId(facts.item, front)) facts.frontWindows = WindowsOnScreen(front);
  return facts;
}

}  // namespace

// For the event tap, on its own thread: whether the left button going down
// here is on the Dock icon of `front`, the app in front, while it has a
// window on screen. Asked only while a rule is kept to that icon.
bool FrontAppDockIconAt(double x, double y, const std::string &front) {
  @autoreleasepool {
    if (front.empty() || !std::isfinite(x) || !std::isfinite(y) || !AXIsProcessTrusted()) return false;
    AXUIElementRef everything = AXUIElementCreateSystemWide();
    if (!everything) return false;
    AXUIElementSetMessagingTimeout(everything, kTapWaits);
    AXUIElementRef element = nullptr;
    AXError found = AXUIElementCopyElementAtPosition(everything, (float)x, (float)y, &element);
    CFRelease(everything);
    if (found != kAXErrorSuccess || !element) return false;
    AXUIElementSetMessagingTimeout(element, kTapWaits);
    bool caught = dock_click::HidesFrontApp(FactsOf(element, front));
    CFRelease(element);
    return caught;
  }
}
