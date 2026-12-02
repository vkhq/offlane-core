// What redacting a PDF decides: which words a marked place takes with it,
// what each of them is looked for as elsewhere in the file, how it is found
// and taken out of a piece of text, and what the person is told.
//
// A word is taken whole: if any part of it is under a mark, all of it goes,
// so no part of a name is left to be read beside the box. Off the pages, in
// the title, bookmarks, notes, field values and every other piece of text a
// PDF holds, each such word is taken out wherever it is found, whole words
// only, in any case.
//
// No Electron, Node, React or engine imports, so the page, the worker and
// the unit tests all load it.
import type { Box } from './jobs';

// Words the screen and the job say.

/** The job's note once the new file was opened again and read through. */
export const REDACT_CHECKED =
  'Checked: none of the redacted words can be found in the new file.';
/** Added to the note: a word is gone, but the room it took is not. */
export const SPACING_HINTS =
  'Words are removed whole, but the space they took is kept, so their length could still be guessed.';
/** Added to the note when attached files held a redacted word. */
export const attachmentsRemoved = (count: number) =>
  count === 1
    ? 'An attached file held a redacted word, so it was removed.'
    : `${count} attached files held redacted words, so they were removed.`;
/** Said when the new file still has something that was to be removed. */
export const NOT_REDACTED =
  'Something marked could still be found in the new PDF, so it wasn’t kept. Nothing was saved.';

// Where marks are.

/** Whether two boxes share some room: boxes that only touch don't. */
export function overlaps(a: Box, b: Box): boolean {
  return (
    a[0] < b[0] + b[2] &&
    b[0] < a[0] + a[2] &&
    a[1] < b[1] + b[3] &&
    b[1] < a[1] + a[3]
  );
}

/** Whether any of `boxes` shares room with any of `marks`. */
export const underAny = (boxes: readonly Box[], marks: readonly Box[]) =>
  boxes.some((box) => marks.some((mark) => overlaps(box, mark)));

/** A word on a page as redacting reads it: its text, the box of each of its
 *  characters, and whether a hyphen at its line's end only breaks it. */
export interface MarkedWord {
  text: string;
  box: Box;
  chars: readonly { box: Box }[];
  hyphen: boolean;
}

/** What marks on a page take with them. */
export interface Taken {
  /** The place of every word taken, by its place in the list given. */
  words: number[];
  /** Each word taken, whole: one broken over two lines by a hyphen is
   *  joined again, without the hyphen. */
  texts: string[];
}

/**
 * The words that `marks` take: each with any character under one of them,
 * and with it the other half of a word broken by a hyphen at a line's end,
 * so a word goes whole even when only a part of it was marked.
 */
export function wordsTaken(
  words: readonly MarkedWord[],
  marks: readonly Box[],
): Taken {
  const taken = new Set<number>();
  words.forEach((word, i) => {
    if (!underAny([word.box], marks)) return;
    if (
      !underAny(
        word.chars.map((one) => one.box),
        marks,
      )
    )
      return;
    taken.add(i);
    // A word broken by a hyphen is one word in two parts.
    if (word.hyphen && i + 1 < words.length) taken.add(i + 1);
    if (i > 0 && words[i - 1].hyphen) taken.add(i - 1);
  });
  const indices = [...taken].sort((a, b) => a - b);
  const texts: string[] = [];
  for (const i of indices) {
    // The second half of a broken word was joined to its first.
    if (i > 0 && words[i - 1].hyphen && taken.has(i - 1)) continue;
    const word = words[i];
    texts.push(
      word.hyphen && i + 1 < words.length
        ? word.text.slice(0, -1) + words[i + 1].text
        : word.text,
    );
  }
  return { words: indices, texts };
}

// What is looked for.

/** The longest a word looked for may be. */
export const MAX_TERM = 200;

/** Letters and numbers: what a word is made of, and what ends one when it
 *  isn't there. */
const WORDLIKE = /[\p{L}\p{N}]/u;

/**
 * A word on a page as it is looked for in the rest of the file: composed,
 * without the punctuation and symbols around it ("Zanzibar." is looked for
 * as "Zanzibar", while "a@b.com" keeps its own), and null for one with
 * fewer than two letters or numbers, which would take far too much with it
 * from everywhere else.
 */
export function termOf(word: string): string | null {
  const term = word
    .normalize('NFC')
    .replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '');
  if (term.length > MAX_TERM) return null;
  let wordlike = 0;
  for (const c of term) if (WORDLIKE.test(c)) wordlike += 1;
  return wordlike >= 2 ? term : null;
}

/** The words looked for, from the words taken: each once, whatever its
 *  case. */
export function termsOf(texts: readonly string[]): string[] {
  const terms = new Map<string, string>();
  for (const text of texts) {
    const term = termOf(text);
    if (term !== null && !terms.has(keyOf(term))) terms.set(keyOf(term), term);
  }
  return [...terms.values()];
}

/** How a word found is counted, whatever its case. */
export const keyOf = (term: string) => term.normalize('NFC').toLowerCase();

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

/**
 * What finds any of `terms` in a piece of text: as whole words only, so
 * "art" is never found in "Smart", and in any case. Null when there is
 * nothing to look for. The longest are tried first, so one word that is
 * the start of another never leaves the rest of it behind.
 */
export function termPattern(terms: readonly string[]): RegExp | null {
  if (terms.length === 0) return null;
  const sorted = [...terms].sort((a, b) => b.length - a.length);
  return new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${sorted.map(escaped).join('|')})(?![\\p{L}\\p{N}])`,
    'giu',
  );
}

/** How many times `pattern` finds a word in `text`, by the word. */
export function countTerms(
  text: string,
  pattern: RegExp,
  into: Map<string, number> = new Map(),
): Map<string, number> {
  for (const found of text.normalize('NFC').matchAll(pattern)) {
    const key = keyOf(found[0]);
    into.set(key, (into.get(key) ?? 0) + 1);
  }
  return into;
}

/** Whether `pattern` finds a word in `text`. */
export function hasTerm(text: string, pattern: RegExp): boolean {
  pattern.lastIndex = 0;
  const found = pattern.test(text.normalize('NFC'));
  pattern.lastIndex = 0;
  return found;
}

/**
 * `text` with every word `pattern` finds taken out, and the spaces left
 * where one was made one again: a word between two spaces takes one with
 * it, and one before a full stop or comma takes the space before it.
 * Text where nothing is found is given back as it was.
 */
export function withoutTerms(text: string, pattern: RegExp): string {
  if (!hasTerm(text, pattern)) return text;
  const whole = text.normalize('NFC');
  let out = '';
  let from = 0;
  for (const found of whole.matchAll(pattern)) {
    const at = found.index;
    const end = at + found[0].length;
    let kept = whole.slice(from, at);
    const next = whole[end] ?? '';
    // The space before the word goes with it when what follows it is a
    // space, punctuation or nothing at all.
    if (/[ \t]$/.test(kept) && (next === '' || /[\s\p{P}]/u.test(next))) {
      kept = kept.replace(/[ \t]+$/, '');
    }
    out += kept;
    from = end;
  }
  out += whole.slice(from);
  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

/** The note a redacting job ends with. */
export function redactNote(attachments: number): string {
  return [
    REDACT_CHECKED,
    ...(attachments > 0 ? [attachmentsRemoved(attachments)] : []),
    SPACING_HINTS,
  ].join(' ');
}

// Words a page's drawing gives in place of its letters.

/** The keys of marked content that give words for what is drawn: what is
 *  read out or copied instead, a description, and a word in full. */
const SPOKEN_KEYS = new Set(['ActualText', 'Alt', 'E']);

const isSpace = (c: string) => /[\0\t\n\f\r ]/.test(c);
const isDelimiter = (c: string) => /[()<>[\]{}/%]/.test(c);

/** Where a literal string that opens at `at` ends, past its closing
 *  bracket, and its bytes, one character each. */
function literalAt(content: string, at: number): [end: number, bytes: string] {
  let depth = 0;
  let bytes = '';
  let i = at;
  while (i < content.length) {
    const c = content[i];
    if (c === '\\') {
      const next = content[i + 1] ?? '';
      const escapes: Record<string, string> = {
        n: '\n',
        r: '\r',
        t: '\t',
        b: '\b',
        f: '\f',
        '(': '(',
        ')': ')',
        '\\': '\\',
      };
      if (next in escapes) {
        bytes += escapes[next];
        i += 2;
      } else if (/[0-7]/.test(next)) {
        const digits = /^[0-7]{1,3}/.exec(content.slice(i + 1, i + 4))![0];
        bytes += String.fromCharCode(Number.parseInt(digits, 8) & 0xff);
        i += 1 + digits.length;
      } else if (next === '\r' || next === '\n') {
        // A line that goes on: neither the backslash nor the end is kept.
        i += next === '\r' && content[i + 2] === '\n' ? 3 : 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (c === '(') {
      depth += 1;
      if (depth > 1) bytes += c;
    } else if (c === ')') {
      depth -= 1;
      if (depth === 0) return [i + 1, bytes];
      bytes += c;
    } else {
      bytes += c;
    }
    i += 1;
  }
  return [content.length, bytes];
}

/** Where a hex string that opens at `at` ends, past its `>`, and its
 *  bytes, one character each. */
function hexAt(content: string, at: number): [end: number, bytes: string] {
  const close = content.indexOf('>', at);
  const end = close < 0 ? content.length : close + 1;
  let digits = content.slice(at + 1, close < 0 ? end : close);
  digits = digits.replace(/[^0-9A-Fa-f]/g, '');
  if (digits.length % 2 === 1) digits += '0';
  let bytes = '';
  for (let i = 0; i < digits.length; i += 2) {
    bytes += String.fromCharCode(Number.parseInt(digits.slice(i, i + 2), 16));
  }
  return [end, bytes];
}

/** A PDF text string's bytes, one character each, as text: UTF-16 or
 *  UTF-8 if they say so, else one character a byte. */
function textOfBytes(bytes: string): string {
  const raw = Uint8Array.from(bytes, (c) => c.charCodeAt(0));
  if (raw[0] === 0xfe && raw[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(raw.subarray(2));
  }
  if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(raw.subarray(3));
  }
  return bytes;
}

/** Text as a PDF hex string in UTF-16, as any text can be written. */
function hexOfText(text: string): string {
  let hex = '<FEFF';
  for (let i = 0; i < text.length; i++) {
    hex += text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  }
  return `${hex}>`;
}

/**
 * A page's drawing, one character a byte, with every word `pattern` finds
 * taken out of the words its marked content gives in place of its letters
 * (`/ActualText`, `/Alt`, `/E`), which redacting the letters leaves in it.
 * Null if there was nothing to take out. Strings that are drawn, comments
 * and pictures written into the drawing are stepped over, never read as
 * keys.
 */
export function withoutSpokenTerms(
  content: string,
  pattern: RegExp,
): string | null {
  let out = '';
  let from = 0;
  let changed = false;
  let lastName = '';
  let i = 0;
  while (i < content.length) {
    const c = content[i];
    if (c === '%') {
      const end = content.slice(i).search(/[\r\n]/);
      i = end < 0 ? content.length : i + end;
      continue;
    }
    if (c === '(' || (c === '<' && content[i + 1] !== '<')) {
      const [end, bytes] =
        c === '(' ? literalAt(content, i) : hexAt(content, i);
      if (SPOKEN_KEYS.has(lastName)) {
        const text = textOfBytes(bytes);
        const clean = withoutTerms(text, pattern);
        if (clean !== text) {
          out += content.slice(from, i) + hexOfText(clean);
          from = end;
          changed = true;
        }
      }
      lastName = '';
      i = end;
      continue;
    }
    if (c === '/') {
      let end = i + 1;
      while (
        end < content.length &&
        !isSpace(content[end]) &&
        !isDelimiter(content[end])
      ) {
        end += 1;
      }
      lastName = content.slice(i + 1, end);
      i = end;
      continue;
    }
    if (isSpace(c)) {
      i += 1;
      continue;
    }
    if (c === '<' || c === '>' || c === '[' || c === ']') {
      // A dictionary or list opens or closes; a key's value never starts
      // later than right after it.
      if (c !== '<' || content[i + 1] !== '<') lastName = '';
      i += c === '<' || (c === '>' && content[i + 1] === '>') ? 2 : 1;
      continue;
    }
    // A number or an operator.
    let end = i;
    while (
      end < content.length &&
      !isSpace(content[end]) &&
      !isDelimiter(content[end])
    ) {
      end += 1;
    }
    if (end === i) end = i + 1;
    const word = content.slice(i, end);
    lastName = '';
    i = end;
    if (word === 'ID') {
      // A picture written into the drawing: its bytes run to `EI`.
      const ends = /\sEI(?=[\0\t\n\f\r ]|$)/g;
      ends.lastIndex = i;
      const found = ends.exec(content);
      i = found ? found.index + found[0].length : content.length;
    }
  }
  return changed ? out + content.slice(from) : null;
}
