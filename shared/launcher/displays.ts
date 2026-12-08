// SPDX-License-Identifier: GPL-3.0-or-later
// The arrangement of the Mac's displays, as the person saved it: where each
// one is, by the id macOS keeps for it across restarts and cables. Whether
// the displays there now are those saved, whether they are arranged as
// saved, and whether to put them back, is decided here; only the core's
// native part can do it. No Electron, Node or React imports, so the
// launcher page, the core and the unit tests all load it.

export const SAVE_DISPLAYS_COMMAND = {
  id: 'command:save-display-arrangement',
  title: 'Save Display Arrangement',
  keywords: ['monitors', 'screens', 'layout', 'positions', 'remember', 'keep'],
} as const;

export const FORGET_DISPLAYS_COMMAND = {
  id: 'command:forget-display-arrangement',
  title: 'Forget Display Arrangement',
  keywords: ['monitors', 'screens', 'layout', 'positions', 'stop', 'clear'],
} as const;

/** One display, where it is among the others. */
export interface DisplayPlace {
  /** macOS's own UUID for the display, in capitals. */
  id: string;
  /** Its top left corner, in points, counted from the main display's. */
  x: number;
  y: number;
  /** Its size, in points: one that has changed is another arrangement's. */
  width: number;
  height: number;
}

/** More displays than a Mac drives: a longer list isn't one of displays. */
export const MAX_DISPLAYS = 16;

const UUID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;

/** Further than any display is from another, or is wide. */
const FAR = 1_000_000;

const isPlace = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && Math.abs(value) < FAR;

const isSize = (value: unknown): value is number => isPlace(value) && value > 0;

/**
 * The displays the native part listed, or those kept in the launcher's
 * file, as they can be trusted: each with a UUID, a place and a size, once,
 * in the order of their ids. Null if any of it is unsound, as part of an
 * arrangement is not one to save or to put back.
 */
export function readDisplays(listed: unknown): DisplayPlace[] | null {
  if (!Array.isArray(listed) || listed.length > MAX_DISPLAYS) return null;
  const seen = new Set<string>();
  const displays: DisplayPlace[] = [];
  for (const one of listed as unknown[]) {
    if (!one || typeof one !== 'object') return null;
    const { id, x, y, width, height } = one as Record<string, unknown>;
    if (typeof id !== 'string') return null;
    const upper = id.toUpperCase();
    if (!UUID.test(upper) || seen.has(upper)) return null;
    if (!isPlace(x) || !isPlace(y) || !isSize(width) || !isSize(height)) {
      return null;
    }
    seen.add(upper);
    displays.push({ id: upper, x, y, width, height });
  }
  return displays.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Whether these are the same displays, each at the size it had: only then
 *  do the places saved for them still fit together. */
export function sameDisplays(
  saved: readonly DisplayPlace[],
  now: readonly DisplayPlace[],
): boolean {
  if (saved.length !== now.length) return false;
  const sizes = new Map(now.map((one) => [one.id, one]));
  return saved.every((one) => {
    const other = sizes.get(one.id);
    return other?.width === one.width && other.height === one.height;
  });
}

/** Whether the same displays are also in the same places. */
export function sameArrangement(
  saved: readonly DisplayPlace[],
  now: readonly DisplayPlace[],
): boolean {
  if (!sameDisplays(saved, now)) return false;
  const places = new Map(now.map((one) => [one.id, one]));
  return saved.every((one) => {
    const other = places.get(one.id);
    return other?.x === one.x && other.y === one.y;
  });
}

/** Where to put one display. */
export type DisplayMove = Pick<DisplayPlace, 'id' | 'x' | 'y'>;

/**
 * Where to put the displays, now that they have changed, or null to leave
 * them: nothing is saved, one alone has nothing to be arranged with, other
 * displays are connected than those saved, they are as saved already, or
 * they are still as they were left when they were last put back. That last
 * is what macOS made of Offlane's own change, where it wouldn't have the
 * arrangement saved: putting it back again would go round for ever.
 */
export function movesToRestore(
  saved: readonly DisplayPlace[],
  now: readonly DisplayPlace[],
  leftAt: readonly DisplayPlace[] | null,
): DisplayMove[] | null {
  if (saved.length < 2 || !sameDisplays(saved, now)) return null;
  if (sameArrangement(saved, now)) return null;
  if (leftAt && sameArrangement(leftAt, now)) return null;
  return saved.map(({ id, x, y }) => ({ id, x, y }));
}
