// Bookmarks, when PDFs are joined. The engine copies pages without them, so
// each file's bookmarks are read here while it is open, each pointed at its
// page's new place, and written into the joined file once every page is in
// it: one after another, or each file's under one bookmark named after it.
// A bookmark to a page left out goes, and those under it take its place.
//
// No Electron import, so tests load it under plain Node.
import type { Carrier, PdfDocument, PdfObject } from './joinCarry';
import { through } from './joinCarry';
import { carryAction, carryPlace } from './joinLinks';

/** A bookmark: its title, where it goes, whether it shows those under it,
 *  and those under it. `to` is null for one that goes nowhere, as a
 *  heading may. */
export interface Mark<To> {
  title: string;
  to: To | null;
  open: boolean;
  down: Mark<To>[];
  /** Its colour and style (bold, italic), carried as they were. */
  look?: { color?: PdfObject; style?: PdfObject };
}

/** Where a bookmark goes in the joined PDF: a place, or an action such as
 *  a web address. */
export type Goes = { dest: PdfObject } | { action: PdfObject };

/** Said of a bookmark whose page was left out. */
export const GONE = 'gone';

/** How deep bookmarks are read: a real file's go a few levels. */
const MAX_DEPTH = 32;
/** How many bookmarks are read from one file. */
const MAX_MARKS = 50_000;
/** The longest title kept. */
const MAX_TITLE = 1_000;

/**
 * `marks` without those that are `GONE`: each such bookmark's own, kept,
 * take its place, in order.
 */
export function withoutGone<To>(
  marks: readonly Mark<To | typeof GONE>[],
): Mark<To>[] {
  const kept: Mark<To>[] = [];
  for (const mark of marks) {
    const down = withoutGone(mark.down);
    if (mark.to === GONE) {
      kept.push(...down);
      continue;
    }
    kept.push({ ...mark, to: mark.to, down });
  }
  return kept;
}

/**
 * How many bookmarks show under each of `marks`' parent when it is open:
 * each one, and those under any of them that are open. A PDF writes this
 * for each bookmark, negative when it is closed.
 */
export function shown(marks: readonly Mark<unknown>[]): number {
  let count = 0;
  for (const mark of marks) {
    count += 1;
    if (mark.open) count += shown(mark.down);
  }
  return count;
}

/** Where the bookmark `item` goes, carried; `GONE` if that is a page left
 *  out, and null if it went nowhere before. */
function goesTo(carrier: Carrier, item: PdfObject): Goes | typeof GONE | null {
  const dest = item.get('Dest');
  if (!dest.isNull()) {
    const place = carryPlace(carrier, dest);
    return place ? { dest: place } : GONE;
  }
  const action = item.get('A');
  if (!action.isNull()) {
    const carried = carryAction(carrier, action);
    return carried ? { action: carried } : GONE;
  }
  return null;
}

/**
 * The bookmarks of `carrier`'s PDF, each going to its page's new place, or
 * gone if that page was left out. They are a chain of objects, which a
 * crafted file can make loop or go deep, so the walk keeps to what it has
 * seen, to a depth and to a number.
 */
export function readMarks(carrier: Carrier): Mark<Goes>[] {
  const seen = new Set<number>();
  let count = 0;
  const level = (
    first: PdfObject,
    depth: number,
  ): Mark<Goes | typeof GONE>[] => {
    const marks: Mark<Goes | typeof GONE>[] = [];
    let at = first;
    while (at.isIndirect() && depth <= MAX_DEPTH && count < MAX_MARKS) {
      const number = at.asIndirect();
      if (seen.has(number)) break;
      seen.add(number);
      count += 1;
      const item = at.resolve();
      if (!item.isDictionary()) break;
      const title = through(item.get('Title'));
      const counted = through(item.get('Count'));
      const color = item.get('C');
      const style = item.get('F');
      marks.push({
        title: title.isString() ? title.asString().slice(0, MAX_TITLE) : '',
        to: goesTo(carrier, item),
        open: !counted.isNumber() || counted.asNumber() >= 0,
        down: level(item.get('First'), depth + 1),
        look: {
          ...(!color.isNull() && { color: carrier.carry(color) }),
          ...(!style.isNull() && { style: carrier.carry(style) }),
        },
      });
      at = item.get('Next');
    }
    return marks;
  };
  const outlines = through(carrier.src.getTrailer().get('Root', 'Outlines'));
  if (!outlines.isDictionary()) return [];
  return withoutGone(level(outlines.get('First'), 0));
}

/** Writes `marks` as the bookmarks of `out`. */
export function writeMarks(out: PdfDocument, marks: readonly Mark<Goes>[]) {
  if (marks.length === 0) return;
  const root = out.addObject(out.newDictionary());
  root.put('Type', out.newName('Outlines'));
  const level = (parent: PdfObject, items: readonly Mark<Goes>[]) => {
    const made = items.map(() => out.addObject(out.newDictionary()));
    items.forEach((mark, index) => {
      const item = made[index];
      item.put('Title', out.newString(mark.title));
      item.put('Parent', parent);
      if (index > 0) item.put('Prev', made[index - 1]);
      if (index + 1 < made.length) item.put('Next', made[index + 1]);
      if (mark.to && 'dest' in mark.to) item.put('Dest', mark.to.dest);
      if (mark.to && 'action' in mark.to) item.put('A', mark.to.action);
      if (mark.look?.color) item.put('C', mark.look.color);
      if (mark.look?.style) item.put('F', mark.look.style);
      if (mark.down.length > 0) {
        level(item, mark.down);
        const under = shown(mark.down);
        item.put('Count', mark.open ? under : -under);
      }
    });
    parent.put('First', made[0]);
    parent.put('Last', made[made.length - 1]);
  };
  level(root, marks);
  root.put('Count', shown(marks));
  out.getTrailer().get('Root').put('Outlines', root);
}
