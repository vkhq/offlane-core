// SPDX-License-Identifier: GPL-3.0-or-later
// What the menu bar icon's menu lists, as the launcher's service says it;
// the screen draws it (../screen/trayMenu.ts). Types only.
import type { JobStatus } from '../../../shared/types';

/** How many of the files Offlane made lately are listed. */
export const TRAY_OUTPUTS = 5;

export interface TrayState {
  /** The launcher's hotkey; null if macOS didn't give it, so it isn't
   *  shown as if it worked. */
  hotkey: string | null;
  /** The files Offlane made lately, the newest first. */
  outputs: readonly string[];
  downloads: readonly { status: JobStatus }[];
  /** The launcher's runs under way, as their cards say them. */
  runs?: readonly { title: string; detail: string }[];
  /** Those running. */
  timers: readonly { id: string; name: string; ends: string }[];
  /** Whether clipboard history is recording, paused, or neither. */
  clipboard: 'off' | 'on' | 'paused';
}
