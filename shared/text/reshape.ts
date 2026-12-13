// SPDX-License-Identifier: GPL-3.0-or-later
// Reshape: small changes to a piece of text, each a pure function, run on
// this Mac with no model: capitals, lines, JSON, encodings, and pulling
// out links or email addresses. What one can't do to a text (JSON that
// isn't, Base64 that isn't text) is said, never guessed at. No Electron,
// Node or React imports: the launcher's service, its pages and the unit
// tests all load it, and it needs nothing but what JavaScript has.

/** The longest text reshaped: as much as clipboard history keeps. */
export const MAX_RESHAPE_TEXT = 1_000_000;
/** The longest result, as some make a text longer (Base64, numbering). */
export const MAX_RESHAPED = 4_000_000;

/** What came of one: the new text, or why there is none. */
export type Reshaped = { text: string } | { problem: string };

/** One way to reshape a text. */
export interface Reshape {
  id: ReshapeId;
  title: string;
  /** Other words it is found by. */
  keywords: readonly string[];
}

export const RESHAPES = [
  { id: 'upper', title: 'UPPERCASE', keywords: ['capitals', 'caps'] },
  { id: 'lower', title: 'lowercase', keywords: ['small letters'] },
  { id: 'title', title: 'Title Case', keywords: ['capitalise', 'heading'] },
  {
    id: 'sentence',
    title: 'Sentence case',
    keywords: ['capitalise', 'first letter'],
  },
  { id: 'trim', title: 'Trim Spaces', keywords: ['whitespace', 'strip'] },
  {
    id: 'join-lines',
    title: 'Join Lines',
    keywords: ['one line', 'unwrap', 'line breaks'],
  },
  {
    id: 'remove-blank-lines',
    title: 'Remove Blank Lines',
    keywords: ['empty lines', 'delete'],
  },
  { id: 'sort-lines', title: 'Sort Lines', keywords: ['order', 'a to z'] },
  {
    id: 'unique-lines',
    title: 'Remove Repeated Lines',
    keywords: ['duplicates', 'unique', 'dedupe'],
  },
  {
    id: 'number-lines',
    title: 'Number Lines',
    keywords: ['list', 'count', '1 2 3'],
  },
  { id: 'json-tidy', title: 'Tidy JSON', keywords: ['format', 'pretty'] },
  {
    id: 'json-compact',
    title: 'Compact JSON',
    keywords: ['minify', 'one line'],
  },
  {
    id: 'url-encode',
    title: 'Encode for a Link',
    keywords: ['url', 'percent', 'escape'],
  },
  {
    id: 'url-decode',
    title: 'Decode from a Link',
    keywords: ['url', 'percent', 'unescape'],
  },
  { id: 'base64-encode', title: 'Encode Base64', keywords: ['base 64'] },
  { id: 'base64-decode', title: 'Decode Base64', keywords: ['base 64'] },
  {
    id: 'extract-links',
    title: 'Pull Out Links',
    keywords: ['urls', 'extract', 'web addresses'],
  },
  {
    id: 'extract-emails',
    title: 'Pull Out Email Addresses',
    keywords: ['extract', 'mail', 'addresses'],
  },
  {
    id: 'count-words',
    title: 'Count Words',
    keywords: ['characters', 'lines', 'length', 'statistics'],
  },
] as const satisfies readonly {
  id: string;
  title: string;
  keywords: readonly string[];
}[];

export type ReshapeId = (typeof RESHAPES)[number]['id'];

export const isReshapeId = (value: unknown): value is ReshapeId =>
  RESHAPES.some(({ id }) => id === value);

// ---- Lines

/** A text's lines, and how it ends them: Windows' way if it uses that. */
function linesOf(text: string): { lines: string[]; eol: string } {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  // A last line break ends the last line; it isn't a blank line of its own.
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return { lines, eol };
}

/** Lines put back as they were ended, with the last line break if the text
 *  had one. */
function joined(lines: readonly string[], eol: string, text: string): string {
  const ended = /\r?\n$/.test(text);
  return lines.join(eol) + (ended && lines.length > 0 ? eol : '');
}

const isBlank = (line: string) => line.trim() === '';

// ---- Capitals

/** A language tag JavaScript takes, or none: "tr" for Turkish capitals. */
function localeOf(locale: string | undefined): string | undefined {
  if (!locale) return undefined;
  try {
    return Intl.getCanonicalLocales(locale)[0];
  } catch {
    return undefined;
  }
}

/** A word: letters and digits with the marks on them, and apostrophes
 *  inside it, in any script. */
const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}'’]*/gu;

/** A word with its first letter a capital and the rest small. */
function capitalised(word: string, locale: string | undefined): string {
  const first = String.fromCodePoint(word.codePointAt(0) ?? 0);
  return (
    first.toLocaleUpperCase(locale) +
    word.slice(first.length).toLocaleLowerCase(locale)
  );
}

function titleCase(text: string, locale: string | undefined): string {
  return text.replace(WORD, (word) => capitalised(word, locale));
}

/** Small letters, but for the first of each sentence. */
/**
 * Small letters, but for the first of each sentence: at the start, after a
 * full stop, question or exclamation mark and a space, and at the start of
 * a line. Read once, a character at a time, so no text takes long.
 */
function sentenceCase(text: string, locale: string | undefined): string {
  const out: string[] = [];
  let start = true;
  let stopped = false;
  for (const char of text.toLocaleLowerCase(locale)) {
    if (start && SMALL_LETTER.test(char)) {
      out.push(char.toLocaleUpperCase(locale));
      start = false;
      continue;
    }
    out.push(char);
    if (char === '\n') start = true;
    else if (/\s/.test(char)) {
      if (stopped) start = true;
    } else {
      start = false;
      stopped = STOPS.has(char);
    }
  }
  return out.join('');
}

const SMALL_LETTER = /^\p{Ll}$/u;
/** What ends a sentence, Devanagari's full stop too. */
const STOPS = new Set(['.', '!', '?', '।']);

// ---- JSON

/**
 * JSON written again with `indent` spaces, or none on one line. It is
 * checked to be JSON first, then rewritten piece by piece rather than read
 * into values, so numbers too long for JavaScript, keys given twice and the
 * order of keys stay as they were.
 */
function reindentJson(text: string, indent: number): Reshaped {
  try {
    JSON.parse(text);
  } catch {
    return { problem: 'This isn’t JSON.' };
  }
  const out: string[] = [];
  let depth = 0;
  const newline = () => {
    if (indent > 0) out.push('\n', ' '.repeat(depth * indent));
  };
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (char === '"') {
      let end = at + 1;
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      out.push(text.slice(at, end + 1));
      at = end;
    } else if (char === '{' || char === '[') {
      // An empty object or list stays on its line.
      let next = at + 1;
      while (/\s/.test(text[next] ?? '')) next += 1;
      if (text[next] === (char === '{' ? '}' : ']')) {
        out.push(char, text[next]);
        at = next;
        continue;
      }
      depth += 1;
      out.push(char);
      newline();
    } else if (char === '}' || char === ']') {
      depth -= 1;
      newline();
      out.push(char);
    } else if (char === ',') {
      out.push(',');
      newline();
    } else if (char === ':') {
      out.push(indent > 0 ? ': ' : ':');
    } else if (!/\s/.test(char)) {
      out.push(char);
    }
  }
  return { text: out.join('') };
}

// ---- Encodings

/** Base64 of the text's UTF-8 bytes. */
function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const parts: string[] = [];
  // In pieces: one call with a megabyte of arguments is too many.
  for (let at = 0; at < bytes.length; at += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(at, at + 0x8000)));
  }
  return btoa(parts.join(''));
}

/** The text Base64 stands for, whichever alphabet it is in, with or
 *  without its padding and line breaks; a problem if it isn't Base64 of
 *  text. */
function fromBase64(text: string): Reshaped {
  const plain = text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const problem = { problem: 'This isn’t Base64 of text.' };
  if (!plain || !/^[A-Za-z0-9+/]+={0,2}$/.test(plain)) return problem;
  const padded = plain.replace(/=+$/, '');
  if (padded.length % 4 === 1) return problem;
  try {
    const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return problem;
  }
}

function fromLink(text: string): Reshaped {
  try {
    return { text: decodeURIComponent(text.replace(/\+/g, ' ')) };
  } catch {
    return { problem: 'This isn’t encoded for a link.' };
  }
}

// ---- Pulling out

/** Web links as people paste them: up to a space or a quote, without the
 *  full stop or bracket a sentence put after one. */
const LINK = /\bhttps?:\/\/[^\s<>"'`]+/giu;
/** What a sentence puts after a link, which isn't part of it. */
const AFTER_LINK = new Set('.,;:!?\'’"”');
const BRACKETS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/** A link without what the sentence put after it: punctuation, and a
 *  closing bracket the link didn't open. One pass from the end, so a link
 *  of a thousand brackets is quick. */
function tidyLinkEnd(link: string): string {
  const count = new Map<string, number>();
  for (const char of link) count.set(char, (count.get(char) ?? 0) + 1);
  let end = link.length;
  while (end > 0) {
    const char = link[end - 1];
    const open = BRACKETS[char];
    if (AFTER_LINK.has(char)) {
      end -= 1;
    } else if (
      open !== undefined &&
      (count.get(char) ?? 0) > (count.get(open) ?? 0)
    ) {
      count.set(char, (count.get(char) ?? 0) - 1);
      end -= 1;
    } else {
      break;
    }
  }
  return link.slice(0, end);
}

/** The parts of an email address, each matched only in a short stretch
 *  either side of an @, so a megabyte with no address in it is quick. */
const LOCAL = /[\p{L}\p{M}\p{N}._%+-]{1,64}$/u;
const DOMAIN =
  /^[\p{L}\p{M}\p{N}-]+(?:\.[\p{L}\p{M}\p{N}-]+)*\.\p{L}[\p{L}\p{M}]+/u;
/** The longest part of an address on either side, as mail allows. */
const MOST_LOCAL = 64;
const MOST_DOMAIN = 255;

function* emailsIn(text: string): Generator<string> {
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    const local = LOCAL.exec(text.slice(Math.max(0, at - MOST_LOCAL), at));
    const domain = DOMAIN.exec(text.slice(at + 1, at + 1 + MOST_DOMAIN));
    if (local && domain) {
      yield `${local[0].replace(/^\.+/, '')}@${domain[0]}`;
    }
  }
}

/** Each found once, in the order first found, a line each. */
const listed = (found: Iterable<string>, eol: string, none: string) => {
  const once = [...new Set(found)];
  return once.length > 0 ? { text: once.join(eol) } : { problem: none };
};

// ---- Counting

function countWords(text: string, locale: string | undefined): string {
  let words = 0;
  for (const piece of new Intl.Segmenter(locale, {
    granularity: 'word',
  }).segment(text)) {
    if (piece.isWordLike) words += 1;
  }
  let characters = 0;
  // As people count them: a flag or an accented letter is one.
  for (const _ of new Intl.Segmenter(locale, {
    granularity: 'grapheme',
  }).segment(text)) {
    characters += 1;
  }
  const lines = text === '' ? 0 : linesOf(text).lines.length;
  const write = (count: number, one: string, many: string) =>
    `${count.toLocaleString('en-GB')} ${count === 1 ? one : many}`;
  return [
    write(words, 'word', 'words'),
    write(characters, 'character', 'characters'),
    write(lines, 'line', 'lines'),
  ].join(', ');
}

// ---- All of them

/**
 * Reshapes `text` one way. `locale` is the language its capitals follow
 * (Turkish has a dotted capital I) and lines are sorted in; the Mac's,
 * where none is given.
 */
export function reshape(
  id: ReshapeId,
  text: string,
  locale?: string,
): Reshaped {
  if (text.length > MAX_RESHAPE_TEXT) {
    return {
      problem: `This is too long to reshape: ${MAX_RESHAPE_TEXT.toLocaleString('en-GB')} characters at most.`,
    };
  }
  const language = localeOf(locale);
  const result = reshapeNow(id, text, language);
  if ('text' in result && result.text.length > MAX_RESHAPED) {
    return { problem: 'This would be too long once reshaped.' };
  }
  return result;
}

function reshapeNow(
  id: ReshapeId,
  text: string,
  locale: string | undefined,
): Reshaped {
  const { lines, eol } = linesOf(text);
  switch (id) {
    case 'upper':
      return { text: text.toLocaleUpperCase(locale) };
    case 'lower':
      return { text: text.toLocaleLowerCase(locale) };
    case 'title':
      return { text: titleCase(text, locale) };
    case 'sentence':
      return { text: sentenceCase(text, locale) };
    case 'trim': {
      const trimmed = lines.map((line) => line.trim());
      const first = trimmed.findIndex((line) => line !== '');
      if (first === -1) return { text: '' };
      const last = trimmed.findLastIndex((line) => line !== '');
      return { text: trimmed.slice(first, last + 1).join(eol) };
    }
    case 'join-lines':
      return {
        text: lines
          .map((line) => line.trim())
          .filter((line) => line !== '')
          .join(' '),
      };
    case 'remove-blank-lines':
      return {
        text: joined(
          lines.filter((line) => !isBlank(line)),
          eol,
          text,
        ),
      };
    case 'sort-lines': {
      const collator = new Intl.Collator(locale, { numeric: true });
      return { text: joined([...lines].sort(collator.compare), eol, text) };
    }
    case 'unique-lines':
      return { text: joined([...new Set(lines)], eol, text) };
    case 'number-lines': {
      let number = 0;
      const numbered = lines.map((line) =>
        isBlank(line) ? line : `${(number += 1)}. ${line}`,
      );
      return { text: joined(numbered, eol, text) };
    }
    case 'json-tidy':
      return reindentJson(text, 2);
    case 'json-compact':
      return reindentJson(text, 0);
    case 'url-encode':
      return { text: encodeURIComponent(text) };
    case 'url-decode':
      return fromLink(text);
    case 'base64-encode':
      return { text: toBase64(text) };
    case 'base64-decode':
      return fromBase64(text);
    case 'extract-links':
      return listed(
        Array.from(text.matchAll(LINK), ([link]) => tidyLinkEnd(link)),
        eol,
        'There are no links in this.',
      );
    case 'extract-emails':
      return listed(
        emailsIn(text),
        eol,
        'There are no email addresses in this.',
      );
    case 'count-words':
      return { text: countWords(text, locale) };
  }
}

/** The reshapes, those used last first (at most three, newest first), then
 *  the rest in their usual order. */
export function reshapeOrder(used: readonly string[]): Reshape[] {
  const recent = [...new Set(used)]
    .filter(isReshapeId)
    .slice(0, RECENT_RESHAPES)
    .map((id) => RESHAPES.find((one) => one.id === id)!);
  return [...recent, ...RESHAPES.filter((one) => !recent.includes(one))];
}

/** How many used last come first. */
export const RECENT_RESHAPES = 3;

/** Those used last, with `id` now the newest; kept to a few, and only ones
 *  there are. */
export function usedReshape(used: unknown, id: ReshapeId): ReshapeId[] {
  return [id, ...readUsedReshapes(used).filter((one) => one !== id)].slice(
    0,
    RECENT_RESHAPES,
  );
}

/** Those used last, as read from disk, made safe to use. */
export function readUsedReshapes(read: unknown): ReshapeId[] {
  if (!Array.isArray(read)) return [];
  return [...new Set(read.filter(isReshapeId))].slice(0, RECENT_RESHAPES);
}
