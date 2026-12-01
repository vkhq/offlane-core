// Pages a person types as text: "1-3, 5, 8-", "-4", "last", "odd", "10-7".
// Typing a range and clicking pages are two views of one selection, so the
// text can be read (parseRanges) and written back (rangeText). Pages are
// counted from 0 here, as everywhere in code; people count from 1.
//
// When a PDF has its own page labels ("iv", "A-3"), what is typed is read as
// a label first, since that is the number shown under each page. "#7" always
// means the seventh page, whatever the labels say.
import { MAX_PLAN_PAGES } from './plan';

/** What a range is read against. */
export interface RangeContext {
  /** How many pages there are. */
  count: number;
  /** The PDF's own label for each page, when it has them. */
  labels?: readonly string[];
}

/** Which part of the text is wrong, and why, in words for the person. */
export interface RangeProblem {
  /** The part as typed. */
  part: string;
  /** Where it is in the text, so the field can select it. */
  from: number;
  to: number;
  message: string;
}

export type RangeResult =
  | { ok: true; pages: number[] }
  | { ok: false; problem: RangeProblem };

/** Longer text isn't read: nobody types this much, and it bounds the work. */
export const MAX_RANGE_TEXT = 4000;

/** A count a PDF can have: whole, from 0, and no more than a plan holds, so
 *  a wrong count can't make the work endless. */
const countOf = (count: unknown) =>
  Math.min(MAX_PLAN_PAGES, Math.max(0, Math.floor(Number(count) || 0)));

const DASHES = '-‐‒–—−';
const DASH = new RegExp(`[${DASHES}]`);

/** Labels by their folded text, the first page wins when two share one. */
function labelIndex(labels: readonly string[] | undefined) {
  const index = new Map<string, number>();
  if (!labels) return index;
  labels.forEach((label, page) => {
    const key = fold(label);
    if (key && !index.has(key)) index.set(key, page);
  });
  return index;
}

const fold = (text: string) =>
  String(text).normalize('NFC').trim().toLowerCase();

type Point = { page: number } | { message: string };

/** One end of a range, or a single page. */
function point(
  token: string,
  count: number,
  labels: Map<string, number>,
): Point {
  const key = fold(token);
  if (key === 'last') {
    return count > 0 ? { page: count - 1 } : { message: 'There are no pages.' };
  }
  if (key === 'first') {
    return count > 0 ? { page: 0 } : { message: 'There are no pages.' };
  }
  const label = labels.get(key);
  if (label !== undefined && label < count) return { page: label };
  const number = /^#?\s*(\d+)$/.exec(key);
  if (!number) return { message: `“${token}” isn’t a page number.` };
  // Leading zeros are allowed ("007"), and a long string of digits is past
  // any PDF without becoming a number too big to compare.
  const digits = number[1].replace(/^0+(?=\d)/, '');
  const n = digits.length > 9 ? Infinity : Number(digits);
  if (n === 0) return { message: 'Pages start at 1.' };
  if (n > count) {
    return {
      message:
        count === 0
          ? 'There are no pages.'
          : `There’s no page ${digits}: the last is ${count}.`,
    };
  }
  return { page: n - 1 };
}

type Term = { pages: Iterable<number> } | { message: string };

function* run(from: number, to: number) {
  const step = from <= to ? 1 : -1;
  for (let page = from; page !== to + step; page += step) yield page;
}

function* every(count: number, start: number) {
  for (let page = start; page < count; page += 2) yield page;
}

/** One part between commas: a page, a range or a word. */
function term(text: string, count: number, labels: Map<string, number>): Term {
  const key = fold(text);
  if (key === 'all') return { pages: count > 0 ? run(0, count - 1) : [] };
  if (key === 'odd') return { pages: every(count, 0) };
  if (key === 'even') return { pages: every(count, 1) };
  // A label is tried whole first, as labels such as "A-3" hold a dash.
  if (!DASH.test(text)) {
    const one = point(text, count, labels);
    return 'page' in one ? { pages: [one.page] } : one;
  }
  if (labels.has(key) && labels.get(key)! < count) {
    return { pages: [labels.get(key)!] };
  }
  // Each dash is tried in turn, so "A-1-A-4" finds the one between labels.
  let first: string | undefined;
  for (let at = 0; at < text.length; at++) {
    if (!DASHES.includes(text[at])) continue;
    const left = text.slice(0, at).trim();
    const right = text.slice(at + 1).trim();
    if (!left && !right) return { message: 'A range needs a page at one end.' };
    const from: Point = left ? point(left, count, labels) : { page: 0 };
    const to: Point = right
      ? point(right, count, labels)
      : count > 0
        ? { page: count - 1 }
        : { message: 'There are no pages.' };
    if ('page' in from && 'page' in to)
      return { pages: run(from.page, to.page) };
    first ??=
      'message' in from ? from.message : (to as { message: string }).message;
  }
  return { message: first ?? `“${text}” isn’t a page number.` };
}

/** Parts of the text between commas or semicolons, with where they are. */
function* parts(text: string) {
  for (const match of text.matchAll(/[^,;]+/g)) {
    const raw = match[0];
    const part = raw.trim();
    if (!part) continue;
    const from = match.index + raw.indexOf(part);
    yield { part, from, to: from + part.length };
  }
}

/**
 * The pages a range names, in the order typed, each once. Empty text names
 * none. The first part that can't be read is said, with where it is.
 */
export function parseRanges(text: string, context: RangeContext): RangeResult {
  const count = countOf(context.count);
  const value = typeof text === 'string' ? text : '';
  if (value.length > MAX_RANGE_TEXT) {
    return {
      ok: false,
      problem: {
        part: value,
        from: 0,
        to: value.length,
        message: 'That’s too long to read as pages.',
      },
    };
  }
  const labels = labelIndex(context.labels);
  const seen = new Uint8Array(count);
  const pages: number[] = [];
  const add = (found: Iterable<number>) => {
    for (const page of found) {
      // Every page is there already: the rest of the text is still checked,
      // but there is nothing more to add.
      if (pages.length === count) return;
      if (seen[page]) continue;
      seen[page] = 1;
      pages.push(page);
    }
  };
  for (const { part, from, to } of parts(value)) {
    const whole = term(part, count, labels);
    if ('pages' in whole) {
      add(whole.pages);
      continue;
    }
    // "1 3 5" is read as three pages, but never when there is a dash, as
    // "1 - 9" is one range and its own message says best what is wrong.
    const words = DASH.test(part) ? [] : [...part.matchAll(/\S+/g)];
    if (words.length < 2) {
      return { ok: false, problem: { part, from, to, message: whole.message } };
    }
    for (const word of words) {
      const one = term(word[0], count, labels);
      if ('message' in one) {
        const at = from + word.index;
        return {
          ok: false,
          problem: {
            part: word[0],
            from: at,
            to: at + word[0].length,
            message: one.message,
          },
        };
      }
      add(one.pages);
    }
  }
  return { ok: true, pages };
}

/**
 * Pages written as a range a person would type: in order, runs joined
 * ("1-3, 8, 10-12"). Labels are used when the PDF has them and they read
 * back to the same pages; else page numbers, marked "#" if a label would
 * be read in their place.
 */
export function rangeText(pages: readonly number[], context: RangeContext) {
  const count = countOf(context.count);
  const sorted = [
    ...new Set(
      pages.filter(
        (page) => Number.isInteger(page) && page >= 0 && page < count,
      ),
    ),
  ].sort((a, b) => a - b);
  const labels = labelIndex(context.labels);
  const names = (page: number) => {
    const label = context.labels?.[page];
    if (label !== undefined && labels.get(fold(label)) === page) {
      const text = label.trim();
      // A label from a hostile PDF could hold characters that turn the
      // text around as shown, so such labels aren't put in the field.
      if (text && !/[,;\p{Cc}\p{Cf}]/u.test(text)) {
        return [text, String(page + 1)];
      }
    }
    return [String(page + 1), `#${page + 1}`];
  };
  // Each run is read back on its own, as one part of the text is.
  const reads = (text: string, want: number[]) => {
    const read = term(text, count, labels);
    if (!('pages' in read)) return false;
    const got = [...read.pages];
    return (
      got.length === want.length && got.every((page, i) => page === want[i])
    );
  };
  const out: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    const from = sorted[i];
    const to = sorted[j];
    const want = [...run(from, to)];
    let written: string | undefined;
    for (const a of names(from)) {
      for (const b of from === to ? [a] : names(to)) {
        const text = from === to ? a : `${a}-${b}`;
        if (reads(text, want)) {
          written = text;
          break;
        }
      }
      if (written) break;
    }
    out.push(
      written ?? (from === to ? `#${from + 1}` : `#${from + 1}-#${to + 1}`),
    );
    i = j + 1;
  }
  return out.join(', ');
}
