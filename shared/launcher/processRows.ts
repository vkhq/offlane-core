// SPDX-License-Identifier: GPL-3.0-or-later
// The rows and cells of the lists that name the Mac's processes (Ports,
// Top, What's Keeping My Mac Awake, Until Something Finishes) or change the
// Mac (Fix Something, Hidden Switches, My Mac Is Slow, Background
// Services). Some of them end a process or change the Mac, so every one is
// handed out for one show of the panel under a new, random id, which
// nothing outside the panel can know: no link, hotkey, script or AI app
// can name one. No Electron, Node or
// React imports, so the core, the launcher page and the unit tests load it.
import type { ActionId } from './types';

/** "process:" and a random UUID, made anew each show. */
const PROCESS_ROW =
  /^process:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A process row's id, from a random UUID. */
export const processItemId = (uuid: string): string => `process:${uuid}`;

/** Whether an id is one a process row could have; whether it was handed
 *  out this show is the lists' to say. */
export const isProcessItemId = (itemId: unknown): itemId is string =>
  typeof itemId === 'string' && PROCESS_ROW.test(itemId);

/** Everything a process row may offer; each offers only what fits it. */
export const PROCESS_ACTIONS: readonly ActionId[] = [
  'open-local',
  'switch-to-app',
  'stay-awake-until',
  'end-process',
  'force-end-process',
  'end-parent',
  'copy-address',
  'copy-pid',
  'open-airplay-setting',
  'open-activity-board',
  // Fix Something: a part of macOS restarted, or the setting of one only
  // an administrator could restart opened.
  'restart-app',
  'open',
  // Hidden Switches: a switch turned on or off, or put back as it was.
  'run',
  'undo',
  // Background Services: a service's file shown in Finder.
  'reveal',
  // Top's Slow Down and Pause; Resume is 'undo' above.
  'adjust',
  'hold',
];
