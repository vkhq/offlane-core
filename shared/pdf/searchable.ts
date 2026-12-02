// A searchable copy of a scanned PDF: the text recognized on each scanned
// page is written into it, unseen, over the very place each line was read,
// so it can be selected, copied and searched while the page looks exactly
// as it did.
//
// The text is written in render mode 3, which draws nothing, in a font that
// has no letters to draw at all: each letter is only a number, and the
// file's table of what each number means (its ToUnicode map) is what any
// app reads the text by. So every script recognition can read (Chinese,
// Arabic, Thai) is searchable, not only those whose letters the app ships,
// and the file grows by its text and little more.
//
// Every letter is half an em wide but a mark (an accent or a vowel sign
// that sits on the letter before it), which takes no room; the font
// reaches 0.8 of an em above its line and 0.2 below. Each line is set at
// the size that makes that the height of its box, and stretched across to
// its box's width, so selecting the text highlights the words on the page.
//
// Letters are written in the order they are seen, from left to right, as
// every PDF's are: Arabic and Hebrew, which recognition gives in the order
// they are read, are turned round first, so an app that reads the text
// back in its own reading order gets them as they were recognized.
//
// No Electron, Node, React or engine imports, so the page, main, the worker
// and the unit tests all load it.

/** A line recognized on a page, its box in shares of the page as it is
 *  seen, from its top left corner, as recognition gives it. */
export interface SearchLine {
  text: string;
  box: readonly [x: number, y: number, width: number, height: number];
}

/** The lines to write on one page, counted from 0. */
export interface SearchPage {
  page: number;
  lines: SearchLine[];
}

/** The most lines one page may be given: far more than any page holds. */
export const MAX_SEARCH_LINES = 5_000;
/** The longest a line may be. */
export const MAX_SEARCH_LINE = 2_000;
/** The most text one job may write, in all: some 3,000 pages of print. */
export const MAX_SEARCH_CHARS = 10_000_000;

/** How far the font reaches above its line, and below, as shares of an
 *  em; together one em, so a line's size is its box's height. */
export const SEARCH_ASCENT = 0.8;
export const SEARCH_DESCENT = 0.2;
/** How wide each letter is, as a share of an em, before it is stretched. */
export const SEARCH_ADVANCE = 0.5;

/** Whether `letter` is a mark, which sits on the letter before it and
 *  takes no room of its own. */
export const isMark = (letter: string): boolean => /^\p{M}$/u.test(letter);

/** How wide `letter` is, as a share of an em, before it is stretched. */
export const letterAdvance = (letter: string): number =>
  isMark(letter) ? 0 : SEARCH_ADVANCE;

/** The smallest side a line's box may have to be written, in points:
 *  anything smaller is a speck no one could select. */
export const MIN_SEARCH_SIDE = 0.5;

/** The most letters one file's font can tell apart: the numbers are two
 *  bytes, and 0 is kept for none. */
export const MAX_SEARCH_LETTERS = 0xffff;

/** Whether `value` is a share of a page, from 0 to 1. */
const isShare = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= 1;

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function searchLine(raw: unknown): SearchLine | null {
  const line = record(raw);
  if (!line) return null;
  const { text, box } = line;
  if (
    typeof text !== 'string' ||
    text.length < 1 ||
    text.length > MAX_SEARCH_LINE
  ) {
    return null;
  }
  if (!Array.isArray(box) || box.length !== 4) return null;
  const [x, y, width, height] = box as unknown[];
  if (!isShare(x) || !isShare(y) || !isShare(width) || !isShare(height)) {
    return null;
  }
  // A box with no size, or reaching past the page by more than rounding
  // could, isn't one recognition gave.
  if (width <= 0 || height <= 0) return null;
  if (x + width > 1 + 1e-6 || y + height > 1 + 1e-6) return null;
  return { text, box: [x, y, width, height] };
}

/**
 * The pages of a searchable job, if `raw` is a sensible list of them: at
 * least one, each page once and below `most`, each with at most
 * `MAX_SEARCH_LINES` lines, and no more than `MAX_SEARCH_CHARS` of text in
 * all. Null otherwise.
 */
export function checkSearchPages(
  raw: unknown,
  most: number,
): SearchPage[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > most) return null;
  const seen = new Set<number>();
  const pages: SearchPage[] = [];
  let chars = 0;
  for (const item of raw as unknown[]) {
    const page = record(item);
    if (!page) return null;
    const { page: index, lines } = page;
    if (
      typeof index !== 'number' ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= most ||
      seen.has(index)
    ) {
      return null;
    }
    seen.add(index);
    if (!Array.isArray(lines) || lines.length > MAX_SEARCH_LINES) return null;
    const checked: SearchLine[] = [];
    for (const one of lines as unknown[]) {
      const line = searchLine(one);
      if (!line) return null;
      chars += line.text.length;
      if (chars > MAX_SEARCH_CHARS) return null;
      checked.push(line);
    }
    pages.push({ page: index, lines: checked });
  }
  return pages;
}

/**
 * Recognized `lines` as a searchable job takes them: each box pulled onto
 * the page (recognition's arithmetic can reach a hair past its edge), a
 * line longer than a job takes cut at a whole letter, and lines with no
 * text or no size left out, up to as many as a page may have.
 */
export function fitLines(
  lines: readonly { text: string; box: readonly number[] }[],
): SearchLine[] {
  const fitted: SearchLine[] = [];
  for (const line of lines) {
    if (fitted.length >= MAX_SEARCH_LINES) break;
    const share = (n: number | undefined) =>
      Number.isFinite(n) ? Math.min(1, Math.max(0, n as number)) : 0;
    const x = share(line.box[0]);
    const y = share(line.box[1]);
    const width = Math.min(share(line.box[2]), 1 - x);
    const height = Math.min(share(line.box[3]), 1 - y);
    if (!(width > 0) || !(height > 0)) continue;
    let text = line.text;
    if (text.length > MAX_SEARCH_LINE) {
      text = '';
      for (const letter of line.text) {
        if (text.length + letter.length > MAX_SEARCH_LINE) break;
        text += letter;
      }
    }
    if (text.trim() === '') continue;
    fitted.push({ text, box: [x, y, width, height] });
  }
  return fitted;
}

/**
 * The letters of `text` as they are written: composed (an accent and its
 * letter as one), any break or tab as a space, and nothing that isn't text
 * at all (control codes, a lone half of a pair), with spaces at its ends
 * taken off. Each is one character as Unicode counts them.
 */
export function searchLetters(text: string): string[] {
  const letters = [
    ...text.normalize('NFC').replace(/[\t\n\v\f\r\u2028\u2029]/g, ' '),
  ].filter((letter) => !/^[\p{Cc}\p{Cs}]$/u.test(letter));
  let start = 0;
  let end = letters.length;
  while (start < end && letters[start] === ' ') start++;
  while (end > start && letters[end - 1] === ' ') end--;
  return letters.slice(start, end);
}

/** Letters of the scripts written from right to left. */
const RIGHT_TO_LEFT =
  /^[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}]$/u;
/** Letters of every other script. */
const LEFT_TO_RIGHT = /^\p{L}$/u;
/** Digits, which keep their own order inside right-to-left text. */
const DIGIT = /^\p{Nd}$/u;

type Direction = 'l' | 'r' | 'digit' | 'neutral';

function directionOf(letter: string): Direction {
  if (RIGHT_TO_LEFT.test(letter)) return 'r';
  if (DIGIT.test(letter)) return 'digit';
  if (LEFT_TO_RIGHT.test(letter)) return 'l';
  return 'neutral';
}

/**
 * `letters`, read in order, as they are seen from left to right: the
 * Unicode bidirectional algorithm for one line of plain text, without the
 * explicit marks plain recognized text has no use for. A line that starts
 * with a right-to-left letter reads from the right; runs of right-to-left
 * letters are turned round, while numbers and left-to-right words inside
 * them keep their order. A mark turned round with its letter comes
 * before it, so that a reader turning the run back finds it after.
 */
export function visualOrder(letters: readonly string[]): string[] {
  const types = letters.map(directionOf);
  // A mark takes the direction of the letter it sits on.
  for (let at = 1; at < letters.length; at++) {
    if (isMark(letters[at])) types[at] = types[at - 1];
  }
  if (!types.includes('r')) return [...letters];
  const firstStrong = types.find((type) => type === 'l' || type === 'r');
  const base = firstStrong === 'r' ? 1 : 0;

  // Digits after left-to-right text, with nothing right-to-left between,
  // are left-to-right text (W7).
  let strong: 'l' | 'r' = base === 1 ? 'r' : 'l';
  for (let at = 0; at < types.length; at++) {
    if (types[at] === 'l' || types[at] === 'r') {
      strong = types[at] as 'l' | 'r';
    } else if (types[at] === 'digit' && strong === 'l') {
      types[at] = 'l';
    }
  }
  // Each run of neutrals goes the way of the text on both sides of it if
  // they agree, digits counting as right-to-left there, else the line's
  // own way (N1, N2).
  const sideOf = (type: Direction) => (type === 'l' ? 'l' : 'r');
  for (let at = 0; at < types.length; ) {
    if (types[at] !== 'neutral') {
      at++;
      continue;
    }
    let end = at;
    while (end < types.length && types[end] === 'neutral') end++;
    const before = at > 0 ? sideOf(types[at - 1]) : base === 1 ? 'r' : 'l';
    const after =
      end < types.length ? sideOf(types[end]) : base === 1 ? 'r' : 'l';
    const side = before === after ? before : base === 1 ? 'r' : 'l';
    for (let k = at; k < end; k++) types[k] = side;
    at = end;
  }
  // Levels (I1, I2): right-to-left letters are odd, and digits two above
  // the line's own level, or one above in a right-to-left line.
  const levels = types.map((type) => {
    if (base === 0) return type === 'r' ? 1 : type === 'digit' ? 2 : 0;
    return type === 'r' ? 1 : 2;
  });
  // From the highest level down to the lowest odd one, each run at that
  // level or above is turned round (L2).
  const order = letters.map((_, at) => at);
  const highest = Math.max(...levels);
  for (let level = highest; level >= 1; level--) {
    for (let at = 0; at < order.length; ) {
      if (levels[order[at]] < level) {
        at++;
        continue;
      }
      let end = at;
      while (end < order.length && levels[order[end]] >= level) end++;
      order.splice(at, end - at, ...order.slice(at, end).reverse());
      at = end;
    }
  }
  return order.map((at) => letters[at]);
}

/**
 * The number each letter of `pages` is written as, from 1, in the order
 * they are first met. Letters past `MAX_SEARCH_LETTERS` different ones get
 * none, and are left out of the text.
 */
export function letterCodes(pages: readonly SearchPage[]): Map<string, number> {
  const codes = new Map<string, number>();
  for (const page of pages) {
    for (const line of page.lines) {
      for (const letter of searchLetters(line.text)) {
        if (codes.has(letter) || codes.size >= MAX_SEARCH_LETTERS) continue;
        codes.set(letter, codes.size + 1);
      }
    }
  }
  return codes;
}

/** A number as four hex digits. */
const hex4 = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');

/** A letter as the hex of its UTF-16 code units, as a ToUnicode map says
 *  what a number stands for. */
export function utf16Hex(letter: string): string {
  let out = '';
  for (let at = 0; at < letter.length; at++) out += hex4(letter.charCodeAt(at));
  return out;
}

/** The hex string a line's letters are written as: each letter's number,
 *  in two bytes. Letters with no number are left out. */
export function codesHex(
  letters: readonly string[],
  codes: ReadonlyMap<string, number>,
): string {
  let out = '';
  for (const letter of letters) {
    const code = codes.get(letter);
    if (code !== undefined) out += hex4(code);
  }
  return out;
}

/** The most entries one block of a ToUnicode map may have. */
const BLOCK = 100;

/**
 * The ToUnicode map that tells any app which letter each number stands
 * for: the text of the CMap stream, as the PDF standard writes one.
 */
export function toUnicodeMap(codes: ReadonlyMap<string, number>): string {
  const entries = [...codes].map(
    ([letter, code]) => `<${hex4(code)}> <${utf16Hex(letter)}>`,
  );
  const blocks: string[] = [];
  for (let at = 0; at < entries.length; at += BLOCK) {
    const block = entries.slice(at, at + BLOCK);
    blocks.push(`${block.length} beginbfchar\n${block.join('\n')}\nendbfchar`);
  }
  return [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    ...blocks,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
    '',
  ].join('\n');
}

/** Where and how big one line is written, in points on the page as seen,
 *  from its top left corner. */
export interface LinePlace {
  /** The start of its line, on the left. */
  x: number;
  /** Its line, which letters sit on, down from the top. */
  baseline: number;
  /** Its size: the height of its box. */
  size: number;
  /** How much it is stretched across, in per cent, to fill its box. */
  stretch: number;
}

/**
 * Where line `box` (shares of a page `width` by `height` points as seen)
 * is written, its letters `ems` wide at a size of one: at the size that
 * makes the font's height its box's, on the line that puts the font's top
 * at the box's top, stretched to the box's width. Null for a line with no
 * width, or a box too small to select.
 */
export function placeLine(
  box: SearchLine['box'],
  width: number,
  height: number,
  ems: number,
): LinePlace | null {
  const [bx, by, bw, bh] = box;
  const w = bw * width;
  const size = bh * height;
  if (!(ems > 0) || !(w >= MIN_SEARCH_SIDE) || !(size >= MIN_SEARCH_SIDE)) {
    return null;
  }
  const natural = ems * size;
  const stretch = (w / natural) * 100;
  if (!Number.isFinite(stretch) || stretch <= 0) return null;
  return {
    x: bx * width,
    baseline: by * height + SEARCH_ASCENT * size,
    size,
    stretch,
  };
}

/** The pages of a scan as they read: "1 page", "3 pages". */
const pagesWord = (n: number) => `${n} ${n === 1 ? 'page' : 'pages'}`;

/**
 * What is said of a searchable copy: how many pages had text recognized
 * and written into them, how many scanned pages had none found, how many
 * couldn't be drawn to be read, and how many were past all the text one
 * copy can hold.
 */
export function searchableNote(
  written: number,
  empty: number,
  notDrawn: number,
  tooMuch = 0,
): string {
  const parts = [`Made ${pagesWord(written)} searchable.`];
  if (empty > 0) {
    parts.push(
      `No text was found on ${empty} other scanned ${empty === 1 ? 'page' : 'pages'}.`,
    );
  }
  if (notDrawn > 0) {
    parts.push(
      notDrawn === 1
        ? '1 page couldn’t be drawn to be read, so it isn’t searchable.'
        : `${notDrawn} pages couldn’t be drawn to be read, so they aren’t searchable.`,
    );
  }
  if (tooMuch > 0) {
    parts.push(
      tooMuch === 1
        ? 'The last page had more text than one copy can hold, so it isn’t searchable.'
        : `The last ${tooMuch} pages had more text than one copy can hold, so they aren’t searchable.`,
    );
  }
  return parts.join(' ');
}
