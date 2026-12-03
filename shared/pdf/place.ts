// Things put on pages in the Viewer: a picture (a signature), a line of
// text, a tick, a cross, or a box. Each is kept in points on its page as
// the page is seen, from its top left corner, so it stays over the same
// words at every zoom; the screen works out where that is in pixels, and
// back again, with the functions here.
//
// Every change is a command that can be undone, as on the Board, and keeps
// each thing within its page.
//
// No Electron, Node, React or engine imports, so the page and the unit
// tests load it.

import { type Box, type TextColour, isTextColour } from './jobs';
import { type DateMark, readDateMark, textHeight } from './typing';
import type { Turn } from './types';
import type { ViewBox } from './view';

export type ThingKind = 'picture' | 'text' | 'tick' | 'cross' | 'box';

interface Common {
  id: string;
  /** The page it is on: its place in the Viewer's pages, from 0. */
  page: number;
  /** Where it is, in points on the page as it is seen. */
  box: Box;
  /** What a person calls it ("Signature", "Initials"), if not its kind's
   *  own word. */
  name?: string;
}

/** `picture` names the picture by an id the tool gives it (a saved
 *  signature's); never a path. `size` is the text's size in points; text
 *  with no `colour` is black, and a `date` is text written from a day. */
export type Thing = Common &
  (
    | { kind: 'picture'; picture: string }
    | {
        kind: 'text';
        text: string;
        size: number;
        colour?: TextColour;
        date?: DateMark;
      }
    | { kind: 'tick' | 'cross' | 'box' }
  );

/** Each kind of thing without some of its keys. */
type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A thing before it is placed: what it is and how large, in points. */
export type Carried = Without<Thing, 'id' | 'page' | 'box'> & {
  width: number;
  height: number;
};

/** A page's width and height as it is seen, in points. */
export type Size = readonly [number, number];

/** The smallest side a thing may have, in points. */
export const MIN_SIDE = 4;
/** How far an arrow moves a thing, and with ⇧. */
export const NUDGE = 1;
export const BIG_NUDGE = 10;
/** How far a copy made with ⌘D is from what it was copied from. */
export const COPY_OFFSET = 10;
/** The most things a screen keeps, as a job takes at most this many. */
export const MAX_THINGS = 2_000;
/** A text's size, in points, as a job takes it. */
export const TEXT_SIZES = { min: 4, max: 144 } as const;

const KIND_WORDS: Record<ThingKind, string> = {
  picture: 'Picture',
  text: 'Text',
  tick: 'Tick',
  cross: 'Cross',
  box: 'Box',
};

/** What a thing is called: its own name, or its kind's. */
export const nameOf = (thing: Pick<Thing, 'kind' | 'name'>): string =>
  thing.name?.trim() || KIND_WORDS[thing.kind];

/** Whether a thing keeps its shape when it is resized: all but a box. */
export const keepsShape = (thing: Pick<Thing, 'kind'>): boolean =>
  thing.kind !== 'box';

const finite = (value: number, or = 0) => (Number.isFinite(value) ? value : or);

/** A page's size made safe to measure with: A4 when it makes no sense. */
export function saneSize(size: Size | undefined): [number, number] {
  if (!size) return [595, 842];
  const [w, h] = size;
  return Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0
    ? [w, h]
    : [595, 842];
}

/**
 * A box kept on a page of `size`: no larger than the page (made smaller
 * about its own top left, keeping its shape if `keepShape`), no smaller
 * than `MIN_SIDE`, then moved the least it can to lie wholly on it.
 */
export function keepWithin(box: Box, size: Size, keepShape: boolean): Box {
  const [pw, ph] = saneSize(size);
  let w = Math.max(MIN_SIDE, finite(box[2], MIN_SIDE));
  let h = Math.max(MIN_SIDE, finite(box[3], MIN_SIDE));
  if (keepShape) {
    const fit = Math.min(1, pw / w, ph / h);
    w *= fit;
    h *= fit;
  } else {
    w = Math.min(w, pw);
    h = Math.min(h, ph);
  }
  // On a page smaller than the smallest side, the page's side.
  w = Math.min(Math.max(w, Math.min(MIN_SIDE, pw)), pw);
  h = Math.min(Math.max(h, Math.min(MIN_SIDE, ph)), ph);
  const x = Math.min(pw - w, Math.max(0, finite(box[0])));
  const y = Math.min(ph - h, Math.max(0, finite(box[1])));
  return [x, y, w, h];
}

// Where things are drawn: points on a page to pixels in what the Viewer
// scrolls, and back. `page` is the page's box from the Viewer's layout and
// `scale` its CSS pixels to a point.

/** A box in pixels, from the top left of what the Viewer scrolls. */
export function toPixels(box: Box, page: ViewBox, scale: number): ViewBox {
  return {
    x: page.x + box[0] * scale,
    y: page.y + box[1] * scale,
    w: box[2] * scale,
    h: box[3] * scale,
  };
}

/** A box in pixels, from the top left of what the Viewer scrolls, in
 *  points on the page whose box is `page`. */
export function toPoints(rect: ViewBox, page: ViewBox, scale: number): Box {
  const s = scale > 0 ? scale : 1;
  return [(rect.x - page.x) / s, (rect.y - page.y) / s, rect.w / s, rect.h / s];
}

/** A point in pixels, from the top left of what the Viewer scrolls, in
 *  points on the page whose box is `page`. */
export function pointOn(
  point: { x: number; y: number },
  page: ViewBox,
  scale: number,
): [number, number] {
  const s = scale > 0 ? scale : 1;
  return [(point.x - page.x) / s, (point.y - page.y) / s];
}

/**
 * The page a point in pixels is over: the one whose box holds it, else the
 * nearest by height (between two pages, the nearer). -1 when there are no
 * pages.
 */
export function pageUnder(
  boxes: readonly ViewBox[],
  point: { x: number; y: number },
): number {
  if (boxes.length === 0) return -1;
  // The first page whose bottom is below the point, found by halves.
  let low = 0;
  let high = boxes.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (boxes[middle].y + boxes[middle].h < point.y) low = middle + 1;
    else high = middle;
  }
  const below = boxes[low];
  const above = boxes[low - 1];
  if (!above || point.y >= below.y) return low;
  const fromAbove = point.y - (above.y + above.h);
  const toBelow = below.y - point.y;
  return fromAbove <= toBelow ? low - 1 : low;
}

// A page the Viewer shows turned has things placed on it as seen turned;
// the file has the page as it was. These take a box from one to the other.

/** A box on a page of `size` (as seen before `turn`) as it is on the page
 *  turned clockwise by `turn`. */
export function turnBox(box: Box, size: Size, turn: Turn): Box {
  const [w, h] = saneSize(size);
  const [x, y, bw, bh] = box;
  switch (turn) {
    case 90:
      return [h - y - bh, x, bh, bw];
    case 180:
      return [w - x - bw, h - y - bh, bw, bh];
    case 270:
      return [y, w - x - bw, bh, bw];
    default:
      return [x, y, bw, bh];
  }
}

/** A box on a page turned by `turn` (whose size before it was turned is
 *  `size`) as it is on the page before the turn: `turnBox` undone. */
export function unturnBox(box: Box, size: Size, turn: Turn): Box {
  const [w, h] = saneSize(size);
  const turned: Size = turn === 90 || turn === 270 ? [h, w] : [w, h];
  return turnBox(box, turned, ((360 - turn) % 360) as Turn);
}

// Changes, each a step that can be undone.

/** `by` is in points, across and down. */
export type ThingCommand =
  | { do: 'add'; things: readonly Thing[] }
  | { do: 'move'; ids: readonly string[]; by: readonly [number, number] }
  | { do: 'set'; id: string; box: Box }
  | { do: 'resize'; id: string; by: readonly [number, number] }
  | { do: 'copy'; ids: readonly string[]; by: readonly [number, number] }
  | { do: 'repeat'; id: string; pages: readonly number[] }
  | { do: 'remove'; ids: readonly string[] }
  | { do: 'text'; id: string; text: string }
  | ({ do: 'write'; id: string } & TextWrite);

/**
 * A change to a text: what is typed, its size, its colour, or the day it
 * is written from (with its text, as the screen writes it). `width` is how
 * wide it measures after the change, in points, which only the screen can
 * tell; its height follows from its lines and size.
 */
export interface TextWrite {
  text?: string;
  size?: number;
  colour?: TextColour;
  date?: DateMark;
  width: number;
}

/** An id no thing in `things` has, counted up from `t1`. */
export function freshId(taken: ReadonlySet<string>): string {
  let n = taken.size + 1;
  while (taken.has(`t${n}`)) n++;
  return `t${n}`;
}

const idsOf = (things: readonly Thing[]) => new Set(things.map(({ id }) => id));

/** The size of each page, as the Viewer shows it. */
export type Sizes = readonly Size[];

const onPage = (thing: Thing, sizes: Sizes) =>
  Number.isInteger(thing.page) && thing.page >= 0 && thing.page < sizes.length;

/** A thing kept on its page. */
const kept = (thing: Thing, sizes: Sizes): Thing => {
  const box = keepWithin(thing.box, sizes[thing.page], keepsShape(thing));
  return sameBox(box, thing.box) ? thing : { ...thing, box };
};

const sameBox = (a: Box, b: Box) =>
  a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];

/** Two texts the same in all a change can change. */
const sameText = (
  a: Extract<Thing, { kind: 'text' }>,
  b: Extract<Thing, { kind: 'text' }>,
) =>
  a.text === b.text &&
  a.size === b.size &&
  (a.colour ?? 'black') === (b.colour ?? 'black') &&
  a.date?.day === b.date?.day &&
  a.date?.style === b.date?.style &&
  sameBox(a.box, b.box);

/**
 * Where a thing goes on another page of a different size: as far from the
 * same sides as it was, the nearer of left and right and of top and
 * bottom, so initials in a bottom right corner are in that corner on
 * every page.
 */
export function sameSpot(box: Box, from: Size, to: Size): Box {
  const [fw, fh] = saneSize(from);
  const [tw, th] = saneSize(to);
  const [x, y, w, h] = box;
  const across = x + w / 2 <= fw / 2 ? x : tw - (fw - x);
  const down = y + h / 2 <= fh / 2 ? y : th - (fh - y);
  return [across, down, w, h];
}

/** A text's size when its box is made `ratio` times as tall. */
const textSize = (size: number, ratio: number) =>
  Math.min(TEXT_SIZES.max, Math.max(TEXT_SIZES.min, size * ratio));

/**
 * A text after a change: its box as wide as it measures and as tall as its
 * lines, from the same top left, kept on its page; if the page made it
 * smaller, its size shrinks with it.
 */
export function written(
  thing: Extract<Thing, { kind: 'text' }>,
  change: TextWrite,
  size: Size,
): Extract<Thing, { kind: 'text' }> {
  const text = (change.text ?? thing.text).slice(0, 2_000);
  const want = textSize(change.size ?? thing.size, 1);
  const width = Math.max(MIN_SIDE, finite(change.width, MIN_SIDE));
  const box: Box = [thing.box[0], thing.box[1], width, textHeight(text, want)];
  const kept = keepWithin(box, size, true);
  const next = {
    ...thing,
    text,
    size: textSize(want, box[3] > 0 ? kept[3] / box[3] : 1),
    box: kept,
  };
  if (change.colour !== undefined) {
    if (change.colour === 'black') delete next.colour;
    else next.colour = change.colour;
  }
  if (change.date !== undefined) next.date = change.date;
  return next;
}

/** A thing with a new box: a text's size follows its height. */
function withBox(thing: Thing, box: Box): Thing {
  if (thing.kind !== 'text') return { ...thing, box };
  const ratio = thing.box[3] > 0 ? box[3] / thing.box[3] : 1;
  return { ...thing, box, size: textSize(thing.size, ratio) };
}

/**
 * A box made larger or smaller by `by` points across and down about its
 * top left. One that keeps its shape grows by the larger of the two, in
 * its own proportion.
 */
export function resized(
  box: Box,
  by: readonly [number, number],
  keepShape: boolean,
): Box {
  const [x, y, w, h] = box;
  if (!keepShape) return [x, y, w + by[0], h + by[1]];
  const grow = Math.abs(by[0]) >= Math.abs(by[1]) ? by[0] : by[1];
  // The longer side changes by `grow`; the other follows.
  const ratio = (Math.max(w, h) + grow) / Math.max(w, h);
  const fit = Math.max(ratio, MIN_SIDE / Math.min(w, h));
  return [x, y, w * fit, h * fit];
}

/**
 * Things after a command, each kept on its page. Gives the same list when
 * nothing changes, so a step that does nothing isn't one. `sizes` are the
 * pages' sizes as the Viewer shows them; a thing on no page is left out.
 */
export function apply(
  things: readonly Thing[],
  command: ThingCommand,
  sizes: Sizes,
): Thing[] {
  const same = things as Thing[];
  switch (command.do) {
    case 'add': {
      const taken = idsOf(things);
      const added: Thing[] = [];
      for (const thing of command.things) {
        if (!onPage(thing, sizes)) continue;
        if (things.length + added.length >= MAX_THINGS) break;
        const id = taken.has(thing.id) || !thing.id ? freshId(taken) : thing.id;
        taken.add(id);
        added.push(kept({ ...thing, id }, sizes));
      }
      return added.length === 0 ? same : [...things, ...added];
    }
    case 'move': {
      const ids = new Set(command.ids);
      const [dx, dy] = command.by;
      let changed = false;
      const moved = things.map((thing) => {
        if (!ids.has(thing.id) || !onPage(thing, sizes)) return thing;
        const [x, y, w, h] = thing.box;
        const box = keepWithin(
          [x + finite(dx), y + finite(dy), w, h],
          sizes[thing.page],
          keepsShape(thing),
        );
        if (sameBox(box, thing.box)) return thing;
        changed = true;
        return { ...thing, box };
      });
      return changed ? moved : same;
    }
    case 'set':
    case 'resize': {
      let changed = false;
      const set = things.map((thing) => {
        if (thing.id !== command.id || !onPage(thing, sizes)) return thing;
        const want =
          command.do === 'set'
            ? command.box
            : resized(thing.box, command.by, keepsShape(thing));
        const box = keepWithin(want, sizes[thing.page], keepsShape(thing));
        if (sameBox(box, thing.box)) return thing;
        changed = true;
        return withBox(thing, box);
      });
      return changed ? set : same;
    }
    case 'copy': {
      const ids = new Set(command.ids);
      const [dx, dy] = command.by;
      const copies = things
        .filter((thing) => ids.has(thing.id))
        .map((thing) => {
          const [x, y, w, h] = thing.box;
          return { ...thing, box: [x + dx, y + dy, w, h] as Box };
        });
      return apply(things, { do: 'add', things: copies }, sizes);
    }
    case 'repeat': {
      const from = things.find(({ id }) => id === command.id);
      if (!from || !onPage(from, sizes)) return same;
      const pages = [...new Set(command.pages)].filter(
        (page) => page !== from.page,
      );
      const copies = pages.map((page) => ({
        ...from,
        page,
        box: sameSpot(from.box, sizes[from.page], sizes[page] ?? [0, 0]),
      }));
      return apply(things, { do: 'add', things: copies }, sizes);
    }
    case 'remove': {
      const ids = new Set(command.ids);
      const left = things.filter(({ id }) => !ids.has(id));
      return left.length === things.length ? same : left;
    }
    case 'write': {
      let changed = false;
      const edited = things.map((thing) => {
        if (
          thing.id !== command.id ||
          thing.kind !== 'text' ||
          !onPage(thing, sizes)
        )
          return thing;
        const next = written(thing, command, sizes[thing.page]);
        if (sameText(next, thing)) return thing;
        changed = true;
        return next;
      });
      return changed ? edited : same;
    }
    case 'text': {
      let changed = false;
      const edited = things.map((thing) => {
        if (
          thing.id !== command.id ||
          thing.kind !== 'text' ||
          thing.text === command.text
        )
          return thing;
        changed = true;
        return { ...thing, text: command.text.slice(0, 2_000) };
      });
      return changed ? edited : same;
    }
    default:
      return same;
  }
}

/** The things a command added: in `after` and not in `before`. */
export function addedBy(before: readonly Thing[], after: readonly Thing[]) {
  const was = idsOf(before);
  return after.filter(({ id }) => !was.has(id));
}

/** One thing's name, or how many there are: "Signature", "3 Items". */
function called(things: readonly Thing[], ids: readonly string[]): string {
  const wanted = new Set(ids);
  const named = things.filter(({ id }) => wanted.has(id));
  if (named.length === 1) return nameOf(named[0]);
  const names = new Set(named.map(nameOf));
  const plural = names.size === 1 ? `${[...names][0]}s` : 'Items';
  return `${named.length} ${plural}`;
}

/** How a command is named in Undo and Redo: "Move Signature". `things`
 *  are what it was applied to; `after` what it made. */
export function wordsFor(
  command: ThingCommand,
  things: readonly Thing[],
  after: readonly Thing[],
): string {
  switch (command.do) {
    case 'add': {
      const added = addedBy(things, after);
      return `Place ${called(
        added,
        added.map(({ id }) => id),
      )}`;
    }
    case 'move':
      return `Move ${called(things, command.ids)}`;
    case 'set':
    case 'resize': {
      const was = things.find(({ id }) => id === command.id);
      const now = after.find(({ id }) => id === command.id);
      const moved =
        was && now && was.box[2] === now.box[2] && was.box[3] === now.box[3];
      return `${moved ? 'Move' : 'Resize'} ${called(things, [command.id])}`;
    }
    case 'copy':
      return `Duplicate ${called(things, command.ids)}`;
    case 'repeat': {
      const count = after.length - things.length;
      return `Repeat ${called(things, [command.id])} on ${count} ${
        count === 1 ? 'Page' : 'Pages'
      }`;
    }
    case 'remove':
      return `Remove ${called(things, command.ids)}`;
    case 'text':
      return 'Change Text';
    case 'write': {
      const was = things.find(({ id }) => id === command.id);
      const date = was?.kind === 'text' && was.date !== undefined;
      if (command.date !== undefined) return 'Change Date';
      if (command.text !== undefined)
        return date ? 'Change Date' : 'Change Text';
      if (command.size !== undefined) return 'Change Text Size';
      if (command.colour !== undefined) return 'Change Text Colour';
      return 'Change Text';
    }
    default:
      return '';
  }
}

/** `words` names each step, as the Board's history does: the step that
 *  made `now` is `words[past.length - 1]`. */
export interface ThingsHistory {
  past: Thing[][];
  now: Thing[];
  future: Thing[][];
  words: string[];
}

/** How many steps can be undone, as on the Board. */
export const UNDO_STEPS = 100;

export const historyOf = (things: Thing[] = []): ThingsHistory => ({
  past: [],
  now: things,
  future: [],
  words: [],
});

/**
 * Applies a command as a step that can be undone; one that changes nothing
 * gives the same history. With `join`, a step named as the last one was
 * becomes part of it, so a run of nudges is undone in one.
 */
export function run(
  history: ThingsHistory,
  command: ThingCommand,
  sizes: Sizes,
  join = false,
): ThingsHistory {
  const now = apply(history.now, command, sizes);
  if (now === history.now) return history;
  const words = wordsFor(command, history.now, now);
  const last = history.past.length - 1;
  if (join && last >= 0 && history.words[last] === words) {
    return {
      past: history.past,
      now,
      future: [],
      words: history.words.slice(0, history.past.length),
    };
  }
  let past = [...history.past, history.now];
  let named = [...history.words.slice(0, history.past.length), words];
  if (past.length > UNDO_STEPS) {
    const drop = past.length - UNDO_STEPS;
    past = past.slice(drop);
    named = named.slice(drop);
  }
  return { past, now, future: [], words: named };
}

export function undo(history: ThingsHistory): ThingsHistory {
  if (history.past.length === 0) return history;
  return {
    past: history.past.slice(0, -1),
    now: history.past[history.past.length - 1],
    future: [history.now, ...history.future],
    words: history.words,
  };
}

export function redo(history: ThingsHistory): ThingsHistory {
  if (history.future.length === 0) return history;
  return {
    past: [...history.past, history.now],
    now: history.future[0],
    future: history.future.slice(1),
    words: history.words,
  };
}

/** The Undo button's title: "Undo Move Signature". */
export const undoTitle = (history: ThingsHistory): string =>
  history.past.length > 0
    ? `Undo ${history.words[history.past.length - 1]}`
    : 'Undo';

/** The Redo button's title. */
export const redoTitle = (history: ThingsHistory): string =>
  history.future.length > 0
    ? `Redo ${history.words[history.past.length]}`
    : 'Redo';

/** Things in the order they are read: by page, then down, then across;
 *  the order Tab goes through them. */
export function inReadingOrder(things: readonly Thing[]): Thing[] {
  return [...things].sort(
    (a, b) =>
      a.page - b.page ||
      Math.round(a.box[1]) - Math.round(b.box[1]) ||
      a.box[0] - b.box[0],
  );
}

/** A box where it is placed when there is no pointer to place it with:
 *  in the middle of the page. */
export function middleOf(carried: Carried, size: Size): Box {
  const [pw, ph] = saneSize(size);
  // Made to fit first, so what is too large for the page is still in its
  // middle.
  const [, , w, h] = keepWithin(
    [0, 0, carried.width, carried.height],
    size,
    keepsShape(carried),
  );
  return [(pw - w) / 2, (ph - h) / 2, w, h];
}

/** A carried thing made into one, at `box` on `page`. Its id is settled
 *  when it is added. Text made larger or smaller to fit, as onto a line,
 *  has its size follow. */
export function placed(carried: Carried, page: number, box: Box): Thing {
  const { width: _w, height, ...rest } = carried;
  if (rest.kind === 'text' && height > 0 && box[3] !== height) {
    return {
      ...rest,
      size: textSize(rest.size, box[3] / height),
      id: '',
      page,
      box,
    };
  }
  return { ...rest, id: '', page, box } as Thing;
}

/** Points as a person reads them: whole, unless small. */
const pt = (value: number) =>
  Math.abs(value) >= 10
    ? String(Math.round(value))
    : String(Math.round(value * 10) / 10);

/**
 * What a screen reader says of a thing: "Signature on Page 3 of 12, 120 by
 * 40 points, 72 from the left and 600 from the top". `page` is how the
 * page is called.
 */
export function thingHeard(thing: Thing, page: string): string {
  const [x, y, w, h] = thing.box;
  const what =
    thing.kind === 'text' && thing.text.trim()
      ? `${nameOf(thing)} “${thing.text.trim().slice(0, 60)}”`
      : nameOf(thing);
  return `${what} on ${page}, ${pt(w)} by ${pt(h)} points, ${pt(x)} from the left and ${pt(y)} from the top`;
}

// Reading things back, as a tab keeps them: anything the screen didn't
// make is left out, so a damaged or old session still opens.

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const shortText = (value: unknown, most: number): value is string =>
  typeof value === 'string' && value.length <= most;

function readBox(raw: unknown): Box | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const sides = raw as unknown[];
  if (!sides.every((side) => typeof side === 'number' && Number.isFinite(side)))
    return null;
  return sides as unknown as Box;
}

function readThing(raw: unknown, sizes: Sizes): Thing | null {
  const thing = record(raw);
  if (!thing || !shortText(thing.id, 64) || !thing.id) return null;
  const { page } = thing;
  if (typeof page !== 'number' || !Number.isInteger(page)) return null;
  if (page < 0 || page >= sizes.length) return null;
  const box = readBox(thing.box);
  if (!box) return null;
  const name =
    thing.name === undefined
      ? undefined
      : shortText(thing.name, 100)
        ? thing.name
        : null;
  if (name === null) return null;
  const common = {
    id: thing.id,
    page,
    box,
    ...(name !== undefined && { name }),
  };
  let made: Thing;
  switch (thing.kind) {
    case 'picture':
      if (!shortText(thing.picture, 200) || !thing.picture) return null;
      made = { ...common, kind: 'picture', picture: thing.picture };
      break;
    case 'text': {
      const { size } = thing;
      if (!shortText(thing.text, 2_000)) return null;
      if (typeof size !== 'number' || !Number.isFinite(size)) return null;
      // A colour or a day that isn't one is left out: the text is kept,
      // black, or as plain text.
      const date = readDateMark(thing.date);
      made = {
        ...common,
        kind: 'text',
        text: thing.text,
        size: Math.min(TEXT_SIZES.max, Math.max(TEXT_SIZES.min, size)),
        ...(isTextColour(thing.colour) &&
          thing.colour !== 'black' && { colour: thing.colour }),
        ...(date && { date }),
      };
      break;
    }
    case 'tick':
    case 'cross':
    case 'box':
      made = { ...common, kind: thing.kind };
      break;
    default:
      return null;
  }
  return kept(made, sizes);
}

/** Things kept with a tab, read back against the pages there are now. */
export function readThings(raw: unknown, sizes: Sizes): Thing[] {
  if (!Array.isArray(raw)) return [];
  const things: Thing[] = [];
  const taken = new Set<string>();
  for (const item of (raw as unknown[]).slice(0, MAX_THINGS)) {
    const thing = readThing(item, sizes);
    if (!thing || taken.has(thing.id)) continue;
    taken.add(thing.id);
    things.push(thing);
  }
  return things;
}

// Keys.

export interface ThingPress {
  key: string;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
}

/** What a key does to a chosen thing. `join` asks for a run of the same
 *  step to be undone as one. */
export type ThingAction =
  | { do: 'command'; command: ThingCommand; join?: boolean }
  | { do: 'undo' }
  | { do: 'redo' }
  | { do: 'repeat' }
  | { do: 'let-go' };

const ARROWS: Record<string, readonly [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/**
 * What a key does to the thing `id` while it has the focus, or null when
 * it isn't the thing's. Arrows move it a point (⇧, ten); ⌥ and arrows make
 * it larger (→ and ↓) or smaller; ⌫ removes it; ⌘D copies it, ⇧⌘D repeats
 * it on other pages; ⌘Z and ⇧⌘Z undo and redo; Esc lets go of it.
 */
export function thingKey(press: ThingPress, id: string): ThingAction | null {
  if (press.ctrlKey) return null;
  const { metaKey: meta, shiftKey: shift, altKey: alt } = press;
  const key = press.key.length === 1 ? press.key.toLowerCase() : press.key;
  const arrow = ARROWS[key];
  if (arrow) {
    if (meta) return null;
    const step = shift ? BIG_NUDGE : NUDGE;
    const by = [arrow[0] * step, arrow[1] * step] as const;
    return {
      do: 'command',
      command: alt ? { do: 'resize', id, by } : { do: 'move', ids: [id], by },
      join: true,
    };
  }
  if (meta && !alt) {
    if (key === 'z') return shift ? { do: 'redo' } : { do: 'undo' };
    if (key === 'd') {
      return shift
        ? { do: 'repeat' }
        : {
            do: 'command',
            command: { do: 'copy', ids: [id], by: [COPY_OFFSET, COPY_OFFSET] },
          };
    }
  }
  if ((key === 'Backspace' || key === 'Delete') && !alt && !shift) {
    return { do: 'command', command: { do: 'remove', ids: [id] } };
  }
  if (key === 'Escape' && !meta && !alt && !shift) return { do: 'let-go' };
  return null;
}

/** What a key does while a thing is carried, waiting to be placed: Esc
 *  puts it down unplaced, ↵ places it in the middle of the page in view. */
export function carryKey(press: ThingPress): 'cancel' | 'place' | null {
  if (press.metaKey || press.ctrlKey || press.altKey || press.shiftKey)
    return null;
  if (press.key === 'Escape') return 'cancel';
  if (press.key === 'Enter') return 'place';
  return null;
}
