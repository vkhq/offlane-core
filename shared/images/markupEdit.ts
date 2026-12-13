// SPDX-License-Identifier: GPL-3.0-or-later
// What Mark Up Image's page does with marks before they are saved: adding,
// changing, moving and removing them, cropping, and undoing and redoing
// each of those. Every mark can be moved and undone until the picture is
// saved; nothing here is ever written into a file. Pure, so the page and
// the tests load it: no Electron, Node or React imports.

import {
  type Box,
  LAST_STEP,
  type Mark,
  type MarkUp,
  MOST_MARKS,
  type Point,
} from './markup';

/** A mark on the page, with the id the page knows it by. */
export type Placed = { id: number; mark: Mark };

/** What undo goes back to: the marks and the crop as they were. */
type Snapshot = { marks: readonly Placed[]; crop: Box | null };

/** The page's marks, with what undo and redo go back and forth through. */
export type Editing = {
  width: number;
  height: number;
  marks: readonly Placed[];
  crop: Box | null;
  /** The id the next mark gets. */
  next: number;
  past: readonly Snapshot[];
  future: readonly Snapshot[];
};

/** The most steps back undo keeps. */
export const MOST_UNDO = 500;

/** A picture `width` by `height` with nothing on it yet. */
export const startEditing = (width: number, height: number): Editing => ({
  width,
  height,
  marks: [],
  crop: null,
  next: 1,
  past: [],
  future: [],
});

/** The state after a change: what it was is kept for undo, and redo is
 *  forgotten, as it would redo something that no longer follows. */
function changed(
  state: Editing,
  marks: readonly Placed[],
  crop: Box | null,
  next = state.next,
): Editing {
  const past = [...state.past, { marks: state.marks, crop: state.crop }];
  return {
    ...state,
    marks,
    crop,
    next,
    past: past.slice(-MOST_UNDO),
    future: [],
  };
}

/** Adds a mark on top of the rest. Nothing changes once there are as many
 *  as one save takes. */
export function addMark(
  state: Editing,
  mark: Mark,
): { state: Editing; id: number | null } {
  if (state.marks.length >= MOST_MARKS) return { state, id: null };
  const id = state.next;
  return {
    state: changed(state, [...state.marks, { id, mark }], state.crop, id + 1),
    id,
  };
}

/** Puts `mark` in the place of the mark `id` (its colour, size or words
 *  changed), where it was in the order. */
export function changeMark(state: Editing, id: number, mark: Mark): Editing {
  if (!state.marks.some((one) => one.id === id)) return state;
  return changed(
    state,
    state.marks.map((one) => (one.id === id ? { id, mark } : one)),
    state.crop,
  );
}

/** Removes the mark `id`. */
export function removeMark(state: Editing, id: number): Editing {
  if (!state.marks.some((one) => one.id === id)) return state;
  return changed(
    state,
    state.marks.filter((one) => one.id !== id),
    state.crop,
  );
}

/** Brings the mark `id` to the top, over the rest. */
export function raiseMark(state: Editing, id: number): Editing {
  const one = state.marks.find((placed) => placed.id === id);
  if (!one || state.marks.at(-1)?.id === id) return state;
  return changed(
    state,
    [...state.marks.filter((placed) => placed.id !== id), one],
    state.crop,
  );
}

const by = ([x, y]: Point, dx: number, dy: number): Point => [x + dx, y + dy];
const boxBy = ([x, y, w, h]: Box, dx: number, dy: number): Box => [
  x + dx,
  y + dy,
  w,
  h,
];

/** `mark` moved `dx` across and `dy` down, as it is. */
export function moved(mark: Mark, dx: number, dy: number): Mark {
  switch (mark.kind) {
    case 'arrow':
    case 'line':
      return { ...mark, from: by(mark.from, dx, dy), to: by(mark.to, dx, dy) };
    case 'box':
    case 'oval':
    case 'blur':
    case 'cover':
      return { ...mark, box: boxBy(mark.box, dx, dy) };
    case 'pen':
    case 'highlighter':
      return { ...mark, points: mark.points.map((p) => by(p, dx, dy)) };
    case 'text':
    case 'step':
      return { ...mark, at: by(mark.at, dx, dy) };
  }
}

/** Moves the mark `id`: one step for undo however far the drag went, so
 *  the page calls it once, when the drag ends. */
export function moveMark(
  state: Editing,
  id: number,
  dx: number,
  dy: number,
): Editing {
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) {
    return state;
  }
  const one = state.marks.find((placed) => placed.id === id);
  if (!one) return state;
  return changeMark(state, id, moved(one.mark, dx, dy));
}

/** Sets the part of the picture kept, or null for all of it. */
export function setCrop(state: Editing, crop: Box | null): Editing {
  const same =
    crop === state.crop ||
    (crop !== null &&
      state.crop !== null &&
      crop.every((value, i) => value === state.crop![i]));
  return same ? state : changed(state, state.marks, crop);
}

/** Removes every mark and the crop, as one step undo brings back. */
export function clearAll(state: Editing): Editing {
  if (state.marks.length === 0 && state.crop === null) return state;
  return changed(state, [], null);
}

export const canUndo = (state: Editing) => state.past.length > 0;
export const canRedo = (state: Editing) => state.future.length > 0;

/** Goes back one change. */
export function undo(state: Editing): Editing {
  const last = state.past.at(-1);
  if (!last) return state;
  return {
    ...state,
    marks: last.marks,
    crop: last.crop,
    past: state.past.slice(0, -1),
    future: [{ marks: state.marks, crop: state.crop }, ...state.future],
  };
}

/** Goes forward again one change undone. */
export function redo(state: Editing): Editing {
  const [first, ...rest] = state.future;
  if (!first) return state;
  return {
    ...state,
    marks: first.marks,
    crop: first.crop,
    past: [...state.past, { marks: state.marks, crop: state.crop }],
    future: rest,
  };
}

/** The number the next step shows: one after the highest there, so
 *  removing a step in the middle leaves the rest as they were. */
export function nextStep(state: Editing): number {
  const highest = Math.max(
    0,
    ...state.marks.map(({ mark }) => (mark.kind === 'step' ? mark.number : 0)),
  );
  return Math.min(LAST_STEP, highest + 1);
}

/** What a save sends of the page's marks. */
export const markUpOf = (state: Editing): MarkUp => ({
  width: state.width,
  height: state.height,
  marks: state.marks.map(({ mark }) => mark),
  crop: state.crop,
});
