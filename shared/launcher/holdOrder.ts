// SPDX-License-Identifier: GPL-3.0-or-later
// The order of a live view held still while the person acts on it. A list
// that re-sorts every second could move another row under the key that
// quits or ends what was selected, so for a while after any key (a search,
// a run, the ⌘K panel) the rows keep the places they were shown in: one
// that has gone is left out and one that is new comes last. The face tells
// the core nothing more for it, as selection is by id. No Electron, Node or
// React imports, so the core and the unit tests load it.

/** How long the order holds after a key, in milliseconds. */
export const HOLD_ORDER_MS = 3000;

/**
 * The rows of a live view, in the order they are shown. Every new reading
 * goes through `order`; every key the person presses in the view goes
 * through `key`. Until HOLD_ORDER_MS after the last key, the rows keep the
 * order they were last shown in; after it, they take the reading's own.
 */
export class OrderHold {
  private shown: readonly string[] = [];
  private keyAt: number | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  /** A key was pressed in the view. */
  key(): void {
    this.keyAt = this.now();
  }

  /** Whether the order is held now. */
  holding(): boolean {
    return this.keyAt !== null && this.now() - this.keyAt < HOLD_ORDER_MS;
  }

  /** The rows to show, in the order to show them in. */
  order<T extends { id: string }>(rows: readonly T[]): T[] {
    const ordered = this.holding() ? keepOrder(rows, this.shown) : [...rows];
    this.shown = ordered.map(({ id }) => id);
    return ordered;
  }

  /** The view has closed: nothing is held for the next. */
  clear(): void {
    this.shown = [];
    this.keyAt = null;
  }
}

/** The rows in the order of `shown`, those not in it last, in their own
 *  order. */
export function keepOrder<T extends { id: string }>(
  rows: readonly T[],
  shown: readonly string[],
): T[] {
  const place = new Map(shown.map((id, at) => [id, at]));
  return rows
    .map((row, at) => ({ row, at, was: place.get(row.id) }))
    .sort(
      (a, b) =>
        (a.was ?? Infinity) - (b.was ?? Infinity) ||
        // Both new, or both at the same place (an id given twice).
        a.at - b.at,
    )
    .map(({ row }) => row);
}
