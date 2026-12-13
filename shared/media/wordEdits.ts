// SPDX-License-Identifier: GPL-3.0-or-later
// Cut by Words' edits to a transcript, as its page holds them: the words
// struck out, the words put right where the engine misheard them, and the
// steps to undo and redo. Everything here is a pure function of the words
// and the edits, and never changes either: each edit gives back new edits,
// so the page can keep the old ones for Undo and draw from whichever it
// holds.
//
// The page plays the file skipping what is struck out (skipAt), and saves
// it by running the tool with the stretches to keep and the words put
// right (see ./cutWords.ts), worked out here as the tool will cut them.
//
// No Electron, Node or React imports: the app's pages use this.
import {
  keptRanges,
  MAX_WORD_TEXT,
  spaced,
  type TimedWord,
  type TimeRange,
} from '../text/words';
import { gapsOf } from './silences';

/** A run of words, by their places in the transcript, both ends in. */
export interface WordRange {
  from: number;
  to: number;
}

/** What one step changed from, so Undo can put it back. */
interface EditStep {
  struck: readonly WordRange[];
  fixes: ReadonlyMap<number, string>;
}

/** The edits made to a transcript. Never changed: every edit gives new
 *  edits back. */
export interface WordEdits {
  /** The words struck out: in order, apart, never touching. */
  readonly struck: readonly WordRange[];
  /** Words put right, by their place: the text to show and to subtitle. */
  readonly fixes: ReadonlyMap<number, string>;
  /** The steps Undo takes back, the last one last. */
  readonly undo: readonly EditStep[];
  /** The steps Redo makes again, the next one last. */
  readonly redo: readonly EditStep[];
}

/** The most steps kept to undo: the oldest go first. */
export const MAX_UNDO = 1000;

/** The most words put right in one transcript. */
export const MAX_FIXES = 10_000;

/** The most places a search finds at once. */
export const MAX_FOUND = 1000;

/** The longest search, in characters. */
export const MAX_FIND = 200;

/** Said where a word is put right as nothing. */
export const FIX_EMPTY = 'Type the word as it was said.';

/** Said where a word is put right as too much. */
export const FIX_LONG = 'That’s too long for one word.';

/** Said where too many words were put right. */
export const FIX_TOO_MANY = 'That’s as many words as can be put right.';

/** Edits with nothing struck out or put right, and nothing to undo. */
export function noEdits(): WordEdits {
  return { struck: [], fixes: new Map(), undo: [], redo: [] };
}

/** `edits` changed to `struck` and `fixes`, as one step Undo can take
 *  back; what Redo would have made again is gone. */
function step(
  edits: WordEdits,
  struck: readonly WordRange[],
  fixes: ReadonlyMap<number, string>,
): WordEdits {
  const undo = [...edits.undo, { struck: edits.struck, fixes: edits.fixes }];
  return {
    struck,
    fixes,
    undo: undo.length > MAX_UNDO ? undo.slice(undo.length - MAX_UNDO) : undo,
    redo: [],
  };
}

/** `from` and `to` as a run of words within `count`, in order; null
 *  where there are no words there. */
function runOf(count: number, from: number, to: number): WordRange | null {
  if (!Number.isInteger(from) || !Number.isInteger(to) || count <= 0) {
    return null;
  }
  const low = Math.max(0, Math.min(from, to));
  const high = Math.min(count - 1, Math.max(from, to));
  return low <= high ? { from: low, to: high } : null;
}

/** `ranges` with `run` added: joined where they touch or overlap. */
function added(ranges: readonly WordRange[], run: WordRange): WordRange[] {
  const out: WordRange[] = [];
  let from = run.from;
  let to = run.to;
  let placed = false;
  for (const range of ranges) {
    if (range.to + 1 < from) {
      out.push(range);
    } else if (range.from > to + 1) {
      if (!placed) {
        out.push({ from, to });
        placed = true;
      }
      out.push(range);
    } else {
      from = Math.min(from, range.from);
      to = Math.max(to, range.to);
    }
  }
  if (!placed) out.push({ from, to });
  return out;
}

/** `ranges` with `run` taken out of them. */
function removed(ranges: readonly WordRange[], run: WordRange): WordRange[] {
  const out: WordRange[] = [];
  for (const range of ranges) {
    if (range.to < run.from || range.from > run.to) {
      out.push(range);
      continue;
    }
    if (range.from < run.from) out.push({ from: range.from, to: run.from - 1 });
    if (range.to > run.to) out.push({ from: run.to + 1, to: range.to });
  }
  return out;
}

/** How many of the words in `run` are struck out. */
function struckIn(ranges: readonly WordRange[], run: WordRange): number {
  let count = 0;
  for (const range of ranges) {
    const from = Math.max(range.from, run.from);
    const to = Math.min(range.to, run.to);
    if (to >= from) count += to - from + 1;
  }
  return count;
}

/** Whether the word at `index` is struck out. */
export function isStruck(edits: WordEdits, index: number): boolean {
  let low = 0;
  let high = edits.struck.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const range = edits.struck[middle];
    if (index < range.from) high = middle - 1;
    else if (index > range.to) low = middle + 1;
    else return true;
  }
  return false;
}

/** Every word struck out, by its place, in order. */
export function* struckWords(edits: WordEdits): Generator<number> {
  for (const range of edits.struck) {
    for (let index = range.from; index <= range.to; index++) yield index;
  }
}

/** How many words are struck out. */
export const struckCount = (edits: WordEdits) =>
  edits.struck.reduce((sum, range) => sum + range.to - range.from + 1, 0);

/**
 * The words from `from` to `to` (in either order) of a transcript of
 * `count` words struck out, as one step: what Delete does to the words
 * chosen. The same edits where they are all struck out already.
 */
export function strikeWords(
  edits: WordEdits,
  count: number,
  from: number,
  to: number,
): WordEdits {
  const run = runOf(count, from, to);
  if (!run || struckIn(edits.struck, run) === run.to - run.from + 1) {
    return edits;
  }
  return step(edits, added(edits.struck, run), edits.fixes);
}

/** The words from `from` to `to` put back, as one step; the same edits
 *  where none of them is struck out. */
export function restoreWords(
  edits: WordEdits,
  count: number,
  from: number,
  to: number,
): WordEdits {
  const run = runOf(count, from, to);
  if (!run || struckIn(edits.struck, run) === 0) return edits;
  return step(edits, removed(edits.struck, run), edits.fixes);
}

/** Every word struck out put back, as one step that Undo takes back:
 *  Restore All. Words put right stay put right. */
export function restoreAll(edits: WordEdits): WordEdits {
  if (edits.struck.length === 0) return edits;
  return step(edits, [], edits.fixes);
}

/** A word as it can be put right: on one line, without control
 *  characters, trimmed. */
const cleanFix = (text: string) =>
  text
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();

/** Why `text` can't put a word right, or null where it can. */
export function fixProblem(text: string): string | null {
  const clean = cleanFix(text);
  if (!/[\p{L}\p{N}]/u.test(clean)) return FIX_EMPTY;
  if (clean.length > MAX_WORD_TEXT) return FIX_LONG;
  return null;
}

/**
 * The word at `index` of `words` put right as `text`, as one step: what
 * the engine misheard, as it was said. Put back as it was heard where
 * `text` is the same as the engine's. The same edits where `text` can't
 * put a word right (see fixProblem), there is no such word, nothing
 * changes, or as many words are put right as can be.
 */
export function fixWord(
  edits: WordEdits,
  words: readonly TimedWord[],
  index: number,
  text: string,
): WordEdits {
  if (!Number.isInteger(index) || index < 0 || index >= words.length) {
    return edits;
  }
  if (fixProblem(text) !== null) return edits;
  const clean = cleanFix(text);
  const fixes = new Map(edits.fixes);
  if (clean === words[index].text) fixes.delete(index);
  else fixes.set(index, clean);
  if (fixes.get(index) === edits.fixes.get(index)) return edits;
  if (fixes.size > MAX_FIXES && !edits.fixes.has(index)) return edits;
  return step(edits, edits.struck, fixes);
}

/** Whether there is a step to undo. */
export const canUndo = (edits: WordEdits) => edits.undo.length > 0;

/** Whether there is a step to make again. */
export const canRedo = (edits: WordEdits) => edits.redo.length > 0;

/** The last step taken back; the same edits where there is none. */
export function undoEdit(edits: WordEdits): WordEdits {
  const last = edits.undo.at(-1);
  if (!last) return edits;
  return {
    struck: last.struck,
    fixes: last.fixes,
    undo: edits.undo.slice(0, -1),
    redo: [...edits.redo, { struck: edits.struck, fixes: edits.fixes }],
  };
}

/** The last step taken back made again; the same edits where there is
 *  none. */
export function redoEdit(edits: WordEdits): WordEdits {
  const next = edits.redo.at(-1);
  if (!next) return edits;
  return {
    struck: next.struck,
    fixes: next.fixes,
    undo: [...edits.undo, { struck: edits.struck, fixes: edits.fixes }],
    redo: edits.redo.slice(0, -1),
  };
}

/** The word at `index` as the page shows it: put right, or as heard. */
export const wordText = (
  words: readonly TimedWord[],
  edits: WordEdits,
  index: number,
) => edits.fixes.get(index) ?? words[index]?.text ?? '';

/** The words with those put right as they were said. */
export function fixedWords(
  words: readonly TimedWord[],
  fixes: ReadonlyMap<number, string>,
): TimedWord[] {
  return words.map((word, index) => {
    const fix = fixes.get(index);
    return fix === undefined ? word : { ...word, text: fix };
  });
}

/**
 * The stretches of the file to keep, `duration` seconds long, once the
 * words struck out are cut: what the page plays and what the tool is given
 * to cut. Worked out by the same function Cut Silences cuts "um" and "uh"
 * with; the tool moves each cut to the quietest moment near it.
 */
export function spansToKeep(
  words: readonly TimedWord[],
  edits: WordEdits,
  duration: number,
): TimeRange[] {
  return keptRanges(words, struckWords(edits), duration);
}

/** The stretches the page skips as it plays: what lies between those it
 *  keeps. */
export const spansToSkip = (
  kept: readonly TimeRange[],
  duration: number,
): TimeRange[] => gapsOf(kept, duration);

/**
 * Where playing at `seconds` goes on from: `seconds` itself where it is
 * kept, else where the next kept stretch starts, or null where nothing is
 * kept after it, so playing stops. The page asks this as it plays, so what
 * is struck out is never heard.
 */
export function skipAt(
  kept: readonly TimeRange[],
  seconds: number,
): number | null {
  let low = 0;
  let high = kept.length - 1;
  // The first stretch that ends after `seconds`.
  let found = kept.length;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (kept[middle].end > seconds) {
      found = middle;
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  const range = kept[found];
  if (!range) return null;
  return seconds >= range.start ? seconds : range.start;
}

/** A word as it is matched in a search: in small letters, without
 *  accents or punctuation. */
export function findForm(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * Where `query` was said in the words as the page shows them (put right
 * where they were), as runs of words in order, at most MAX_FOUND: Find.
 * Accents, capitals and punctuation don't matter, and the last word typed
 * may be the start of a word. In languages written without spaces it is
 * found inside the words, letter by letter. None for an empty query.
 */
export function findWords(
  words: readonly TimedWord[],
  edits: WordEdits,
  query: string,
  language: string,
): WordRange[] {
  const found: WordRange[] = [];
  if (query.length > MAX_FIND) return found;
  const forms = words.map((_, index) =>
    findForm(wordText(words, edits, index)),
  );
  if (!spaced(language)) {
    const wanted = findForm(query);
    if (!wanted) return found;
    // The text as one, and which word each letter is of.
    const owner: number[] = [];
    let text = '';
    forms.forEach((form, index) => {
      text += form;
      for (let at = 0; at < form.length; at++) owner.push(index);
    });
    let at = text.indexOf(wanted);
    while (at >= 0 && found.length < MAX_FOUND) {
      found.push({ from: owner[at], to: owner[at + wanted.length - 1] });
      at = text.indexOf(wanted, at + wanted.length);
    }
    return found;
  }
  const wanted = query.split(/\s+/u).map(findForm).filter(Boolean);
  if (wanted.length === 0) return found;
  let index = 0;
  while (index + wanted.length <= words.length && found.length < MAX_FOUND) {
    let matches = true;
    for (let at = 0; at < wanted.length; at++) {
      const form = forms[index + at];
      const last = at === wanted.length - 1;
      if (last ? !form.startsWith(wanted[at]) : form !== wanted[at]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      found.push({ from: index, to: index + wanted.length - 1 });
      index += wanted.length;
    } else {
      index += 1;
    }
  }
  return found;
}
