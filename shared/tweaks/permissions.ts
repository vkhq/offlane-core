// SPDX-License-Identifier: GPL-3.0-or-later
// What each thing a tweak needs is called, and where System Settings lists
// it, so the pane's Open System Settings goes straight there. The app opens
// the link: the core never shows a window. No imports beyond types.
import type { TweakNeed } from './types';

/** What the pane calls each. */
export const NEED_LABELS: Readonly<Record<TweakNeed, string>> = {
  accessibility: 'Accessibility',
  'input-monitoring': 'Input Monitoring',
  'screen-recording': 'Screen Recording',
  bluetooth: 'Bluetooth',
  camera: 'Camera',
  'full-disk': 'Full Disk Access',
};

/** The part of Privacy & Security that lists each. */
const PANES: Readonly<Record<TweakNeed, string>> = {
  accessibility: 'Privacy_Accessibility',
  'input-monitoring': 'Privacy_ListenEvent',
  'screen-recording': 'Privacy_ScreenCapture',
  bluetooth: 'Privacy_Bluetooth',
  camera: 'Privacy_Camera',
  'full-disk': 'Privacy_AllFiles',
};

/** The link that opens System Settings where `need` is changed. */
export function needSettingsUrl(need: TweakNeed): string {
  return `x-apple.systempreferences:com.apple.preference.security?${PANES[need]}`;
}
