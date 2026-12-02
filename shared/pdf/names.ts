// Names for the files a save makes, from a pattern a person can change:
// "{name}" is the PDF's own name, "{n}" the part's number and "{title}" its
// bookmark. Every name is made safe for a Mac's disk, kept short, and
// unique within the save, with numbers padded so the files list in order.
import { MAX_PLAN_PARTS } from './plan';

/** A name is cut to this many bytes, as main cuts any name it is given. */
export const MAX_NAME_BYTES = 120;

/** What a pattern's placeholders stand for in one part. */
export interface NameValues {
  /** The PDF's name, without ".pdf". */
  name: string;
  /** The part's number, from 1. */
  n: number;
  /** How many parts there are, so numbers can be padded alike. */
  count: number;
  /** The bookmark the part starts at, if it was cut at one. */
  title?: string;
}

// Characters that change how text is shown without being seen: direction
// marks and overrides, zero widths, the byte order mark. The joiners are
// kept, as some scripts and emoji need them.
const UNSEEN = /(?![\u200C\u200D])\p{Cf}/gu;

const bytes = (text: string) => new TextEncoder().encode(text).length;

/** `text` cut to `most` bytes, never through a letter or an emoji. */
function cut(text: string, most: number) {
  if (bytes(text) <= most) return text;
  let out = '';
  let used = 0;
  for (const { segment } of new Intl.Segmenter(undefined, {
    granularity: 'grapheme',
  }).segment(text)) {
    const size = bytes(segment);
    if (used + size > most) break;
    out += segment;
    used += size;
  }
  return out;
}

/** What may follow a name and still look finished: no space or dot. */
const tidyEnd = (text: string) => text.replace(/[\s.]+$/u, '');

/**
 * `text` as a file name that is safe on a Mac: no folder parts, nothing
 * unseen, no leading dot (it would hide the file), no ".pdf" (it is added),
 * at most MAX_NAME_BYTES. Empty after that, it is `fallback`.
 */
export function cleanName(text: string, fallback = 'PDF'): string {
  let name = String(text ?? '')
    .normalize('NFC')
    .replace(UNSEEN, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ')
    // Finder shows a colon as a slash, so both would make a folder part.
    .replace(/[/:]/g, '-')
    .trim();
  name = cut(name, MAX_NAME_BYTES);
  // Each tidying can uncover another ("..pdf", "a.pdf. "), so they go on
  // until nothing changes; ".pdf" goes before the dots, so a name that was
  // only that is empty, not "pdf".
  for (let before = ''; before !== name; ) {
    before = name;
    name = tidyEnd(tidyEnd(name).replace(/\.pdf$/i, '')).replace(
      /^[.\s]+/u,
      '',
    );
  }
  if (name) return name;
  return fallback === 'PDF' ? fallback : cleanName(fallback);
}

/**
 * A file's name as a screen shows it: without anything unseen that could
 * make it read as another name (a right-to-left override before "fdp.exe"
 * shows it as "exe.pdf"), and with line breaks and other controls as one
 * space each, so it stays on one line. Never empty.
 */
export function shownName(text: string): string {
  const name = String(text ?? '')
    .normalize('NFC')
    .replace(UNSEEN, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim();
  return name || 'PDF';
}

/** `n` padded with zeros to as many digits as `count` has. */
export function partNumber(n: number, count: number) {
  const digits = String(Math.max(1, Math.floor(count) || 1)).length;
  return String(Math.max(0, Math.floor(n) || 0)).padStart(digits, '0');
}

/** A pattern filled in for one part, and made safe. */
export function fillName(pattern: string, values: NameValues): string {
  const number = partNumber(values.n, values.count);
  const name = cleanName(values.name);
  const title = cleanName(values.title ?? '', `Part ${number}`);
  // One pass, so a title holding "{n}" is kept as it is, not filled in.
  const filled = String(pattern ?? '').replace(
    /\{(name|n|title)\}/g,
    (_, key: string) => (key === 'name' ? name : key === 'n' ? number : title),
  );
  return cleanName(filled, name);
}

/** How a Mac's disk compares names: case and accents' forms don't count. */
const sameKey = (name: string) => name.normalize('NFC').toLowerCase();

/**
 * Names made unique, in order: a second "Lease" becomes "Lease 2", and so
 * on, never matching one already `taken` (the files in the folder). Case
 * doesn't make names different, as it doesn't on a Mac's disk.
 */
export function uniqueNames(
  names: readonly string[],
  taken: Iterable<string> = [],
): string[] {
  const used = new Set<string>();
  for (const name of taken) used.add(sameKey(name));
  return names.map((raw) => {
    const name = cleanName(raw);
    let out = name;
    for (let n = 2; used.has(sameKey(out)); n++) {
      const end = ` ${n}`;
      out = (tidyEnd(cut(name, MAX_NAME_BYTES - end.length)) || 'PDF') + end;
    }
    used.add(sameKey(out));
    return out;
  });
}

/** Names for `count` parts of the PDF called `name`, from `pattern`. */
export function partNames(
  pattern: string,
  parts: {
    name: string;
    count: number;
    titles?: readonly (string | undefined)[];
  },
  taken: Iterable<string> = [],
): string[] {
  // No save makes more parts than a plan holds.
  const count = Math.min(
    MAX_PLAN_PARTS,
    Math.max(0, Math.floor(parts.count) || 0),
  );
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    names.push(
      fillName(pattern, {
        name: parts.name,
        n: i + 1,
        count,
        title: parts.titles?.[i],
      }),
    );
  }
  return uniqueNames(names, taken);
}

const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

/** Names in the order Finder lists them: "Scan 2" before "Scan 10". */
export function naturalCompare(a: string, b: string): number {
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}
