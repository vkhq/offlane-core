#!/usr/bin/env bash
# Builds the launcher's launcher_native.node (from src/native/launcher_native.mm,
# input_source.mm, app_control.mm, window_layout.mm, displays.mm, menus.mm, bluetooth.mm, colour_sampler.mm, idle_apps.mm, window_sets.mm, window_list.mm, system_stats.mm, window_watch.mm, notification_center.mm, input_tap.mm, work_sessions.mm, activity.mm, brightness.mm, play_key.mm, caps_lock.mm, edge_tray.mm, button_mapper.mm, window_cycler.mm, caret.mm, window_button.mm, finder_keys.mm, dock_click.mm and permission_check.mm), for Apple silicon and Intel. It uses only Node-API,
# whose binary interface is stable, so it needs no rebuild for a new Electron.
# Needs Xcode's command line tools, and Node installed with its headers (as
# nvm does).
#
# Usage: scripts/build-launcher-native.sh [output folder]   (default: src/native,
# where src/native/launcher.ts loads it from)
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/src/native}"
mkdir -p "$out"
headers="$(node -p 'require("node:path").resolve(process.execPath, "../../include/node")')"
clang++ -std=c++17 -fobjc-arc -O2 -arch arm64 -arch x86_64 \
  -mmacosx-version-min=12.0 -bundle -undefined dynamic_lookup \
  -framework AppKit -framework ApplicationServices -framework Carbon \
  -framework CoreBluetooth -I "$headers" \
  -framework AppKit -framework ApplicationServices -framework Carbon -framework CoreAudio -I "$headers" \
  -framework CoreBluetooth -weak_framework ScreenCaptureKit -I "$headers" \
  -framework CoreBluetooth -framework IOKit -I "$headers" \
  -framework AVFoundation -framework Security \
  "$root/src/native/launcher_native.mm" "$root/src/native/input_source.mm" \
  "$root/src/native/app_control.mm" \
  "$root/src/native/window_layout.mm" \
  "$root/src/native/window_sets.mm" \
  "$root/src/native/displays.mm" \
  "$root/src/native/menus.mm" \
  "$root/src/native/bluetooth.mm" \
  "$root/src/native/colour_sampler.mm" \
  "$root/src/native/idle_apps.mm" \
  "$root/src/native/window_list.mm" \
  "$root/src/native/system_stats.mm" \
  "$root/src/native/window_watch.mm" \
  "$root/src/native/notification_center.mm" \
  "$root/src/native/input_tap.mm" \
  "$root/src/native/work_sessions.mm" \
  "$root/src/native/activity.mm" \
  "$root/src/native/brightness.mm" \
  "$root/src/native/play_key.mm" \
  "$root/src/native/caps_lock.mm" \
  "$root/src/native/edge_tray.mm" \
  "$root/src/native/button_mapper.mm" \
  "$root/src/native/window_cycler.mm" \
  "$root/src/native/caret.mm" \
  "$root/src/native/window_button.mm" \
  "$root/src/native/finder_keys.mm" \
  "$root/src/native/dock_click.mm" \
  "$root/src/native/permission_check.mm" \
  -o "$out/launcher_native.node"
