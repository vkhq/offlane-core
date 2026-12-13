// SPDX-License-Identifier: GPL-3.0-or-later
// Putting an app's windows back where they were kept, as Restore Shelved
// Session and projects both do: each kept window goes to an open window of
// the app found by its title, or in order (matchLayout), and a place on no
// display connected now goes onto the nearest one. Only moves windows; it
// never opens, closes or quits anything. No Electron import, so unit tests
// load it.
import {
  clampTo,
  displayOf,
  type Rect,
  readDisplays,
  sameFrame,
} from '../../shared/windows/layout';
import { matchLayout, type OpenWindow } from '../../shared/windows/saved';
import type { LauncherNative } from '../native/launcher';

/** Moves the open windows of `bundleId` to where `kept` says; how many
 *  were moved. */
export function placeWindows(
  native: Pick<LauncherNative, 'screens' | 'setAppWindowFrame'>,
  bundleId: string,
  kept: readonly { title: string; frame: Rect }[],
  open: readonly OpenWindow[],
): number {
  let displays;
  try {
    displays = readDisplays(native.screens?.());
  } catch (error) {
    console.warn('[launcher] The displays couldn’t be read:', error);
    return 0;
  }
  if (displays.length === 0) return 0;
  const mine = open.filter((window) => window.bundleId === bundleId);
  const saved = kept.map(({ title }) => ({ bundleId, title }));
  let moved = 0;
  for (const pair of matchLayout(saved, mine)) {
    const { frame: was } = kept[pair.saved];
    const window = mine[pair.open];
    const display = displayOf(was, displays);
    if (!display) continue;
    const frame = clampTo(was, display.visible);
    if (sameFrame(frame, window.frame)) continue;
    try {
      native.setAppWindowFrame?.(window.pid, window.index, window.title, frame);
      moved += 1;
    } catch (error) {
      console.warn('[launcher] A window couldn’t be moved:', error);
    }
  }
  return moved;
}
