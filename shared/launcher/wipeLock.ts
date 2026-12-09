// SPDX-License-Identifier: GPL-3.0-or-later
// Wipe-Down Lock: every key is kept from the apps and macOS for a while, so
// the keyboard can be wiped clean without typing into anything. A full
// screen overlay says so, with an Unlock button for the mouse, and the
// lock always ends by itself after two minutes, in the tap as well as in
// the core. What the command is, how long it lasts and what the overlay
// says are decided here. No Electron, Node or React.
import { INPUT_LIMITS } from '../input/rules';
import type { OverlayView } from './overlay';

export const WIPE_LOCK_COMMAND = {
  id: 'command:wipe-down-lock',
  title: 'Wipe-Down Lock',
  keywords: [
    'clean',
    'cleaning',
    'wipe',
    'keyboard',
    'lock keys',
    'disable keyboard',
  ],
} as const;

/** How long a lock lasts at most: the longest the tap allows. */
export const WIPE_LOCK_MS = INPUT_LIMITS.lockMs.max;

/** The lock's overlay, of which there is only ever one. */
export const WIPE_LOCK_OVERLAY_ID = 'wipe-down-lock';

/** The time a lock ends, in a short sentence: "in 2 minutes", "in 45
 *  seconds". */
export function lockEndsIn(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return minutes === 1 ? 'in 1 minute' : `in ${minutes} minutes`;
  }
  return seconds === 1 ? 'in 1 second' : `in ${seconds} seconds`;
}

/** The overlay over every display while the keys are locked, until
 *  `until` (ms since 1970), `ms` from now. */
export function wipeLockOverlay(until: number, ms: number): OverlayView {
  return {
    type: 'overlay',
    id: WIPE_LOCK_OVERLAY_ID,
    place: { at: 'centre' },
    content: {
      kind: 'lock',
      title: 'Keyboard Locked',
      detail: `Wipe it clean. It unlocks by itself ${lockEndsIn(ms)}, or click Unlock.`,
      until,
    },
    clickThrough: false,
  };
}
