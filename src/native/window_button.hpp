// SPDX-License-Identifier: GPL-3.0-or-later
// Whether a click lands on a window's green button where it would take the
// window into full screen, from what Accessibility says of the element
// under the pointer and of its window. window_button.mm reads those facts
// at the click, on the event tap's thread; the choice is made here, in
// plain C++, so tests/native/input_engine_binding.cc can try it without
// macOS.
#pragma once

#include <string>

namespace window_button {

// What Accessibility says of the element under the pointer and its window.
// An attribute macOS didn't give reads as empty, or false.
struct Facts {
  // The element's role and subrole: "AXButton" and "AXFullScreenButton"
  // for the green button of a window that can go full screen.
  std::string role;
  std::string subrole;
  // Whether it says which window it is in, and what that window says.
  bool inWindow = false;
  std::string windowSubrole;
  bool fullScreen = false;
  // Whether the window's size and place can be set, which filling it needs.
  bool sizable = false;
  bool movable = false;
};

// Whether the click is caught, and the window filled in place of going full
// screen. Only the green button of an ordinary window that can be moved and
// sized: a window already in full screen gets the click, which takes it out
// again, and so does one that only zooms (its button has another subrole),
// a dialog, a panel, or one that couldn't be filled, whose click would
// otherwise do nothing at all.
inline bool CatchesFullScreen(const Facts &facts) {
  return facts.role == "AXButton" && facts.subrole == "AXFullScreenButton" && facts.inWindow &&
         facts.windowSubrole == "AXStandardWindow" && !facts.fullScreen && facts.sizable && facts.movable;
}

}  // namespace window_button
