// What the Board shows, and every change made on it. Each change is a
// command that gives a new Board and can be undone, so the Board is exactly
// what a save will make and nothing is hidden from the person.
// No Electron, Node, React or engine imports, so the page and the unit tests
// load it.
import type { PdfId, Turn } from './types';

/** One page on the Board. `doc` is null for a blank page. `size` is the
 *  page as the file shows it, in points; `turn` is what was added on the
 *  Board, so a save adds it to the page's own. */
export interface BoardPage {
  key: string;
  doc: PdfId | null;
  page: number;
  turn: Turn;
  size: [number, number];
}

/** `cuts` are the pages a new part starts at, as Split uses them. A cut is
 *  never before the first page. `selected` is in the order it was chosen. */
export interface Board {
  pages: BoardPage[];
  cuts: string[];
  selected: string[];
  anchor: string | null;
  focus: string | null;
}

/** `before: null` is the end of the Board. */
export type BoardCommand =
  | { do: 'move'; keys: string[]; before: string | null }
  | { do: 'turn'; keys: string[]; by: 90 | -90 | 180 }
  | { do: 'remove' | 'duplicate'; keys: string[] }
  | { do: 'blank'; before: string | null }
  | { do: 'insert'; pages: BoardPage[]; before: string | null }
  | { do: 'cut'; before: string }
  | { do: 'uncut'; before: string };

/** `words` names each step along the line from the oldest Board in `past`
 *  to the last in `future`: the step that made `now` is
 *  `words[past.length - 1]`, and the one redo would take is
 *  `words[past.length]`. */
export interface BoardHistory {
  past: Board[];
  now: Board;
  future: Board[];
  words: string[];
}

/** How many steps can be undone. */
export const UNDO_STEPS = 100;

/** A blank page's size when there is no page beside it to match: A4. */
export const A4: [number, number] = [595, 842];

/** A Board of these pages with nothing chosen. */
export const boardOf = (pages: BoardPage[]): Board => ({
  pages,
  cuts: [],
  selected: [],
  anchor: null,
  focus: null,
});

/** Where each page is, by key. Built once per change, so a change to a
 *  Board of thousands of pages never searches it page by page. */
export function placesOf(pages: readonly BoardPage[]): Map<string, number> {
  const places = new Map<string, number>();
  pages.forEach(({ key }, i) => places.set(key, i));
  return places;
}

/** The page's size as it looks on the Board, with its turn. */
export const shownSize = (page: BoardPage): [number, number] =>
  page.turn % 180 === 0 ? page.size : [page.size[1], page.size[0]];

export const isLandscape = (page: BoardPage): boolean => {
  const [width, height] = shownSize(page);
  return width > height;
};

/** The cuts that still make sense, in the Board's order: each on a page
 *  that is there, none twice, none before the first page. */
function tidyCuts(pages: readonly BoardPage[], cuts: readonly string[]) {
  if (cuts.length === 0) return [];
  const wanted = new Set(cuts);
  const tidy: string[] = [];
  for (let i = 1; i < pages.length; i++) {
    if (wanted.has(pages[i].key)) tidy.push(pages[i].key);
  }
  return tidy;
}

/** Keys that are on the Board, each once, in the Board's order. */
function present(
  board: Board,
  keys: readonly string[],
  places = placesOf(board.pages),
) {
  const wanted = new Set(keys.filter((key) => places.has(key)));
  return board.pages.filter(({ key }) => wanted.has(key));
}

/** A key no page on the Board has, made from `base` so copies of one page
 *  are named after it and a copy of a copy doesn't grow longer. */
function freshKey(base: string, taken: Set<string>): string {
  const root = base.split('*')[0];
  let n = 1;
  while (taken.has(`${root}*${n}`)) n++;
  const key = `${root}*${n}`;
  taken.add(key);
  return key;
}

const turned = (turn: Turn, by: number): Turn =>
  ((((turn + by) % 360) + 360) % 360) as Turn;

/** Where the gap before `before` is, or -1 when that page isn't there. */
function gapIndex(
  board: Board,
  before: string | null,
  places: Map<string, number>,
) {
  if (before === null) return board.pages.length;
  return places.get(before) ?? -1;
}

/** Puts `added` in at `at` and chooses them, with focus on the first. */
function withAdded(board: Board, at: number, added: BoardPage[]): Board {
  const pages = [
    ...board.pages.slice(0, at),
    ...added,
    ...board.pages.slice(at),
  ];
  const first = added[0].key;
  return {
    pages,
    cuts: tidyCuts(pages, board.cuts),
    selected: added.map(({ key }) => key),
    anchor: first,
    focus: first,
  };
}

function move(
  board: Board,
  keys: readonly string[],
  before: string | null,
): Board {
  const places = placesOf(board.pages);
  const carried = present(board, keys, places);
  if (carried.length === 0) return board;
  let stop = gapIndex(board, before, places);
  if (stop < 0) return board;
  // A gap next to a page that moves too is the gap before the next page
  // that stays, so dropping a selection onto itself changes nothing.
  const moving = new Set(carried.map(({ key }) => key));
  while (stop < board.pages.length && moving.has(board.pages[stop].key)) stop++;
  const target = stop < board.pages.length ? board.pages[stop].key : null;
  const rest = board.pages.filter(({ key }) => !moving.has(key));
  const at =
    target === null ? rest.length : rest.findIndex(({ key }) => key === target);
  const pages = [...rest.slice(0, at), ...carried, ...rest.slice(at)];
  if (pages.every((page, i) => page === board.pages[i])) return board;
  // Focus stays on what moved, so the keys that moved it can move it again.
  const focus =
    board.focus !== null && moving.has(board.focus)
      ? board.focus
      : carried[0].key;
  return { ...board, pages, cuts: tidyCuts(pages, board.cuts), focus };
}

function turn(board: Board, keys: readonly string[], by: number): Board {
  if (by !== 90 && by !== -90 && by !== 180) return board;
  const places = placesOf(board.pages);
  const wanted = new Set(keys.filter((key) => places.has(key)));
  if (wanted.size === 0) return board;
  const pages = board.pages.map((page) =>
    wanted.has(page.key) ? { ...page, turn: turned(page.turn, by) } : page,
  );
  return { ...board, pages };
}

function remove(board: Board, keys: readonly string[]): Board {
  const places = placesOf(board.pages);
  const going = new Set(keys.filter((key) => places.has(key)));
  if (going.size === 0) return board;
  // A cut on a page that goes moves to the next page that stays, so the
  // parts keep their places.
  const cutAt = new Set(board.cuts);
  const cuts: string[] = [];
  let carryCut = false;
  const pages: BoardPage[] = [];
  for (const page of board.pages) {
    if (going.has(page.key)) {
      carryCut ||= cutAt.has(page.key);
      continue;
    }
    if (carryCut || cutAt.has(page.key)) cuts.push(page.key);
    carryCut = false;
    pages.push(page);
  }
  // Focus goes to the page that took the focused one's place, or the one
  // before it at the end, so the keys go on from where they were.
  let focus = board.focus;
  if (focus !== null && going.has(focus)) {
    const from = places.get(focus);
    const after = board.pages.slice(from).find(({ key }) => !going.has(key));
    const before = board.pages
      .slice(0, from)
      .reverse()
      .find(({ key }) => !going.has(key));
    focus = (after ?? before)?.key ?? null;
  }
  return {
    pages,
    cuts: tidyCuts(pages, cuts),
    selected: board.selected.filter((key) => !going.has(key)),
    anchor:
      board.anchor !== null && going.has(board.anchor) ? null : board.anchor,
    focus,
  };
}

function duplicate(board: Board, keys: readonly string[]): Board {
  const places = placesOf(board.pages);
  const copying = new Set(keys.filter((key) => places.has(key)));
  if (copying.size === 0) return board;
  const taken = new Set(places.keys());
  const pages: BoardPage[] = [];
  const copies: string[] = [];
  for (const page of board.pages) {
    pages.push(page);
    if (!copying.has(page.key)) continue;
    const key = freshKey(page.key, taken);
    pages.push({ ...page, key, size: [page.size[0], page.size[1]] });
    copies.push(key);
  }
  return {
    pages,
    cuts: board.cuts,
    selected: copies,
    anchor: copies[0],
    focus: copies[0],
  };
}

function blank(board: Board, before: string | null): Board {
  const places = placesOf(board.pages);
  const at = gapIndex(board, before, places);
  if (at < 0) return board;
  // A blank page takes the shape of the page before it, as it looks now,
  // so a blank added for printing on both sides matches its neighbours.
  const beside = board.pages[at - 1] ?? board.pages[at];
  const size = beside ? shownSize(beside) : A4;
  const page: BoardPage = {
    key: freshKey('blank', new Set(places.keys())),
    doc: null,
    page: 0,
    turn: 0,
    size: [size[0], size[1]],
  };
  return withAdded(board, at, [page]);
}

/** Whether a page to insert has a turn and a size a Board can show, so
 *  pages from a damaged file can't put a broken shape on the Board. */
const wellMade = (page: BoardPage): boolean =>
  [0, 90, 180, 270].includes(page.turn) &&
  Number.isInteger(page.page) &&
  page.page >= 0 &&
  Array.isArray(page.size) &&
  page.size.length === 2 &&
  page.size.every((side) => Number.isFinite(side) && side > 0);

function insert(
  board: Board,
  added: readonly BoardPage[],
  before: string | null,
): Board {
  if (added.length === 0) return board;
  const places = placesOf(board.pages);
  const at = gapIndex(board, before, places);
  if (at < 0) return board;
  const keys = new Set<string>();
  for (const page of added) {
    const { key } = page;
    if (
      typeof key !== 'string' ||
      key === '' ||
      places.has(key) ||
      keys.has(key) ||
      !wellMade(page)
    ) {
      return board;
    }
    keys.add(key);
  }
  return withAdded(board, at, [...added]);
}

function cut(board: Board, before: string, on: boolean): Board {
  const at = board.pages.findIndex(({ key }) => key === before);
  if (at < 1 || board.cuts.includes(before) === on) return board;
  const cuts = on
    ? [...board.cuts, before]
    : board.cuts.filter((key) => key !== before);
  return { ...board, cuts: tidyCuts(board.pages, cuts) };
}

/** The Board after a command. The same Board, unchanged, when the command
 *  changes nothing, so it never becomes a step to undo. */
export function apply(board: Board, command: BoardCommand): Board {
  switch (command.do) {
    case 'move':
      return move(board, command.keys, command.before);
    case 'turn':
      return turn(board, command.keys, command.by);
    case 'remove':
      return remove(board, command.keys);
    case 'duplicate':
      return duplicate(board, command.keys);
    case 'blank':
      return blank(board, command.before);
    case 'insert':
      return insert(board, command.pages, command.before);
    case 'cut':
      return cut(board, command.before, true);
    case 'uncut':
      return cut(board, command.before, false);
    default:
      return board;
  }
}

const counted = (verb: string, n: number, after = '') =>
  n === 1 ? `${verb} Page${after}` : `${verb} ${n} Pages${after}`;

const TURN_WORDS: Record<number, string> = {
  90: ' Right',
  [-90]: ' Left',
  180: ' Upside Down',
};

/** How a command is named in Undo and Redo: "Move 3 Pages". `board` is the
 *  Board it was applied to. */
export function wordsFor(command: BoardCommand, board: Board): string {
  const count = (keys: readonly string[]) => present(board, keys).length;
  switch (command.do) {
    case 'move':
      return counted('Move', count(command.keys));
    case 'turn':
      return counted('Turn', count(command.keys), TURN_WORDS[command.by]);
    case 'remove':
      return counted('Remove', count(command.keys));
    case 'duplicate':
      return counted('Duplicate', count(command.keys));
    case 'blank':
      return 'Insert Blank Page';
    case 'insert':
      return counted('Insert', command.pages.length);
    case 'cut':
      return 'Add Cut';
    case 'uncut':
      return 'Remove Cut';
    default:
      return '';
  }
}

/** A history that starts at this Board, with nothing to undo. */
export const historyOf = (board: Board): BoardHistory => ({
  past: [],
  now: board,
  future: [],
  words: [],
});

/** Applies a command as a step that can be undone. Nothing to redo is left
 *  after it. A command that changes nothing gives the same history. */
export function run(
  history: BoardHistory,
  command: BoardCommand,
): BoardHistory {
  const now = apply(history.now, command);
  if (now === history.now) return history;
  let past = [...history.past, history.now];
  let words = [
    ...history.words.slice(0, history.past.length),
    wordsFor(command, history.now),
  ];
  if (past.length > UNDO_STEPS) {
    const drop = past.length - UNDO_STEPS;
    past = past.slice(drop);
    words = words.slice(drop);
  }
  return { past, now, future: [], words };
}

export function undo(history: BoardHistory): BoardHistory {
  if (history.past.length === 0) return history;
  return {
    past: history.past.slice(0, -1),
    now: history.past[history.past.length - 1],
    future: [history.now, ...history.future],
    words: history.words,
  };
}

export function redo(history: BoardHistory): BoardHistory {
  if (history.future.length === 0) return history;
  return {
    past: [...history.past, history.now],
    now: history.future[0],
    future: history.future.slice(1),
    words: history.words,
  };
}

/** A change of focus or selection only: it is not a step, so Undo goes back
 *  past it to the last change to the pages. */
export const withBoard = (history: BoardHistory, board: Board): BoardHistory =>
  board === history.now ? history : { ...history, now: board };

/** The Undo button's title: "Undo Move 3 Pages". */
export const undoTitle = (history: BoardHistory): string =>
  history.past.length > 0
    ? `Undo ${history.words[history.past.length - 1]}`
    : 'Undo';

/** The Redo button's title: "Redo Move 3 Pages". */
export const redoTitle = (history: BoardHistory): string =>
  history.future.length > 0
    ? `Redo ${history.words[history.past.length]}`
    : 'Redo';

/** Where a page is drawn, in the Board's own pixels. */
export interface Box {
  key: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The boxes, given in the Board's order, in the rows they are drawn in.
 *  A row ends where the next box goes back to the left or starts below the
 *  middle of the row. */
export function rowsOf(boxes: readonly Box[]): Box[][] {
  const rows: Box[][] = [];
  let row: Box[] = [];
  for (const box of boxes) {
    const last = row[row.length - 1];
    if (last && (box.x <= last.x || box.y >= row[0].y + row[0].h / 2)) {
      rows.push(row);
      row = [];
    }
    row.push(box);
  }
  if (row.length > 0) rows.push(row);
  return rows;
}

/** Where pages dropped here would go: before `before` (null: at the end),
 *  drawn as a line at `x` from `y`, `h` tall. */
export interface Gap {
  before: string | null;
  x: number;
  y: number;
  h: number;
}

/** The gap nearest a point, from the boxes in the Board's order. Any point
 *  finds one: the nearest row, then the nearest gap along it, so a drop
 *  never misses by falling between pages or rows. */
export function gapAt(
  point: { x: number; y: number },
  boxes: readonly Box[],
): Gap | null {
  const rows = rowsOf(boxes);
  if (rows.length === 0) return null;
  const top = (row: Box[]) => Math.min(...row.map((box) => box.y));
  const bottom = (row: Box[]) => Math.max(...row.map((box) => box.y + box.h));
  const away = (row: Box[]) =>
    Math.max(0, top(row) - point.y, point.y - bottom(row));
  let row = rows[0];
  let after = 0;
  let index = 0;
  rows.forEach((each, i) => {
    if (away(each) < away(row)) {
      row = each;
      index = i;
    }
  });
  for (let i = 0; i < index; i++) after += rows[i].length;
  // Gaps sit halfway between pages; at the ends of a row, half a usual
  // gap out from the page.
  const spaces = row.slice(1).map((box, i) => box.x - (row[i].x + row[i].w));
  const space = spaces.length > 0 ? Math.max(0, Math.min(...spaces)) : 0;
  const edges = row.map((box, i) =>
    i === 0 ? box.x - space / 2 : (row[i - 1].x + row[i - 1].w + box.x) / 2,
  );
  const last = row[row.length - 1];
  edges.push(last.x + last.w + space / 2);
  let nearest = 0;
  edges.forEach((x, i) => {
    if (Math.abs(point.x - x) < Math.abs(point.x - edges[nearest])) nearest = i;
  });
  const before =
    nearest < row.length
      ? row[nearest].key
      : (boxes[after + row.length]?.key ?? null);
  return { before, x: edges[nearest], y: top(row), h: bottom(row) - top(row) };
}

const TURN_HEARD: Record<number, string> = {
  90: 'turned right',
  180: 'turned upside down',
  270: 'turned left',
};

/** Where each page, chosen page and cut is on a Board, found once for
 *  each list: every page shown asks, on every frame of a scroll, and
 *  looking through thousands of pages each time would hold it up. A Board's
 *  lists are never changed, only replaced, so what is found stays true. */
const placesKept = new WeakMap<readonly BoardPage[], Map<string, number>>();
const keysKept = new WeakMap<readonly string[], Map<string, number>>();

function placeIn(pages: readonly BoardPage[], key: string): number {
  let places = placesKept.get(pages);
  if (!places) {
    places = placesOf(pages);
    placesKept.set(pages, places);
  }
  return places.get(key) ?? -1;
}

function keyIn(keys: readonly string[], key: string): number {
  let places = keysKept.get(keys);
  if (!places) {
    places = new Map();
    // The first place of each, as `indexOf` gives.
    for (const [at, one] of keys.entries())
      if (!places.has(one)) places.set(one, at);
    keysKept.set(keys, places);
  }
  return places.get(key) ?? -1;
}

/** What a screen reader says for a page: "Page 3 of 12, landscape, turned
 *  right, selected". `label` is the document's own number for it, when it
 *  has one ("iv"). */
export function pageHeard(board: Board, key: string, label?: string): string {
  const at = placeIn(board.pages, key);
  if (at < 0) return '';
  const page = board.pages[at];
  const [width, height] = shownSize(page);
  const position = `${at + 1} of ${board.pages.length}`;
  const words = [
    label && label !== String(at + 1)
      ? `Page ${label}, ${position}`
      : `Page ${position}`,
  ];
  if (page.doc === null) words.push('blank');
  words.push(
    width > height ? 'landscape' : width < height ? 'portrait' : 'square',
  );
  if (TURN_HEARD[page.turn]) words.push(TURN_HEARD[page.turn]);
  const cut = keyIn(board.cuts, key);
  if (cut >= 0) words.push(`starts part ${cut + 2}`);
  if (keyIn(board.selected, key) >= 0) words.push('selected');
  return words.join(', ');
}

const pagesHeard = (n: number) => (n === 1 ? '1 page' : `${n} pages`);

const TURNED_HEARD: Record<number, string> = {
  90: 'right',
  [-90]: 'left',
  180: 'upside down',
};

/** What a screen reader is told after a command, a moment later, from the
 *  Boards before and after it: "Moved 2 pages to after page 7." Empty when
 *  nothing changed. */
export function commandHeard(
  command: BoardCommand,
  before: Board,
  after: Board,
): string {
  if (before === after) return '';
  const count = (keys: readonly string[]) => present(before, keys).length;
  const placeOf = (key: string) =>
    after.pages.findIndex((page) => page.key === key);
  switch (command.do) {
    case 'move': {
      const moved = new Set(command.keys);
      const first = after.pages.findIndex(({ key }) => moved.has(key));
      const where = first === 0 ? 'to the start' : `to after page ${first}`;
      return `Moved ${pagesHeard(count(command.keys))} ${where}.`;
    }
    case 'turn':
      return `Turned ${pagesHeard(count(command.keys))} ${TURNED_HEARD[command.by]}.`;
    case 'remove':
      return `Removed ${pagesHeard(count(command.keys))}.`;
    case 'duplicate':
      return `Duplicated ${pagesHeard(count(command.keys))}.`;
    case 'blank':
      return `Inserted a blank page as page ${placeOf(after.selected[0]) + 1}.`;
    case 'insert': {
      const first = placeOf(command.pages[0].key);
      return first === 0
        ? `Inserted ${pagesHeard(command.pages.length)} at the start.`
        : `Inserted ${pagesHeard(command.pages.length)} after page ${first}.`;
    }
    case 'cut':
      return `Cut before page ${placeOf(command.before) + 1}.`;
    case 'uncut':
      return `Removed the cut before page ${placeOf(command.before) + 1}.`;
    default:
      return '';
  }
}
