// SPDX-License-Identifier: GPL-3.0-or-later
// Whether a click lands on the Dock icon of the app in front, where Dock
// Click Hides keeps it from the Dock and hides the app instead, from what
// Accessibility says of the element under the pointer and what macOS says
// of the app in front. dock_click.mm reads those facts at the click, on the
// event tap's thread; the choice is made here, in plain C++, so
// tests/native/input_engine_binding.cc can try it without macOS.
#pragma once

#include <string>

namespace dock_click {

// The Dock's own bundle id: only its items are icons in the Dock.
constexpr const char *kDockBundleId = "com.apple.dock";

// What is said of the element under the pointer and of the app in front.
// Anything macOS didn't give reads as empty, or 0.
struct Facts {
  // The element's role and subrole: "AXDockItem" and
  // "AXApplicationDockItem" for an app's icon in the Dock.
  std::string role;
  std::string subrole;
  // The bundle id of the app the element belongs to: the Dock's, for an
  // icon in the Dock.
  std::string owner;
  // The bundle id of the app the icon stands for.
  std::string item;
  // The bundle id of the app in front, and how many of its windows are on
  // screen now.
  std::string front;
  int frontWindows = 0;
};

// Bundle ids are the same whatever their case, as macOS compares them.
inline bool SameId(const std::string &a, const std::string &b) {
  if (a.empty() || a.size() != b.size()) return false;
  for (size_t i = 0; i < a.size(); i++) {
    char x = a[i], y = b[i];
    if (x >= 'A' && x <= 'Z') x = (char)(x - 'A' + 'a');
    if (y >= 'A' && y <= 'Z') y = (char)(y - 'A' + 'a');
    if (x != y) return false;
  }
  return true;
}

// Whether the click is caught, and the app hidden in place of what the Dock
// does. Only the icon of the app in front, and only while it has a window
// on screen to hide: with none open, or every one minimised, the click goes
// to the Dock, which opens one or brings one back as it always does. Every
// other icon, the Trash, folders, minimised windows and everything outside
// the Dock go through untouched.
inline bool HidesFrontApp(const Facts &facts) {
  return facts.role == "AXDockItem" && facts.subrole == "AXApplicationDockItem" &&
         SameId(facts.owner, kDockBundleId) && SameId(facts.item, facts.front) && facts.frontWindows > 0;
}

}  // namespace dock_click
