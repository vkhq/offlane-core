// SPDX-License-Identifier: GPL-3.0-or-later
// Words with times: each word a speech engine heard, with when it starts and
// ends, in seconds from the start of the file. They are kept beside a
// transcript in a small JSON file, so a recording can later be cut by its
// words without being heard again.
//
// Engines' word times are a little off: both start words early, by about
// 50 ms (Whisper, aligned) to 100 ms (macOS's), and a cut made at the time
// they give lands in the middle of sound. So every cut is moved to the
// quietest moment near it, from a little before to a little after, where it
// lands in near silence and closer to where the word is heard.
//
// Everything read here (an engine's answer, a file on disk) is untrusted: a
// word that doesn't read as one is passed over. No Electron, Node or React
// imports.

/** One word, and when it is heard, in seconds from the start. */
export interface TimedWord {
  text: string;
  start: number;
  end: number;
}

/** The words of one transcript, the language they are in, and the engine
 *  that heard them. */
export interface WordTimes {
  words: TimedWord[];
  language: string;
  engine: string;
}

/** A stretch of a file, in seconds from its start. */
export interface TimeRange {
  start: number;
  end: number;
}

/** How loud a file is along its length: one level from 0 up for each
 *  `1 / rate` seconds, from the start. */
export interface Loudness {
  rate: number;
  levels: ArrayLike<number>;
}

/** The most words kept for one transcript: far more than eight hours of
 *  speech holds. */
export const MAX_WORDS = 400_000;

/** The most characters of one word, its punctuation included. */
export const MAX_WORD_TEXT = 200;

/** The latest time a word may have, in seconds: past any file's length. */
const MAX_SECONDS = 1e7;

/** How a words file is named after its transcript: "Talk.txt" has its words
 *  in "Talk.words.json". */
export const WORDS_EXTENSION = '.words.json';

/** How far before an engine's time a cut may move, in seconds. */
export const SNAP_BEFORE = 0.05;
/** How far after an engine's time a cut may move, in seconds: engines
 *  start words early more often than late. */
export const SNAP_AFTER = 0.15;
/** How much sound is weighed at a time when looking for the quietest
 *  moment, in seconds. */
export const SNAP_STEP = 0.005;
/** A piece kept between two cuts shorter than this, in seconds, is cut
 *  too: it would only be heard as a click. */
export const MIN_KEPT = 0.02;

/** Below this share of how loud the words are, a moment is quiet. */
const QUIET_SHARE = 0.1;
/** The quiet that parts a word from a sound after it that the engine didn't
 *  name, in seconds, and the least such a sound lasts. */
const APART = 0.1;
const LEAST_SOUND = 0.05;
/** How late an engine may start a word that follows a pause, in seconds. */
const MOST_LATE = 0.3;
/** How far from the end of a pause a cut is kept, in seconds, so the first
 *  breath of the word after it is never clipped. */
const LEAD_IN = 0.02;

/** Languages written without spaces between words, where each piece an
 *  engine hears is a word of its own. */
const UNSPACED = new Set(['zh', 'yue', 'ja', 'th', 'lo', 'km', 'my', 'bo']);

/** The base of a language tag, in lower case: "zh-Hant-TW" is "zh". */
function base(language: string): string {
  return language.split(/[-_]/)[0].toLowerCase();
}

/** Whether `language` puts spaces between its words. */
export function spaced(language: string): boolean {
  return !UNSPACED.has(base(language));
}

/** Words as one line of text, with spaces between them only where the
 *  language uses them. */
export function wordsText(
  words: readonly TimedWord[],
  language: string,
): string {
  return words.map((word) => word.text).join(spaced(language) ? ' ' : '');
}

/** A word's text as it can be kept: on one line, without control
 *  characters, trimmed; empty where nothing is left. */
function cleanText(text: string): string {
  return text
    .replace(/\s+/gu, ' ')
    .replace(/\p{Cc}/gu, '')
    .trim();
}

/** Whether `text` holds a letter or a digit, so it is a word and not only
 *  punctuation. */
function hasWord(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/** A time as it can be kept, or null. */
function time(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_SECONDS
    ? value
    : null;
}

/**
 * Words as an engine gave them, made into words that can be kept: text
 * cleaned, punctuation on its own joined to the word before it, and times
 * that never go back (a word never starts before the one before it, nor
 * ends before it starts). Anything that isn't a word with times is passed
 * over; at most MAX_WORDS are kept.
 */
export function tidyWords(raw: readonly unknown[]): TimedWord[] {
  const words: TimedWord[] = [];
  for (const one of raw) {
    if (typeof one !== 'object' || one === null) continue;
    const { text, start, end } = one as Record<string, unknown>;
    if (typeof text !== 'string' || text.length > MAX_WORD_TEXT * 4) continue;
    let from = time(start);
    let to = time(end);
    if (from === null || to === null) continue;
    const clean = cleanText(text);
    if (!clean) continue;
    const last = words.at(-1);
    if (last) from = Math.max(from, last.start);
    to = Math.max(to, from);
    if (!hasWord(clean)) {
      // A full stop or a comma heard on its own belongs to the word it
      // follows; with no word before it, it isn't kept.
      if (last && last.text.length + clean.length <= MAX_WORD_TEXT) {
        last.text += clean;
        last.end = Math.max(last.end, to);
      }
      continue;
    }
    if (clean.length > MAX_WORD_TEXT) continue;
    if (words.length >= MAX_WORDS) break;
    words.push({ text: clean, start: from, end: to });
  }
  return words;
}

/** Moves every word `seconds` later, as words heard in a piece of a longer
 *  recording are placed where that piece starts. */
export function shiftWords(
  words: readonly TimedWord[],
  seconds: number,
): TimedWord[] {
  return words.map((word) => ({
    text: word.text,
    start: word.start + seconds,
    end: word.end + seconds,
  }));
}

/** The scripts each language is written in, where an engine may write it
 *  in another: those of India and around it above all. Languages written
 *  in Latin letters, or in more than one script, aren't checked. */
const SCRIPTS: Readonly<Record<string, RegExp>> = (() => {
  const of = (script: string) => new RegExp(`\\p{Script=${script}}`, 'u');
  const table: Record<string, RegExp> = {};
  const add = (script: string | RegExp, languages: string[]) => {
    const pattern = typeof script === 'string' ? of(script) : script;
    for (const language of languages) table[language] = pattern;
  };
  add('Devanagari', ['hi', 'mr', 'ne', 'sa']);
  add('Arabic', ['ar', 'ur', 'fa', 'ps', 'sd']);
  add('Bengali', ['bn', 'as']);
  add('Gurmukhi', ['pa']);
  add('Gujarati', ['gu']);
  add('Tamil', ['ta']);
  add('Telugu', ['te']);
  add('Kannada', ['kn']);
  add('Malayalam', ['ml']);
  add('Sinhala', ['si']);
  add('Thai', ['th']);
  add('Lao', ['lo']);
  add('Khmer', ['km']);
  add('Myanmar', ['my']);
  add('Tibetan', ['bo']);
  add('Georgian', ['ka']);
  add('Armenian', ['hy']);
  add('Hebrew', ['he', 'yi']);
  add('Greek', ['el']);
  add('Ethiopic', ['am']);
  add('Hangul', ['ko']);
  add('Cyrillic', ['ru', 'uk', 'be', 'bg', 'mk', 'kk', 'tg', 'ba', 'tt']);
  add(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u, ['ja']);
  add('Han', ['zh', 'yue']);
  return table;
})();

/** Fewer letters than this aren't enough to tell a script by. */
const SCRIPT_LETTERS = 4;

/**
 * Whether words said to be in `language` were written in another script,
 * as a small model can write Hindi in the letters of Urdu: then they can't
 * be matched with what the person reads, and a larger model should be
 * chosen. False where the language isn't checked, or there are too few
 * letters to tell.
 */
export function wrongScript(
  language: string,
  words: readonly TimedWord[],
): boolean {
  const script = SCRIPTS[base(language)];
  if (!script) return false;
  let letters = 0;
  let inScript = 0;
  for (const word of words) {
    for (const letter of word.text.match(/\p{L}/gu) ?? []) {
      letters += 1;
      if (script.test(letter)) inScript += 1;
    }
  }
  return letters >= SCRIPT_LETTERS && inScript * 2 < letters;
}

/** Said where an engine wrote the words in another script. */
export const WRONG_SCRIPT =
  'This engine wrote the words in another script. Choose a larger model under Engine.';

/** The words file kept beside transcript `name`: "Talk.txt" gives
 *  "Talk.words.json". */
export function wordsFileFor(name: string): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return `${stem}${WORDS_EXTENSION}`;
}

/** What a words file holds: WordTimes, and the version of its shape. */
export function wordTimesJson(times: WordTimes): string {
  return JSON.stringify({
    v: 1,
    language: times.language,
    engine: times.engine,
    words: times.words.map(({ text, start, end }) => ({
      text,
      // Kept to the millisecond: finer than any engine hears.
      start: Math.round(start * 1000) / 1000,
      end: Math.round(end * 1000) / 1000,
    })),
  });
}

/** The longest words file read, in characters. */
export const MAX_WORDS_FILE = 64 * 1024 * 1024;

/** A language tag or an engine id as it can be kept. */
function label(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length <= 64 &&
    /^[A-Za-z0-9_-]*$/.test(value)
    ? value
    : null;
}

/** A words file read back; null where it isn't one this version reads. */
export function readWordTimes(text: string): WordTimes | null {
  if (text.length > MAX_WORDS_FILE) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { v, words, language, engine } = parsed as Record<string, unknown>;
  const lang = label(language);
  const by = label(engine);
  if (v !== 1 || !Array.isArray(words) || lang === null || by === null) {
    return null;
  }
  return { words: tidyWords(words), language: lang, engine: by };
}

/**
 * The quietest moment near `at`, no earlier than `from` and no later than
 * `to`: the middle of the quietest stretch of SNAP_STEP there, the one
 * nearest `at` where two are as quiet. `at` itself where the loudness
 * doesn't reach that far.
 */
export function quietestNear(
  at: number,
  loudness: Loudness,
  from: number,
  to: number,
): number {
  const { rate, levels } = loudness;
  if (!(rate > 0) || !Number.isFinite(rate) || !(to >= from)) return at;
  const first = Math.max(0, Math.ceil(from * rate));
  const last = Math.min(levels.length - 1, Math.floor(to * rate - 1e-9));
  let best = -1;
  let bestLevel = Infinity;
  let bestDistance = Infinity;
  for (let index = first; index <= last; index++) {
    const level = levels[index];
    if (!Number.isFinite(level)) continue;
    const middle = (index + 0.5) / rate;
    const distance = Math.abs(middle - at);
    if (level < bestLevel || (level === bestLevel && distance < bestDistance)) {
      best = index;
      bestLevel = level;
      bestDistance = distance;
    }
  }
  if (best < 0) return at;
  return Math.min(to, Math.max(from, (best + 0.5) / rate));
}

/**
 * How loud 16-bit samples are, as one level (from 0 to 1, the root of the
 * mean square) for each SNAP_STEP of sound, for quietestNear.
 */
export function loudnessOf(samples: ArrayLike<number>, rate: number): Loudness {
  const size = Math.max(1, Math.round(rate * SNAP_STEP));
  const levels = new Float32Array(Math.ceil(samples.length / size));
  for (let index = 0; index < levels.length; index++) {
    const begin = index * size;
    const end = Math.min(samples.length, begin + size);
    let sum = 0;
    for (let at = begin; at < end; at++) {
      const value = samples[at] / 32768;
      sum += value * value;
    }
    levels[index] = Math.sqrt(sum / Math.max(1, end - begin));
  }
  return { rate: rate / size, levels };
}

/** How loud the words are, taken at the middle one: what a moment is
 *  weighed against to say it is quiet. */
function spokenLevel(words: readonly TimedWord[], loudness: Loudness): number {
  const heard: number[] = [];
  for (const { start, end } of words) {
    const level =
      loudness.levels[Math.floor(((start + end) / 2) * loudness.rate)];
    if (Number.isFinite(level)) heard.push(level);
  }
  heard.sort((a, b) => a - b);
  return heard[heard.length >> 1] ?? 0;
}

/**
 * Where a sound the engine didn't name starts between the word before a cut
 * (ending at `from`) and the cut (at `to`): an "um" some engines pass over
 * would otherwise be left behind on its own. It is only taken where quiet
 * parts it from the word before; with none, as over music, the cut stays at
 * `to`.
 */
function unnamedSound(
  loudness: Loudness,
  quiet: number,
  from: number,
  to: number,
): number {
  const { rate, levels } = loudness;
  const last = Math.min(levels.length, Math.floor(to * rate));
  let silent = 0;
  let parted = false;
  let sound = 0;
  for (let index = Math.max(0, Math.ceil(from * rate)); index < last; index++) {
    if (levels[index] > quiet) {
      silent = 0;
      if (!parted) continue;
      sound += 1;
      if (sound >= LEAST_SOUND * rate) return (index + 1 - sound) / rate;
    } else {
      sound = 0;
      silent += 1;
      if (silent >= APART * rate) parted = true;
    }
  }
  return to;
}

/**
 * The place for a cut to end at before a kept word that an engine starts at
 * `to`: in the pause the word follows, as close to `to` as that pause goes,
 * so a word the engine starts late keeps its first sounds. Only a pause
 * ending after `from` counts, which is past the start of the word cut
 * before it, and no more than MOST_LATE before `to`. Null where there is no
 * such pause, as in quick speech or over music.
 */
function pauseBefore(
  loudness: Loudness,
  quiet: number,
  from: number,
  to: number,
): number | null {
  const { rate, levels } = loudness;
  const isQuiet = (index: number) => levels[index] <= quiet;
  const earliest = Math.max(from, to - MOST_LATE);
  // Back from the word over any sound of its own, to where quiet ends.
  let end = Math.min(levels.length, Math.floor(to * rate));
  while (end > 0 && end / rate > earliest && !isQuiet(end - 1)) end -= 1;
  if (end <= 0 || end / rate <= earliest) return null;
  let start = end;
  while (start > 0 && isQuiet(start - 1)) start -= 1;
  // The quiet may go on past the engine's time, where it starts one early.
  while (end < levels.length && isQuiet(end)) end += 1;
  if (end - start < APART * rate) return null;
  return Math.max(start / rate, Math.min(to, end / rate - LEAD_IN));
}

/**
 * The stretches of a file to keep once the words at `deleted` (indexes into
 * `words`) are taken out: what the cuts in Cut Silences and Cut by Words
 * both come from.
 *
 * A run of deleted words is cut from where its first word starts to where
 * the next kept word starts, so the pause after a deleted word goes with
 * it and the pause before a kept word stays. A run at the start is cut
 * from the very start, and one at the end to the very end. With
 * `loudness`, each cut moves to the quietest moment from SNAP_BEFORE before
 * to SNAP_AFTER after the engine's time, never past the other end of its
 * own cut; before a kept word that follows a pause, it ends in that pause
 * instead, even where the engine starts the word late. Cuts that touch or overlap are joined, and a sliver shorter than
 * MIN_KEPT left between two is cut too. Deleting nothing keeps the whole
 * file; deleting everything keeps nothing.
 */
export function keptRanges(
  words: readonly TimedWord[],
  deleted: Iterable<number>,
  duration: number,
  loudness?: Loudness,
): TimeRange[] {
  const lastEnd = words.reduce((most, word) => Math.max(most, word.end), 0);
  const length = Number.isFinite(duration) && duration > 0 ? duration : lastEnd;
  if (!(length > 0)) return [];
  const gone = new Set<number>();
  for (const index of deleted) {
    if (Number.isInteger(index) && index >= 0 && index < words.length) {
      gone.add(index);
    }
  }
  if (gone.size === 0) return [{ start: 0, end: length }];

  // In the order they are heard; the engines give them so, but a file read
  // back may not.
  const order = words
    .map((word, index) => ({ word, index }))
    .sort((a, b) => a.word.start - b.word.start || a.index - b.index);
  const clamp = (value: number) => Math.min(length, Math.max(0, value));

  const quiet = loudness ? spokenLevel(words, loudness) * QUIET_SHARE : 0;
  const cuts: TimeRange[] = [];
  let at = 0;
  while (at < order.length) {
    if (!gone.has(order[at].index)) {
      at += 1;
      continue;
    }
    const first = at;
    while (at < order.length && gone.has(order[at].index)) at += 1;
    let rawFrom = first === 0 ? 0 : clamp(order[first].word.start);
    if (loudness && quiet > 0 && first > 0) {
      const before = clamp(order[first - 1].word.end);
      rawFrom = unnamedSound(loudness, quiet, before, rawFrom);
    }
    const rawTo = at < order.length ? clamp(order[at].word.start) : length;
    let from = rawFrom;
    let to = rawTo;
    if (loudness) {
      if (first > 0) {
        from = quietestNear(
          rawFrom,
          loudness,
          clamp(rawFrom - SNAP_BEFORE),
          Math.min(rawTo, clamp(rawFrom + SNAP_AFTER)),
        );
      }
      if (at < order.length) {
        const lastCut = order[at - 1].word;
        to =
          (quiet > 0
            ? pauseBefore(
                loudness,
                quiet,
                Math.max(from, lastCut.start + APART),
                rawTo,
              )
            : null) ??
          quietestNear(
            rawTo,
            loudness,
            Math.max(from, clamp(rawTo - SNAP_BEFORE)),
            clamp(rawTo + SNAP_AFTER),
          );
      }
    }
    if (to > from) cuts.push({ start: from, end: to });
  }
  return keptBetween(cuts, length);
}

/**
 * The stretches of a file `length` seconds long that are left once `cuts`
 * are taken out: cuts that touch or overlap are joined, and a sliver
 * shorter than MIN_KEPT left between two, or at either end, is cut too.
 * What keptRanges and Cut Silences both keep.
 */
export function keptBetween(
  given: readonly TimeRange[],
  length: number,
): TimeRange[] {
  if (!(length > 0)) return [];
  const cuts = given
    .map((cut) => ({
      start: Math.min(length, Math.max(0, cut.start)),
      end: Math.min(length, Math.max(0, cut.end)),
    }))
    .filter((cut) => cut.end > cut.start);

  // Joined where they touch or overlap, or leave too little between them.
  cuts.sort((a, b) => a.start - b.start);
  const joined: TimeRange[] = [];
  for (const cut of cuts) {
    const last = joined.at(-1);
    if (last && cut.start - last.end < MIN_KEPT) {
      last.end = Math.max(last.end, cut.end);
    } else {
      joined.push({ ...cut });
    }
  }

  const kept: TimeRange[] = [];
  let from = 0;
  for (const cut of joined) {
    if (cut.start - from >= MIN_KEPT)
      kept.push({ start: from, end: cut.start });
    from = Math.max(from, cut.end);
  }
  if (length - from >= MIN_KEPT) kept.push({ start: from, end: length });
  return kept;
}
