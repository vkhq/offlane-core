// SPDX-License-Identifier: GPL-3.0-or-later
// Restore: where each window was before Window Layouts last moved it, so
// that it can be put back, and put back again further. macOS gives no
// number for a window that Accessibility and this core both know, so a
// window is told by its app and by where it was last left: one moved by
// hand since is no longer the one remembered, and isn't moved back from
// somewhere the person chose. Only the rules: the core keeps the stack, in
// memory. No Electron, Node or React imports.
import { type Rect, sameFrame } from './layout';

/** How many places are kept for each window. */
export const RESTORE_DEPTH = 10;

/** How many windows are remembered: those moved longest ago go first. */
export const RESTORE_WINDOWS = 32;

/** One window: its app, where it was left, and where it was before, the
 *  latest last. */
export interface RestoreEntry {
  pid: number;
  at: Rect;
  before: Rect[];
}

/** Every window remembered, the one moved most lately first. */
export type RestoreStack = readonly RestoreEntry[];

const find = (stack: RestoreStack, pid: number, frame: Rect): number =>
  stack.findIndex((entry) => entry.pid === pid && sameFrame(entry.at, frame));

/**
 * The stack once a window of `pid` has been moved from `from` to `to`
 * (where the app really left it). Where it came from is added to what it
 * goes back through; a move that left it where it was adds nothing. Any
 * other window remembered at `to` is forgotten, as the two could no longer
 * be told apart.
 */
export function remember(
  stack: RestoreStack,
  pid: number,
  from: Rect,
  to: Rect,
): RestoreEntry[] {
  if (sameFrame(from, to)) return [...stack];
  const at = find(stack, pid, from);
  const before = [...(at >= 0 ? stack[at].before : []), from].slice(
    -RESTORE_DEPTH,
  );
  const others = stack.filter(
    (entry, place) =>
      place !== at && !(entry.pid === pid && sameFrame(entry.at, to)),
  );
  return [{ pid, at: to, before }, ...others].slice(0, RESTORE_WINDOWS);
}

/** Where Restore puts a window of `pid` that is at `frame` now; null if
 *  it isn't one remembered, or was moved by hand since. */
export function restoreTarget(
  stack: RestoreStack,
  pid: number,
  frame: Rect,
): Rect | null {
  const at = find(stack, pid, frame);
  return at >= 0 ? (stack[at].before.at(-1) ?? null) : null;
}

/**
 * The stack once Restore has moved a window from `from` back to where it
 * was before, the app leaving it at `to`: that place is used up, and the
 * window is remembered at `to`, to go back further from. Once nothing is
 * left to go back to, it is forgotten.
 */
export function restored(
  stack: RestoreStack,
  pid: number,
  from: Rect,
  to: Rect,
): RestoreEntry[] {
  const at = find(stack, pid, from);
  if (at < 0) return [...stack];
  const before = stack[at].before.slice(0, -1);
  const others = stack.filter((_, place) => place !== at);
  return before.length > 0 ? [{ pid, at: to, before }, ...others] : others;
}
