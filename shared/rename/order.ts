// The order Batch Rename numbers files in: as they were added (and then
// dragged), by name, by when a photo was taken, or by date. Shared by the
// rename list and the job so both number the same file the same way. No
// React, Node or Electron here.

import type { RenameFile } from './modes';

export type RenameOrder = 'added' | 'name' | 'taken' | 'created' | 'modified';

const collators = new Map<string, Intl.Collator>();

function collator(locale?: string): Intl.Collator {
  // Kept by locale, as making one costs more than a thousand comparisons.
  const key = locale ?? '';
  let found = collators.get(key);
  if (!found) {
    // Numbers compare as numbers, so "IMG_9" comes before "IMG_10", as Finder
    // sorts them.
    found = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
    collators.set(key, found);
  }
  return found;
}

/** A date to sort by; a file without one goes last rather than first, where
 *  it would take the first number. */
const sortDate = (ms: number | null | undefined) =>
  ms != null && Number.isFinite(ms) ? ms : Infinity;

/** Two dates compared; two files without one are equal, where taking one
 *  Infinity from another would give NaN and an order that changes. */
function compareDates(
  a: number | null | undefined,
  b: number | null | undefined,
): number {
  const first = sortDate(a);
  const second = sortDate(b);
  return first === second ? 0 : first < second ? -1 : 1;
}

/**
 * `files` in the chosen order, as a new list. Files that sort the same keep
 * the order they were added in, so the numbers never jump about between one
 * key typed and the next.
 */
export function orderFiles<T extends RenameFile>(
  files: readonly T[],
  order: RenameOrder,
  locale?: string,
): T[] {
  const list = [...files];
  switch (order) {
    case 'name': {
      const compare = collator(locale);
      return list.sort((a, b) => compare.compare(a.name, b.name));
    }
    case 'taken':
      // Photos by when they were taken; the rest after them by their own
      // date, as Name and Date Taken names them.
      return list.sort(
        (a, b) =>
          compareDates(
            a.taken == null ? null : 0,
            b.taken == null ? null : 0,
          ) ||
          compareDates(
            a.taken ?? a.created ?? a.modified,
            b.taken ?? b.created ?? b.modified,
          ),
      );
    case 'created':
      return list.sort((a, b) => compareDates(a.created, b.created));
    case 'modified':
      return list.sort((a, b) => compareDates(a.modified, b.modified));
    default:
      return list;
  }
}

/**
 * `list` with the item at `from` moved to `to`, as a row dragged or moved
 * with ⌥↑ and ⌥↓ in As Added. Places outside the list are brought to its
 * ends, so a key pressed on the first or last row does nothing.
 */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const moved = [...list];
  if (
    !Number.isInteger(from) ||
    from < 0 ||
    from >= list.length ||
    Number.isNaN(to)
  )
    return moved;
  const place = Math.min(list.length - 1, Math.max(0, Math.trunc(to)));
  const [item] = moved.splice(from, 1);
  moved.splice(place, 0, item);
  return moved;
}
