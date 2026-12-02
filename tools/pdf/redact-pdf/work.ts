// SPDX-License-Identifier: GPL-3.0-or-later
// What Redact PDF decides about the places marked on a PDF's pages: which
// placed boxes are marks, what a box drawn or words selected become, what
// Find and Mark All finds (words typed, email addresses, phone numbers and
// card numbers), what the preview blacks out, how the marks are listed,
// what the main button says and why it can't be pressed, what a run sends,
// and the handler's check of it. Pure, so the page, the handler and the
// tests all load it.
//
// Marks are boxes in points on a page as it is seen, from its top left
// corner, as things placed in the Viewer are. They stay on the screen and
// with the tab until a save redacts them: nothing marked is ever written
// into a PDF that isn't redacted.

import {
  type Box,
  MAX_JOB_PAGES,
  MAX_MARKS,
  type RedactMark,
} from '../../../shared/pdf/jobs';
import {
  type Carried,
  MAX_THINGS,
  MIN_SIDE,
  type Size,
  type Thing,
} from '../../../shared/pdf/place';
import {
  type MarkedWord,
  overlaps,
  termsOf,
  wordsTaken,
} from '../../../shared/pdf/redact';
import {
  type Word,
  around,
  fold,
  joinWords,
  searchFor,
  told,
} from '../../../shared/pdf/text';

/** Added to the file's name when nothing else is typed. */
export const SUFFIX = '-redacted';

/** A file's name without ".pdf", as the saved one is named after it. */
export const stemOf = (name: string) => name.replace(/\.pdf$/i, '');

/** The name the saved file has when the field is left empty. */
export const nameFor = (name: string | undefined) =>
  `${stemOf(name ?? 'PDF')}${SUFFIX}`;

/** The file the marks belong to, as History opens it again: its name, size
 *  and page count, as no id outlives the tab. */
export const markOf = (name: string, bytes: number, pages: number) =>
  `${name}\n${bytes}\n${pages}`;

// Marks.

/** What a mark is called, in Undo and to a screen reader. */
export const MARK_NAME = 'Mark';

/** The most places one save redacts: as many as the Viewer keeps placed
 *  and a job takes. */
export const MOST_MARKS = Math.min(MAX_THINGS, MAX_MARKS);

/** A mark picked up from the panel, to be placed by a click, or with ↵ in
 *  the middle of the page in view by those without a pointer. */
export const MARK_CARRIED: Carried = {
  kind: 'box',
  name: MARK_NAME,
  width: 140,
  height: 24,
};

/** Whether a thing on the pages is a mark: every one this screen places
 *  is a box. */
export const isMark = (thing: Thing): boolean => thing.kind === 'box';

/** A mark as it is added: its id is settled when it is. */
export const newMark = (page: number, box: Box): Thing => ({
  id: '',
  kind: 'box',
  name: MARK_NAME,
  page,
  box,
});

/** A hundredth of a point is finer than anything drawn. */
const fine = (value: number) => Math.round(value * 100) / 100;
const fineBox = ([x, y, w, h]: Box): Box => [
  fine(x),
  fine(y),
  fine(w),
  fine(h),
];

/** The marks among `things`, as a job takes them, in reading order: by
 *  page, then down it, then across. */
export function marksOf(things: readonly Thing[]): RedactMark[] {
  return things
    .filter(isMark)
    .map((thing) => ({ page: thing.page, box: fineBox(thing.box) }))
    .sort(
      (a, b) => a.page - b.page || a.box[1] - b.box[1] || a.box[0] - b.box[0],
    );
}

/** Whether `inner` lies within `outer`, give or take half a point. */
function within(inner: Box, outer: Box): boolean {
  const slack = 0.5;
  return (
    inner[0] >= outer[0] - slack &&
    inner[1] >= outer[1] - slack &&
    inner[0] + inner[2] <= outer[0] + outer[2] + slack &&
    inner[1] + inner[3] <= outer[1] + outer[3] + slack
  );
}

/** Of `found`, those not already within a mark on their page, each once:
 *  marking the same place again would only count it twice. */
export function notMarked(
  found: readonly RedactMark[],
  marks: readonly RedactMark[],
): RedactMark[] {
  const kept: RedactMark[] = [];
  for (const one of found) {
    const covered = [...marks, ...kept].some(
      (mark) => mark.page === one.page && within(one.box, mark.box),
    );
    if (!covered) kept.push(one);
  }
  return kept;
}

/**
 * The box drawn on a page of `size` from where a drag began to where it is
 * now, both in points on that page: kept on the page, and null while it is
 * thinner than a mark may be.
 */
export function drawnBox(
  from: readonly [number, number],
  to: readonly [number, number],
  size: Size,
): Box | null {
  const clamp = (value: number, most: number) =>
    Math.min(most, Math.max(0, Number.isFinite(value) ? value : 0));
  const x0 = clamp(Math.min(from[0], to[0]), size[0]);
  const y0 = clamp(Math.min(from[1], to[1]), size[1]);
  const x1 = clamp(Math.max(from[0], to[0]), size[0]);
  const y1 = clamp(Math.max(from[1], to[1]), size[1]);
  if (x1 - x0 < MIN_SIDE || y1 - y0 < MIN_SIDE) return null;
  return [x0, y0, x1 - x0, y1 - y0];
}

/** Boxes round `words`, one for each line they are on, in reading
 *  order. */
export function lineBoxes(words: readonly Word[]): Box[] {
  const lines = new Map<number, Box[]>();
  for (const word of words) {
    const boxes = lines.get(word.line) ?? [];
    boxes.push(word.box);
    lines.set(word.line, boxes);
  }
  return [...lines.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, boxes]) => around(boxes))
    .filter(([, , w, h]) => w > 0 && h > 0);
}

/** The marks for the words at `picked` on a page, as a selection gives
 *  them: one box for each line, round the words selected on it. */
export function selectionBoxes(
  words: readonly Word[],
  picked: Iterable<number>,
): Box[] {
  const chosen = [...new Set(picked)]
    .filter((i) => Number.isInteger(i) && i >= 0 && i < words.length)
    .sort((a, b) => a - b)
    .map((i) => words[i]);
  return lineBoxes(chosen);
}

// Finding.

export type FindKind = 'words' | 'email' | 'phone' | 'card';

/** What can be found and marked, as the panel offers it. */
export const FIND_KINDS: readonly [FindKind, string][] = [
  ['words', 'Words'],
  ['email', 'Email Addresses'],
  ['phone', 'Phone Numbers'],
  ['card', 'Card Numbers'],
];

/** Whether a value is one of the kinds, as kept with the tab. */
export const isFindKind = (value: unknown): value is FindKind =>
  FIND_KINDS.some(([kind]) => kind === value);

/**
 * A page's words as one text, as copying gives it, with the word each
 * character came from (or -1 for a space put between words). A word broken
 * by a hyphen at a line's end is joined again, without the hyphen. With
 * `folded`, each character is as a search compares it.
 */
function pageLetters(
  words: readonly Word[],
  folded: boolean,
): { text: string; owner: number[] } {
  let text = '';
  const owner: number[] = [];
  words.forEach((word, i) => {
    const own = told(word.hyphen ? word.text.slice(0, -1) : word.text);
    for (const c of own) {
      const one = folded ? fold(c) : c;
      text += one;
      for (let k = 0; k < one.length; k++) owner.push(i);
    }
    if (i + 1 < words.length && !word.hyphen) {
      text += ' ';
      owner.push(-1);
    }
  });
  return { text, owner };
}

/** A letter or number: what a word found must not run on into. */
const WORDLIKE = /[\p{L}\p{N}]/u;

/** An email address: a name, an @ and a domain with a dot in it. It is
 *  only tried where a run of the letters a name may have begins, and each
 *  part is as long as an address's may be, so a page of long words can't
 *  keep it trying for ever. */
const EMAIL =
  /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]{0,64}[\p{L}\p{N}]@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){0,8}\.\p{L}{2,24}/gu;

/** A run of digits a phone number or a card's could be, with spaces,
 *  dots, hyphens and brackets between them, and a + before; no longer than
 *  either is written, so a page of digits is gone through once. Never in
 *  the middle of a longer word or number. */
const NUMBERISH =
  /(?<![\p{L}\p{N}])\+?\(?\d[\d ().-]{0,32}\d\)?(?![\p{L}\p{N}])/gu;

/** A date written with numbers: "02.12.2026", "2026-12-02". */
const DATE = /^\d{1,4}[./-]\d{1,2}[./-]\d{1,4}$/;

/** Whether `digits` pass the check every card number passes. */
export function luhn(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Whether a run of digits as `NUMBERISH` finds it is a card number: 13
 *  to 19 digits, in groups split only by spaces or hyphens, passing the
 *  check card numbers pass. */
export function isCardNumber(found: string): boolean {
  if (!/^\d[\d -]*\d$/.test(found)) return false;
  const digits = found.replace(/\D/g, '');
  return digits.length >= 13 && digits.length <= 19 && luhn(digits);
}

/** Whether a run of digits as `NUMBERISH` finds it looks like a phone
 *  number: 7 to 15 digits, not a date, and not a card number. */
export function isPhoneNumber(found: string): boolean {
  const digits = found.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return false;
  if (DATE.test(found.trim())) return false;
  // Brackets that don't pair up aren't a number's.
  const open = (found.match(/\(/g) ?? []).length;
  const close = (found.match(/\)/g) ?? []).length;
  if (open !== close) return false;
  return !isCardNumber(found);
}

/** The places in `text` of what `kind` finds, as [start, end). */
function spansOf(
  text: string,
  kind: Exclude<FindKind, 'words'>,
): [number, number][] {
  const spans: [number, number][] = [];
  const pattern = kind === 'email' ? EMAIL : NUMBERISH;
  for (const found of text.matchAll(pattern)) {
    let value = found[0];
    let at = found.index;
    // A bracket closing a number's last digits isn't part of it unless one
    // opened it.
    if (value.endsWith(')') && !value.includes('(')) value = value.slice(0, -1);
    if (value.startsWith('(') && !value.includes(')')) {
      value = value.slice(1);
      at += 1;
    }
    const keep =
      kind === 'email'
        ? true
        : kind === 'card'
          ? isCardNumber(value)
          : isPhoneNumber(value);
    if (keep) spans.push([at, at + value.length]);
  }
  return spans;
}

/**
 * Where `kind` finds something on a page whose words are `words`: a mark
 * for each line each find is on, round the whole of every word it touches,
 * as a word is redacted whole. `query` is the words looked for, found as
 * the Viewer's Find finds them, whatever their case or accents and across
 * lines; it is unused for the other kinds. At most `most` marks.
 */
export function findOnPage(
  words: readonly Word[],
  kind: FindKind,
  query: string,
  most = MOST_MARKS,
): Box[] {
  if (words.length === 0 || most <= 0) return [];
  const spans: [number, number][] = [];
  let owner: number[];
  if (kind === 'words') {
    const wanted = searchFor(query);
    if (!wanted) return [];
    const letters = pageLetters(words, true);
    owner = letters.owner;
    const { text } = letters;
    let at = text.indexOf(wanted);
    while (at !== -1) {
      // Only whole words: a word found inside a longer one ("art" in
      // "Smart") would take all of that word with it.
      const end = at + wanted.length;
      if (!WORDLIKE.test(text[at - 1] ?? '') && !WORDLIKE.test(text[end] ?? ''))
        spans.push([at, end]);
      at = text.indexOf(wanted, at + 1);
    }
  } else {
    const letters = pageLetters(words, false);
    owner = letters.owner;
    spans.push(...spansOf(letters.text, kind));
  }
  const boxes: Box[] = [];
  for (const [start, end] of spans) {
    const taken = new Set<number>();
    for (let k = start; k < end; k++) if (owner[k] >= 0) taken.add(owner[k]);
    for (const box of selectionBoxes(words, taken)) {
      if (boxes.length >= most) return boxes;
      boxes.push(box);
    }
  }
  return boxes;
}

/** What Find and Mark All says once it has been through the pages. */
export function foundSaid({
  added,
  already,
  pages,
  pictures,
  capped,
}: {
  /** Places marked by it. */
  added: number;
  /** Places it found that were marked before. */
  already: number;
  /** Pages the places marked are on. */
  pages: number;
  /** Pages that are only pictures, with no words to look through. */
  pictures: number;
  /** It stopped at the most places that can be marked. */
  capped: boolean;
}): string {
  const said: string[] = [];
  const places = (n: number) => `${n} ${n === 1 ? 'place' : 'places'}`;
  if (added === 0 && already === 0) said.push('None found.');
  else if (added === 0) said.push('All of them are marked already.');
  else {
    said.push(
      `Marked ${places(added)} on ${pages} ${pages === 1 ? 'page' : 'pages'}.`,
    );
    if (already > 0) said.push(`${places(already)} were marked already.`);
  }
  if (capped) {
    said.push(
      `At most ${MOST_MARKS.toLocaleString('en-GB')} places can be marked at once.`,
    );
  }
  if (pictures > 0) {
    said.push(
      pictures === 1
        ? '1 page is a picture, so its words can’t be found: mark it with a box.'
        : `${pictures} pages are pictures, so their words can’t be found: mark them with boxes.`,
    );
  }
  return said.join(' ');
}

// What redacting takes, as the preview shows it.

/** A page's words as redacting reads them. The screen is told each word's
 *  box, not each letter's, so a word is taken when its box meets a mark:
 *  as a word is redacted whole, that is what goes. */
const asMarked = (words: readonly Word[]): MarkedWord[] =>
  words.map((word) => ({
    text: word.text,
    box: word.box,
    chars: [{ box: word.box }],
    hyphen: word.hyphen,
  }));

/** What the marks on one page take with them: the box of every word they
 *  touch, whole, and the words. */
export function takenOn(
  words: readonly Word[] | undefined,
  marks: readonly Box[],
): { boxes: Box[]; texts: string[] } {
  if (!words || words.length === 0 || marks.length === 0) {
    return { boxes: [], texts: [] };
  }
  const taken = wordsTaken(asMarked(words), marks);
  return { boxes: taken.words.map((i) => words[i].box), texts: taken.texts };
}

/** The words taken from the pages that are also taken out of the rest of
 *  the file wherever they are found: each once. */
export const alsoGone = (texts: readonly string[]): string[] => termsOf(texts);

/** The most of those words the panel names. */
export const NAMED_MOST = 8;

/** The line saying which words go from the rest of the file too. */
export function alsoGoneSaid(terms: readonly string[]): string {
  if (terms.length === 0) return '';
  const named = terms.slice(0, NAMED_MOST).map((term) => `“${term}”`);
  const more = terms.length - named.length;
  const list =
    more > 0
      ? `${named.join(', ')} and ${more} more`
      : named.length > 1
        ? `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`
        : named[0];
  return `${list} will also be taken out of the PDF’s details, bookmarks, notes, links and form wherever ${terms.length === 1 ? 'it is' : 'they are'} found.`;
}

// The list of marks.

/** The longest a mark's words are shown in the list. */
const SHOWN_MOST = 40;

/** What a mark is listed as: the words it takes, or "Box" over none. */
export function markWords(
  words: readonly Word[] | undefined,
  box: Box,
): string {
  if (!words) return 'Box';
  const under = words.filter((word) => overlaps(word.box, box));
  const text = joinWords(under).replace(/\s+/g, ' ').trim();
  if (!text) return 'Box';
  return text.length > SHOWN_MOST
    ? `${text.slice(0, SHOWN_MOST - 1).trimEnd()}…`
    : text;
}

/** The marks by the page they are on, pages in order, each page's in
 *  reading order. */
export function marksByPage(
  things: readonly Thing[],
): { page: number; marks: Thing[] }[] {
  const pages = new Map<number, Thing[]>();
  for (const thing of things) {
    if (!isMark(thing)) continue;
    const list = pages.get(thing.page) ?? [];
    list.push(thing);
    pages.set(thing.page, list);
  }
  return [...pages.entries()]
    .sort(([a], [b]) => a - b)
    .map(([page, marks]) => ({
      page,
      marks: marks.sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]),
    }));
}

// The main button.

const placesOf = (count: number) =>
  `${count} ${count === 1 ? 'Place' : 'Places'}`;

/** "Redact 1 Place", "Redact 14 Places"; "Redact" with none. */
export function mainLabel(count: number): string {
  return count <= 0 ? 'Redact' : `Redact ${placesOf(count)}`;
}

/** What a save did, for its strip and History: "14 places redacted". */
export const doneWords = (count: number) =>
  `${count} ${count === 1 ? 'place' : 'places'} redacted`;

/** Said once a save was opened again and read through. */
export const checkedWords = (count: number) =>
  count === 1
    ? 'Checked: what was marked can’t be found in the new file.'
    : `Checked: none of the ${count} can be found in the new file.`;

/** Why the main button is off with nothing marked. */
export const NO_MARKS =
  'Mark what to redact first: drag across words, draw a box, or find them.';

/** Why it is off with more marked than one save takes. */
export const TOO_MANY = `At most ${MOST_MARKS.toLocaleString('en-GB')} places can be redacted at once. Remove some, or redact in two goes.`;

/** Why the main button is off, or '' when it can be pressed. */
export function saveReason(count: number): string {
  if (count <= 0) return NO_MARKS;
  if (count > MOST_MARKS) return TOO_MANY;
  return '';
}

/** The line under the main button: what redacting does. */
export const GONE_FOR_GOOD =
  'Everything under each box is taken out for good, not hidden. Marks stay here until then: they’re never saved into a PDF.';

// What a run sends.

/** What a save of `marks` would make, as a short text: two saves of the
 *  same are the same text. */
export const workOf = (marks: readonly RedactMark[]) =>
  JSON.stringify({
    marks: marks.map(({ page, box }) => ({ page, box: fineBox(box) })),
  });

/** Nothing marked, the same each time. */
export const NOTHING = workOf([]);

/** The values a run is given. */
export function runValues(
  marks: readonly RedactMark[],
  name: string,
): { marks: string; name: string } {
  return { marks: workOf(marks), name: name.trim() };
}

/** Said by the handler when what the page sent can't be read. */
export const UNREADABLE =
  'The places marked couldn’t be read. Mark them again, then redact.';

const isPoints = (value: unknown, low: number): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= low &&
  value <= 14_400;

/**
 * What a run was sent, checked whole: one mark or more, at most as many
 * as a job takes, each on a page from 0 and with a box a page could hold.
 * Null for anything else. The page may be hostile: only what a screen
 * makes gets through.
 */
export function readWork(text: unknown): { marks: RedactMark[] } | null {
  if (typeof text !== 'string' || text === '' || text.length > 500_000) {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const { marks } = raw as { marks?: unknown };
  if (!Array.isArray(marks) || marks.length === 0) return null;
  if (marks.length > MAX_MARKS) return null;
  const read: RedactMark[] = [];
  for (const mark of marks as unknown[]) {
    if (typeof mark !== 'object' || mark === null || Array.isArray(mark)) {
      return null;
    }
    const { page, box } = mark as { page?: unknown; box?: unknown };
    if (
      typeof page !== 'number' ||
      !Number.isInteger(page) ||
      page < 0 ||
      page >= MAX_JOB_PAGES
    ) {
      return null;
    }
    if (!Array.isArray(box) || box.length !== 4) return null;
    const [x, y, w, h] = box as unknown[];
    if (!isPoints(x, 0) || !isPoints(y, 0)) return null;
    if (!isPoints(w, 0.1) || !isPoints(h, 0.1)) return null;
    read.push({ page, box: [x, y, w, h] });
  }
  return { marks: read };
}
