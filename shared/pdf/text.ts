// What a PDF screen is told about the words on a page, a PDF's bookmarks and
// its form fields, and the decisions made about them: how characters become
// words in reading order, where a word broken by a hyphen at the end of a
// line is joined again, how a search ignores case and accents, which order
// pages are searched in, and whether a page looks blank or scanned.
//
// The worker reads characters with the engine and hands them to the
// functions here; main checks what the worker answers with the checks here
// before a page sees any of it, as text from a PDF is the file's own and
// may be hostile.
//
// No Electron, Node, React or engine imports, so the page and the unit tests
// load it.
import type { Box } from './jobs';

export type { Box };

// Every place on a page is in points, as the page is seen (its crop box,
// turned and scaled by its own unit), from the top left corner. A box is
// `[x, y, width, height]`, as things placed on a page are.

/** A word on a page, in reading order. */
export interface Word {
  /** As printed, a line-end hyphen included. */
  text: string;
  box: Box;
  /** Which line of the page it is on, counting from 0. */
  line: number;
  /** Which block of lines, as a paragraph or a column's piece. */
  block: number;
  /** Ends its line with a hyphen that only breaks the word: it is joined to
   *  the next word, without the hyphen, when copied or searched. */
  hyphen: boolean;
}

/** What a page holds as text. */
export interface PageText {
  page: number;
  words: Word[];
  /** No words, and next to no ink: under half a percent of it. */
  blank: boolean;
  /** Mostly covered by pictures, as a scanned page is. Its words, if it has
   *  any, are likely a hidden layer read from the picture. */
  scanned: boolean;
}

/** Where a search found its words: a box for each line they are on. */
export interface Hit {
  page: number;
  boxes: Box[];
}

/** One part of a search, as the reader answers it: what it found, and how
 *  far along the pages it got, or null when it has been through them all. */
export interface SearchPart {
  hits: Hit[];
  next: number | null;
}

/** A bookmark. `page` is null when it goes to no page in this PDF, as one
 *  to a web page does. */
export interface OutlineItem {
  title: string;
  page: number | null;
  open: boolean;
  down: OutlineItem[];
}

export type FieldKind =
  | 'text'
  | 'tick'
  | 'radio'
  | 'choice'
  | 'list'
  | 'signature';

/** A form field as it appears on one page. A field shown in several places
 *  is told once for each, with the same name. */
export interface FormField {
  /** The field's full name, which a filled-in value is given by. */
  name: string;
  kind: FieldKind;
  page: number;
  box: Box;
  /**
   * Text and choices: the text. Ticks and radio buttons: whether this one is
   * on. Lists: what is chosen. Signatures: whether one is signed in it.
   */
  value: string | boolean | string[];
  /** What a choice or list offers; empty for other kinds. */
  choices: string[];
  /** For a radio button, the value it gives its field when it is on. */
  option: string | null;
  readOnly: boolean;
  needed: boolean;
  multiline: boolean;
  /** The most letters a text field takes, if it says. */
  maxLength: number | null;
  /** What the form calls the field for a person, when it says and that
   *  isn't its name. */
  label?: string;
  /** Its value is worked out from others by a script, which never runs
   *  here, as JavaScript in PDFs is off. */
  calculated?: boolean;
  /** A list that takes several choices. */
  several?: boolean;
  /** A choice that also takes text typed in. */
  typed?: boolean;
}

// Limits, kept by the worker as it reads and checked again by main.

/** The most words told for one page. */
export const MAX_WORDS = 50_000;
/** The longest word told; a longer run of letters is cut. */
export const MAX_WORD = 1_000;
/** The most hits one search finds. */
export const MAX_HITS = 1_000;
/** The most boxes one hit may have: a line each. */
export const MAX_HIT_BOXES = 50;
/** The longest search, in letters. */
export const MAX_QUERY = 200;
/** The most bookmarks told, and how deep they may go. */
export const MAX_OUTLINE = 10_000;
export const MAX_OUTLINE_DEPTH = 32;
/** The longest bookmark title told. */
export const MAX_TITLE = 500;
/** The most form fields told. */
export const MAX_FIELDS = 5_000;
/** The longest field name, value and choice, and the most choices. */
export const MAX_FIELD_NAME = 1_000;
export const MAX_FIELD_VALUE = 10_000;
export const MAX_CHOICE = 1_000;
export const MAX_CHOICES = 1_000;
/** A page whose share of ink is under this, with no words, looks blank. */
export const BLANK_INK = 0.005;
/** A page whose share covered by pictures is this or more looks scanned. */
export const SCANNED_COVER = 0.6;

/** The largest place on a page, as a page's side may be. */
const MAX_PLACE = 14_400 * 75_000;

// Characters.

/** Characters that are never told: controls, and the marks that make text
 *  show in an order other than the one it is in, which could make words on
 *  a page read as something they don't say. */
const UNTOLD = /[\p{Cc}\u202A-\u202E\u2066-\u2069\uFEFF]/gu;

/** `text` without characters that are never told. */
export const told = (text: string): string => text.replace(UNTOLD, '');

/** A hyphen that may end a line in the middle of a word. */
const HYPHENS = new Set(['-', '\u00AD', '\u2010']);

/**
 * `text` as a search compares it: compatibility forms opened out (a
 * ligature's letters, a full-width letter), accents and other marks gone,
 * lower case, and curly quotes straight. Spaces are left as they are.
 */
export function fold(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201F\u2033]/g, '"');
}

// Words.

/** A character as the engine read it, with the box of its outline. */
export interface ReadChar {
  c: string;
  box: Box;
}

/** A line as the engine read it: its characters in the order they are read,
 *  which the engine has already put right for text written right to left. */
export type ReadLine = ReadChar[];

/** Lines the engine found together, as a paragraph. */
export type ReadBlock = ReadLine[];

/** A word, with the characters it was made from, for finding the place of
 *  part of it. */
export interface ReadWord extends Word {
  chars: ReadChar[];
}

/** The smallest box around `boxes`. */
export function around(boxes: readonly Box[]): Box {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [x, y, width, height] of boxes) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x + width);
    y1 = Math.max(y1, y + height);
  }
  return Number.isFinite(x0) ? [x0, y0, x1 - x0, y1 - y0] : [0, 0, 0, 0];
}

/** Whether a box is one a page could have. */
const isBox = (value: unknown): value is Box =>
  Array.isArray(value) &&
  value.length === 4 &&
  value.every(
    (n) =>
      typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= MAX_PLACE,
  ) &&
  (value[2] as number) >= 0 &&
  (value[3] as number) >= 0;

/**
 * The words in `blocks`, in the order the engine read them: blocks, then
 * their lines, then each line's words. A word is a run of characters
 * between spaces; characters that are never told are left out, and a run
 * longer than a word may be is cut. A word that ends a line with a hyphen
 * is joined to the first word of the next line in its block when that one
 * goes on in small letters (a soft hyphen always joins). At most
 * `MAX_WORDS` words.
 */
export function wordsOf(blocks: readonly ReadBlock[]): ReadWord[] {
  const words: ReadWord[] = [];
  let line = 0;
  let block = 0;
  for (const lines of blocks) {
    let blockUsed = false;
    for (const chars of lines) {
      let lineUsed = false;
      let run: ReadChar[] = [];
      const end = () => {
        if (run.length === 0) return;
        if (words.length < MAX_WORDS) {
          // Cut by the text's length, as a character may take two units.
          const kept: ReadChar[] = [];
          let length = 0;
          for (const one of run) {
            length += one.c.length;
            if (length > MAX_WORD) break;
            kept.push(one);
          }
          words.push({
            text: kept.map((one) => one.c).join(''),
            box: around(kept.map((one) => one.box)),
            line,
            block,
            hyphen: false,
            chars: kept,
          });
          lineUsed = true;
        }
        run = [];
      };
      for (const one of chars) {
        // A tab or a line's end parts words, as a space does.
        if (/^\s+$/u.test(one.c)) {
          end();
          continue;
        }
        const c = told(one.c);
        if (c && isBox(one.box)) run.push({ c, box: one.box });
      }
      end();
      if (lineUsed) {
        line += 1;
        blockUsed = true;
      }
    }
    if (blockUsed) block += 1;
  }
  joinHyphens(words);
  return words;
}

/** Marks the words that end a line with a hyphen breaking the word. */
function joinHyphens(words: ReadWord[]) {
  for (let i = 0; i + 1 < words.length; i++) {
    const word = words[i];
    const next = words[i + 1];
    if (next.line !== word.line + 1 || next.block !== word.block) continue;
    const last = word.chars[word.chars.length - 1].c;
    if (!HYPHENS.has(last) || word.chars.length < 2) continue;
    const before = word.chars[word.chars.length - 2].c;
    if (!/\p{L}/u.test(before)) continue;
    word.hyphen = last === '\u00AD' || /^\p{Ll}/u.test(next.text);
  }
}

/** Words as a page is told them: without the characters they were made of. */
export const plainWords = (words: readonly ReadWord[]): Word[] =>
  words.map(({ text, box, line, block, hyphen }) => ({
    text,
    box,
    line,
    block,
    hyphen,
  }));

/**
 * The text of `words`, as copying them gives it: words on a line by a
 * space, lines of a block by a space, a word broken by a hyphen joined
 * again without it, and blocks on lines of their own.
 */
export function joinWords(words: readonly Word[]): string {
  let text = '';
  words.forEach((word, i) => {
    if (i > 0) {
      const before = words[i - 1];
      if (word.block !== before.block) text += '\n';
      else if (!before.hyphen) text += ' ';
    }
    text += word.hyphen ? word.text.slice(0, -1) : word.text;
  });
  return text;
}

// Search.

/** A query as it is looked for: folded, spaces made one, trimmed; empty if
 *  there is nothing to look for. */
export const searchFor = (query: string): string =>
  fold(told(query)).replace(/\s+/gu, ' ').trim().slice(0, MAX_QUERY);

/**
 * Where `query`, already as `searchFor` gives it, is in `words`, at most
 * `most` times, in the order it is read. Case, accents and ligatures make
 * no difference, a word broken by a hyphen is found whole, and words are
 * matched across lines. Each hit has a box for each line it is on, around
 * only the characters that matched.
 */
export function findIn(
  words: readonly ReadWord[],
  query: string,
  page: number,
  most = MAX_HITS,
): Hit[] {
  if (!query || most <= 0) return [];
  // The page's text, folded, and for each of its characters the character
  // it came from, or null for a space put between words.
  let text = '';
  const from: (ReadChar | null)[] = [];
  const lines: number[] = [];
  words.forEach((word, i) => {
    const chars = word.hyphen ? word.chars.slice(0, -1) : word.chars;
    for (const one of chars) {
      const folded = fold(one.c);
      text += folded;
      for (let k = 0; k < folded.length; k++) {
        from.push(one);
        lines.push(word.line);
      }
    }
    if (i + 1 < words.length && !word.hyphen) {
      text += ' ';
      from.push(null);
      lines.push(word.line);
    }
  });
  const hits: Hit[] = [];
  let at = text.indexOf(query);
  while (at !== -1 && hits.length < most) {
    const pieces = new Map<number, Box[]>();
    let last: ReadChar | null = null;
    for (let k = at; k < at + query.length; k++) {
      const one = from[k];
      // A character folded into several is counted once.
      if (!one || one === last) continue;
      last = one;
      const boxes = pieces.get(lines[k]) ?? [];
      boxes.push(one.box);
      pieces.set(lines[k], boxes);
    }
    const boxes = [...pieces.values()]
      .slice(0, MAX_HIT_BOXES)
      .map((one) => around(one));
    if (boxes.length > 0) hits.push({ page, boxes });
    at = text.indexOf(query, at + query.length);
  }
  return hits;
}

/**
 * The `k`th page searched, counting from 0, in a PDF of `count` pages when
 * the one shown is `from`: that page, then the pages after and before it in
 * turn, nearest first, then the rest of whichever side is longer. Null past
 * the last.
 */
export function nearPage(
  from: number,
  count: number,
  k: number,
): number | null {
  if (count <= 0 || k < 0 || k >= count) return null;
  const start = Math.min(Math.max(0, Math.floor(from)), count - 1);
  if (k === 0) return start;
  const after = count - 1 - start;
  const before = start;
  const both = Math.min(after, before);
  if (k <= both * 2) {
    const step = Math.ceil(k / 2);
    return k % 2 === 1 ? start + step : start - step;
  }
  const rest = k - both * 2;
  return after > before ? start + both + rest : start - both - rest;
}

/** Hits in the order of their pages, the order on a page kept. */
export const inPageOrder = (hits: readonly Hit[]): Hit[] =>
  hits
    .map((hit, at) => ({ hit, at }))
    .sort((a, b) => a.hit.page - b.hit.page || a.at - b.at)
    .map(({ hit }) => hit);

// Blank and scanned pages.

/** The share of `pixels`, grey from 0 (black) to 255 (white), that is ink:
 *  anything darker than a pale grey. */
export function inkShare(pixels: ArrayLike<number>, pale = 230): number {
  if (pixels.length === 0) return 0;
  let ink = 0;
  for (let i = 0; i < pixels.length; i++) if (pixels[i] < pale) ink += 1;
  return ink / pixels.length;
}

/** Whether a page with `words` words and this share of ink looks blank. */
export const looksBlank = (words: number, ink: number): boolean =>
  words === 0 && ink < BLANK_INK;

/**
 * Whether a page of `width` × `height` looks scanned: pictures cover at
 * least `SCANNED_COVER` of it. Pictures that overlap are counted once, on a
 * grid fine enough for a share.
 */
export function looksScanned(
  pictures: readonly Box[],
  width: number,
  height: number,
): boolean {
  if (!(width > 0 && height > 0) || pictures.length === 0) return false;
  const cells = 40;
  // Each picture marks the cells whose middles it covers, so the work is
  // the same for one picture or many thousands.
  const marked = new Uint8Array(cells * cells);
  const cell = (at: number, side: number) => (at / side) * cells - 0.5;
  for (const [x, y, w, h] of pictures) {
    if (![x, y, w, h].every(Number.isFinite)) continue;
    const left = Math.max(0, Math.ceil(cell(x, width)));
    const right = Math.min(cells - 1, Math.floor(cell(x + w, width)));
    const top = Math.max(0, Math.ceil(cell(y, height)));
    const bottom = Math.min(cells - 1, Math.floor(cell(y + h, height)));
    for (let row = top; row <= bottom; row++) {
      marked.fill(1, row * cells + left, row * cells + right + 1);
    }
  }
  let covered = 0;
  for (const one of marked) covered += one;
  return covered / (cells * cells) >= SCANNED_COVER;
}

// Checks, as main makes them of what the worker answers. Each builds the
// value afresh, so nothing but what is named here reaches a page.

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const isPageNumber = (value: unknown, pages: number): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value < pages;

const isText = (value: unknown, most: number, empty = true): value is string =>
  typeof value === 'string' &&
  value.length <= most &&
  (empty || value.length > 0) &&
  told(value) === value;

const copyBox = (box: Box): Box => [box[0], box[1], box[2], box[3]];

/** The text of page `page`, from untrusted data, or null. Pages are
 *  counted up to `pages`. */
export function checkPageText(
  raw: unknown,
  page: number,
  pages = 20_000,
): PageText | null {
  const value = record(raw);
  if (
    !value ||
    value.page !== page ||
    !isPageNumber(page, pages) ||
    typeof value.blank !== 'boolean' ||
    typeof value.scanned !== 'boolean' ||
    !Array.isArray(value.words) ||
    value.words.length > MAX_WORDS
  ) {
    return null;
  }
  const words: Word[] = [];
  let line = 0;
  let block = 0;
  for (const rawWord of value.words as unknown[]) {
    const word = record(rawWord);
    if (
      !word ||
      !isText(word.text, MAX_WORD, false) ||
      !isBox(word.box) ||
      typeof word.hyphen !== 'boolean' ||
      !Number.isInteger(word.line) ||
      !Number.isInteger(word.block) ||
      // Lines and blocks go up one at a time, in order.
      ((word.line as number) !== line && (word.line as number) !== line + 1) ||
      ((word.block as number) !== block && (word.block as number) !== block + 1)
    ) {
      return null;
    }
    if (words.length === 0 && (word.line !== 0 || word.block !== 0)) {
      return null;
    }
    line = word.line as number;
    block = word.block as number;
    words.push({
      text: word.text,
      box: copyBox(word.box),
      line,
      block,
      hyphen: word.hyphen,
    });
  }
  if (value.blank && words.length > 0) return null;
  return { page, words, blank: value.blank, scanned: value.scanned };
}

/** A hit from untrusted data, or null. */
function checkHit(raw: unknown, pages: number): Hit | null {
  const hit = record(raw);
  if (
    !hit ||
    !isPageNumber(hit.page, pages) ||
    !Array.isArray(hit.boxes) ||
    hit.boxes.length < 1 ||
    hit.boxes.length > MAX_HIT_BOXES ||
    !(hit.boxes as unknown[]).every(isBox)
  ) {
    return null;
  }
  return { page: hit.page, boxes: (hit.boxes as Box[]).map(copyBox) };
}

/** A part of a search that went on from `skip`, from untrusted data, or
 *  null. It must have got further than it started, so asking for the next
 *  part always ends. */
export function checkSearchPart(
  raw: unknown,
  skip: number,
  pages = 20_000,
): SearchPart | null {
  const value = record(raw);
  if (!value || !Array.isArray(value.hits) || value.hits.length > MAX_HITS) {
    return null;
  }
  const { next } = value;
  if (
    next !== null &&
    !(
      typeof next === 'number' &&
      Number.isInteger(next) &&
      next > skip &&
      next <= pages
    )
  ) {
    return null;
  }
  const hits: Hit[] = [];
  for (const raw of value.hits as unknown[]) {
    const hit = checkHit(raw, pages);
    if (!hit) return null;
    hits.push(hit);
  }
  return { hits, next };
}

/** Bookmarks from untrusted data, or null: at most `MAX_OUTLINE` in all,
 *  `MAX_OUTLINE_DEPTH` deep. */
export function checkOutline(
  raw: unknown,
  pages = 20_000,
): OutlineItem[] | null {
  let count = 0;
  const list = (value: unknown, depth: number): OutlineItem[] | null => {
    if (!Array.isArray(value)) return null;
    // The deepest bookmarks are told with nothing under them.
    if (depth > MAX_OUTLINE_DEPTH && value.length > 0) return null;
    const items: OutlineItem[] = [];
    for (const rawItem of value as unknown[]) {
      count += 1;
      const item = record(rawItem);
      if (
        count > MAX_OUTLINE ||
        !item ||
        !isText(item.title, MAX_TITLE) ||
        !(item.page === null || isPageNumber(item.page, pages)) ||
        typeof item.open !== 'boolean'
      ) {
        return null;
      }
      const down = list(item.down, depth + 1);
      if (!down) return null;
      items.push({
        title: item.title,
        page: item.page,
        open: item.open,
        down,
      });
    }
    return items;
  };
  return list(raw, 0);
}

const FIELD_KINDS: readonly unknown[] = [
  'text',
  'tick',
  'radio',
  'choice',
  'list',
  'signature',
];

/** A field's facts that are said only when they are so. */
const FIELD_FACTS = ['calculated', 'several', 'typed'] as const;

/** A field's value, as its kind has it, or undefined. */
function checkFieldValue(
  kind: FieldKind,
  value: unknown,
): FormField['value'] | undefined {
  switch (kind) {
    case 'text':
    case 'choice':
      return typeof value === 'string' && value.length <= MAX_FIELD_VALUE
        ? value
        : undefined;
    case 'tick':
    case 'radio':
    case 'signature':
      return typeof value === 'boolean' ? value : undefined;
    case 'list':
      return Array.isArray(value) &&
        value.length <= MAX_CHOICES &&
        value.every(
          (one) => typeof one === 'string' && one.length <= MAX_CHOICE,
        )
        ? [...(value as string[])]
        : undefined;
  }
}

/** Form fields from untrusted data, or null. */
export function checkFields(raw: unknown, pages = 20_000): FormField[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_FIELDS) return null;
  const fields: FormField[] = [];
  for (const rawField of raw as unknown[]) {
    const field = record(rawField);
    if (
      !field ||
      !isText(field.name, MAX_FIELD_NAME) ||
      !FIELD_KINDS.includes(field.kind) ||
      !isPageNumber(field.page, pages) ||
      !isBox(field.box) ||
      !Array.isArray(field.choices) ||
      field.choices.length > MAX_CHOICES ||
      !(field.choices as unknown[]).every((one) => isText(one, MAX_CHOICE)) ||
      !(field.option === null || isText(field.option, MAX_CHOICE)) ||
      typeof field.readOnly !== 'boolean' ||
      typeof field.needed !== 'boolean' ||
      typeof field.multiline !== 'boolean' ||
      !(
        field.maxLength === null ||
        (Number.isInteger(field.maxLength) &&
          (field.maxLength as number) > 0 &&
          (field.maxLength as number) <= 1_000_000)
      ) ||
      !(field.label === undefined || isText(field.label, MAX_FIELD_NAME)) ||
      !FIELD_FACTS.every(
        (fact) => field[fact] === undefined || typeof field[fact] === 'boolean',
      )
    ) {
      return null;
    }
    const kind = field.kind as FieldKind;
    const value = checkFieldValue(kind, field.value);
    if (value === undefined) return null;
    // Facts that are only said when they are so.
    const facts: Pick<FormField, (typeof FIELD_FACTS)[number] | 'label'> = {};
    for (const fact of FIELD_FACTS)
      if (field[fact] === true) facts[fact] = true;
    if (typeof field.label === 'string' && field.label !== '') {
      facts.label = field.label;
    }
    fields.push({
      name: field.name,
      kind,
      page: field.page,
      box: copyBox(field.box),
      value,
      choices: [...(field.choices as string[])],
      option: field.option,
      readOnly: field.readOnly,
      needed: field.needed,
      multiline: field.multiline,
      maxLength: field.maxLength as number | null,
      ...facts,
    });
  }
  return fields;
}
