// SPDX-License-Identifier: GPL-3.0-or-later
// Cut Silences: the pauses in a recording, found by how loud it is, so no
// transcript is needed, and the stretches to keep once each is shortened to
// the pause the person wants left. Optionally "um" and "uh" go too, found
// in the words Whisper heard: macOS's speech engine leaves them out of its
// text without saying so, so it can't find them.
//
// Every cut goes through keptBetween in text/words.ts, as cutting by words
// does, and each lands at the quietest moment near it, so the joins fall
// in near silence. The page and the handler both use what is here, so what
// the waveform shows is what is cut.
//
// No Electron, Node or React imports.
import type { EngineOffer } from '../engines';
import {
  keptBetween,
  keptRanges,
  quietestNear,
  SNAP_BEFORE,
  SNAP_STEP,
  type Loudness,
  type TimedWord,
  type TimeRange,
} from '../text/words';

/** Samples a second the sound is read at to weigh how loud it is: enough
 *  for speech, and a sixth of what a file usually holds. */
export const LOUDNESS_RATE = 8000;

/** The longest file whose loudness is read, in seconds: ten hours, whose
 *  levels take about 30 MB. */
export const MAX_LOUDNESS_SECONDS = 10 * 60 * 60;

/** The shortest pause cut by default, in seconds: shorter ones are part of
 *  speaking. */
export const SHORTEST_PAUSE = 0.5;
/** The pause left where one is cut by default, in seconds. */
export const PAUSE_LEFT = 0.25;

/** The range Shortest Pause is kept within, in seconds: below the least, a
 *  stop in the middle of a word would be found. */
export const SHORTEST_PAUSE_RANGE = { min: 0.2, max: 10 } as const;
/** The range Pause to Leave is kept within, in seconds. */
export const PAUSE_LEFT_RANGE = { min: 0, max: 5 } as const;

/** A sound shorter than this inside a pause (a click, a breath's edge)
 *  doesn't end it, in seconds. */
export const BLIP = 0.03;

/** How far apart, in decibels, the quiet and loud parts of a file must be
 *  for pauses to be told from sound: music, or a constant noise, has
 *  less, and nothing is cut. */
export const MIN_SPREAD_DB = 12;

/** How far up from the quiet parts towards the loud ones a pause may
 *  reach, as a share of the distance between them in decibels. */
const QUIET_SHARE = 0.3;

/** The most cuts made in one file. Past it, the shortest pauses are left
 *  alone: a join for every few seconds of a ten-hour file is still far
 *  fewer. */
export const MAX_CUTS = 2000;

/** A cut shorter than this, in seconds, isn't worth a join. */
const MIN_CUT = 0.01;

/** Shortest Pause and Pause to Leave, kept to what can be cut: the pause
 *  left is never longer than the shortest pause cut. */
export function pauseSettings(
  shortest: number,
  leave: number,
): { shortest: number; leave: number } {
  const within = (value: number, range: { min: number; max: number }) =>
    Number.isFinite(value)
      ? Math.min(range.max, Math.max(range.min, value))
      : range.min;
  const kept = within(shortest, SHORTEST_PAUSE_RANGE);
  return {
    shortest: kept,
    leave: Math.min(kept, within(leave, PAUSE_LEFT_RANGE)),
  };
}

/** A level (from 0 to 1) in decibels, never below -100. */
export const decibels = (level: number) =>
  20 * Math.log10(Math.max(level, 1e-5));

/** Weighs 16-bit samples as they are read, a chunk at a time, into one
 *  level for each SNAP_STEP of sound, as loudnessOf in text/words.ts does
 *  for samples held at once. */
export class LoudnessMeter {
  readonly #size: number;
  readonly #rate: number;
  readonly #most: number;
  #levels = new Float32Array(1024);
  #count = 0;
  #sum = 0;
  #inBlock = 0;
  #samples = 0;

  /** `rate` samples a second; at most `seconds` of them are weighed. */
  constructor(rate = LOUDNESS_RATE, seconds = MAX_LOUDNESS_SECONDS) {
    this.#size = Math.max(1, Math.round(rate * SNAP_STEP));
    this.#rate = rate / this.#size;
    this.#most = Math.ceil(seconds * this.#rate);
  }

  /** The seconds weighed so far. */
  get seconds(): number {
    return this.#samples / (this.#rate * this.#size);
  }

  /** Whether as much has been weighed as it takes. */
  get full(): boolean {
    return this.#count >= this.#most;
  }

  /** Weighs `samples`, in order after those before. */
  push(samples: ArrayLike<number>): void {
    for (let at = 0; at < samples.length && !this.full; at++) {
      const value = samples[at] / 32768;
      this.#sum += value * value;
      this.#samples += 1;
      if (++this.#inBlock === this.#size) this.#close();
    }
  }

  /** The levels weighed, the last block's too if it was begun. */
  done(): Loudness {
    if (this.#inBlock > 0 && !this.full) this.#close();
    return { rate: this.#rate, levels: this.#levels.slice(0, this.#count) };
  }

  #close(): void {
    if (this.#count === this.#levels.length) {
      const grown = new Float32Array(this.#levels.length * 2);
      grown.set(this.#levels);
      this.#levels = grown;
    }
    this.#levels[this.#count++] = Math.sqrt(this.#sum / this.#inBlock);
    this.#sum = 0;
    this.#inBlock = 0;
  }
}

/**
 * How quiet a moment must be to be part of a pause, as a level from 0 to
 * 1: from where the file's quiet parts and its loud parts lie (the 10th
 * and 95th in a hundred of its levels, in decibels), so speech recorded
 * quietly, or in a noisy room, is weighed against itself. Null where the
 * two are too close to be told apart, as in music, or in under half a
 * second of sound.
 */
export function quietLevel(loudness: Loudness): number | null {
  const { rate, levels } = loudness;
  if (!(rate > 0) || levels.length < rate / 2) return null;
  // Counted in half decibels from -100 to 0, so a long file isn't sorted.
  const bins = new Uint32Array(201);
  let count = 0;
  for (let index = 0; index < levels.length; index++) {
    const level = levels[index];
    if (!Number.isFinite(level)) continue;
    const bin = Math.round((decibels(level) + 100) * 2);
    bins[Math.min(200, Math.max(0, bin))] += 1;
    count += 1;
  }
  if (count < rate / 2) return null;
  const at = (share: number) => {
    const wanted = share * count;
    let seen = 0;
    for (let bin = 0; bin < bins.length; bin++) {
      seen += bins[bin];
      if (seen >= wanted) return bin / 2 - 100;
    }
    return 0;
  };
  const quiet = at(0.1);
  const loud = at(0.95);
  if (loud - quiet < MIN_SPREAD_DB) return null;
  return 10 ** ((quiet + (loud - quiet) * QUIET_SHARE) / 20);
}

/**
 * The pauses in a file: each stretch at least `shortest` seconds long that
 * stays below `quiet` (see quietLevel), where a sound shorter than BLIP
 * doesn't end one. A level that isn't a number counts as sound.
 */
export function findPauses(
  loudness: Loudness,
  shortest: number,
  quiet: number,
): TimeRange[] {
  const { rate, levels } = loudness;
  if (!(rate > 0)) return [];
  const blip = Math.round(BLIP * rate);
  const pauses: TimeRange[] = [];
  let start = -1;
  let lastQuiet = -1;
  let loudRun = 0;
  const close = () => {
    const from = start / rate;
    const to = (lastQuiet + 1) / rate;
    if (to - from >= shortest - 1e-9) pauses.push({ start: from, end: to });
    start = -1;
    loudRun = 0;
  };
  for (let index = 0; index < levels.length; index++) {
    const level = levels[index];
    if (Number.isFinite(level) && level < quiet) {
      if (start < 0) start = index;
      lastQuiet = index;
      loudRun = 0;
    } else if (start >= 0 && ++loudRun > blip) {
      close();
    }
  }
  if (start >= 0) close();
  return pauses;
}

/**
 * The cuts that leave `leave` seconds of each pause in a file `length`
 * seconds long: half of it after the sound before, half before the sound
 * after. A pause at the very start or end is cut to the start or end,
 * keeping only its half next to the sound. Each cut's ends move to the
 * quietest moment near them (see quietestNear), never out of their pause.
 */
export function pauseCuts(
  pauses: readonly TimeRange[],
  leave: number,
  length: number,
  loudness?: Loudness,
): TimeRange[] {
  const edge = loudness && loudness.rate > 0 ? 1 / loudness.rate : 0;
  const half = Math.max(0, leave) / 2;
  const cuts: TimeRange[] = [];
  for (const pause of pauses) {
    const atStart = pause.start <= edge;
    const atEnd = pause.end >= length - edge;
    if (atStart && atEnd) continue;
    let from = atStart ? 0 : pause.start + half;
    let to = atEnd ? length : pause.end - half;
    if (!(to - from >= MIN_CUT)) continue;
    if (loudness) {
      if (!atStart) {
        from = quietestNear(
          from,
          loudness,
          Math.max(pause.start, from - SNAP_BEFORE),
          Math.min(to, from + SNAP_BEFORE),
        );
      }
      if (!atEnd) {
        to = quietestNear(
          to,
          loudness,
          Math.max(from, to - SNAP_BEFORE),
          Math.min(pause.end, to + SNAP_BEFORE),
        );
      }
    }
    if (to - from >= MIN_CUT) cuts.push({ start: from, end: to });
  }
  return cuts;
}

/** The languages "um" and "uh" are known in, by name as the option lists
 *  them, with the code the speech engine is told. */
export const FILLER_LANGUAGES: Readonly<Record<string, string>> = {
  English: 'en',
  German: 'de',
  French: 'fr',
  Spanish: 'es',
  Italian: 'it',
  Dutch: 'nl',
};

/** The sounds said while thinking, in each language, written with each
 *  letter once ("umm" is "um"). Only sounds that are never words of the
 *  language: Spanish "este" and German "also" are left alone. */
const FILLERS: Readonly<Record<string, ReadonlySet<string>>> = {
  en: new Set(['um', 'uh', 'uhm', 'erm', 'er', 'ehm']),
  de: new Set(['äh', 'ähm', 'öh', 'öhm', 'ehm', 'hm']),
  fr: new Set(['euh', 'heu', 'hum']),
  es: new Set(['eh', 'em', 'ehm', 'mm']),
  it: new Set(['eh', 'ehm', 'uhm', 'mh']),
  nl: new Set(['uh', 'uhm', 'eh', 'ehm']),
};

/** A word as fillers are matched: in small letters, without punctuation,
 *  each letter once where it repeats ("Umm," is "um"). */
function fillerForm(text: string): string {
  return text
    .normalize('NFC')
    .toLocaleLowerCase()
    .replace(/[^\p{L}]/gu, '')
    .replace(/(\p{L})\1+/gu, '$1');
}

/** The words of `words` that are "um", "uh" and the like in `language`,
 *  by index. None in a language whose fillers aren't known. */
export function fillerIndexes(
  words: readonly TimedWord[],
  language: string,
): number[] {
  const known = FILLERS[language.split(/[-_]/)[0].toLowerCase()];
  if (!known) return [];
  const found: number[] = [];
  words.forEach((word, index) => {
    if (known.has(fillerForm(word.text))) found.push(index);
  });
  return found;
}

/** What Whisper is told it has heard before, so it writes "um" and "uh"
 *  rather than tidying them away. */
export function fillerPrompt(language: string): string[] {
  const known = FILLERS[language];
  return known ? [...known] : [];
}

/** The stretches of a file `length` seconds long that `kept` leaves out. */
export function gapsOf(
  kept: readonly TimeRange[],
  length: number,
): TimeRange[] {
  const gaps: TimeRange[] = [];
  let from = 0;
  for (const range of kept) {
    if (range.start > from) gaps.push({ start: from, end: range.start });
    from = Math.max(from, range.end);
  }
  if (length > from) gaps.push({ start: from, end: length });
  return gaps;
}

/** At most `most` cuts: the longest, in the order they come. */
export function limitCuts(
  cuts: readonly TimeRange[],
  most: number,
): TimeRange[] {
  if (cuts.length <= most) return [...cuts];
  return [...cuts]
    .sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start)
    .slice(0, Math.max(0, most))
    .sort((a, b) => a.start - b.start);
}

/** What Cut Silences works out for one file. */
export interface SilencePlan {
  /** The stretches to keep, in order. */
  kept: TimeRange[];
  /** The pauses found, whether or not anything of them is cut. */
  pauses: TimeRange[];
  /** How many of the pauses are shortened. */
  pausesCut: number;
  /** The seconds taken out. */
  removed: number;
  /** The fillers cut, by their index in the words given. */
  fillers: number[];
  /** Nothing could be told apart as quiet: music, or constant noise. */
  noQuiet: boolean;
  /** More pauses were found than are cut (see MAX_CUTS). */
  limited: boolean;
}

/**
 * What to keep of a file `length` seconds long: each pause of at least
 * `shortest` seconds shortened to `leave`, and, with `words` heard in
 * `language`, each "um" and "uh" cut out with the pause after it, as
 * cutting by words cuts. The cuts are joined, and kept to MAX_CUTS.
 */
export function planSilences({
  loudness,
  length,
  shortest,
  leave,
  words,
  language = '',
}: {
  loudness: Loudness;
  length: number;
  shortest: number;
  leave: number;
  words?: readonly TimedWord[];
  language?: string;
}): SilencePlan {
  const settings = pauseSettings(shortest, leave);
  const quiet = quietLevel(loudness);
  const pauses =
    quiet === null ? [] : findPauses(loudness, settings.shortest, quiet);
  let cuts = pauseCuts(pauses, settings.leave, length, loudness);
  const pausesCut = cuts.length;
  const fillers = words ? fillerIndexes(words, language) : [];
  if (words && fillers.length) {
    cuts.push(...gapsOf(keptRanges(words, fillers, length, loudness), length));
  }
  // Joined first, so an "um" in a pause is one cut.
  const joined = gapsOf(keptBetween(cuts, length), length);
  const limited = joined.length > MAX_CUTS;
  cuts = limitCuts(joined, MAX_CUTS);
  const kept = keptBetween(cuts, length);
  const left = kept.reduce((sum, range) => sum + range.end - range.start, 0);
  return {
    kept,
    pauses,
    pausesCut,
    removed: Math.max(0, length - left),
    fillers,
    noQuiet: quiet === null,
    limited,
  };
}

/** Seconds as a person reads a length: "42 s", "1 min 42 s", "1 h 2 min". */
export function lengthWords(seconds: number): string {
  const whole = Math.round(Math.max(0, seconds));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  if (h) return m ? `${h} h ${m} min` : `${h} h`;
  if (m) return s ? `${m} min ${s} s` : `${m} min`;
  return `${s} s`;
}

/** What the page shows over the waveform: "Removes 1 min 42 s". */
export const removesWords = (seconds: number) =>
  seconds >= 0.5 ? `Removes ${lengthWords(seconds)}` : 'Removes nothing';

/** Said with the file made: what was cut, and why less was cut where it
 *  was. */
export function silencesNote(plan: SilencePlan): string {
  const notes: string[] = [];
  const pauses = plan.pausesCut;
  const fillers = plan.fillers.length;
  if (plan.noQuiet) {
    notes.push('No pauses could be told from the sound, so none were cut.');
  } else if (plan.removed >= 0.5) {
    const what = [
      pauses ? `${pauses} ${pauses === 1 ? 'pause' : 'pauses'}` : '',
      fillers ? `${fillers} “um” and “uh”` : '',
    ]
      .filter(Boolean)
      .join(' and ');
    notes.push(`Cut ${what}: ${lengthWords(plan.removed)} in all.`);
  } else {
    notes.push('No pauses long enough were found, so nothing was cut.');
  }
  if (plan.limited) {
    notes.push(
      `Only the ${MAX_CUTS.toLocaleString('en-GB')} longest pauses were cut.`,
    );
  }
  return notes.join(' ');
}

/** Whisper's models, the one that hears best first: the sounds are short
 *  and said quietly, and a small model misses more of them. */
const FILLER_WHISPERS = [
  'whisper-large-v3-turbo',
  'whisper-small',
  'whisper-base',
];

/**
 * The engine that finds "um" and "uh": the best Whisper downloaded that
 * can run now. Never macOS's, whose text leaves them out; null where no
 * Whisper is ready.
 */
export function fillerEngine(
  offers: readonly EngineOffer[],
): EngineOffer | null {
  for (const id of FILLER_WHISPERS) {
    const offer = offers.find((one) => one.id === id && one.ready);
    if (offer) return offer;
  }
  return null;
}

/** Said where "um" and "uh" are asked for but no Whisper is downloaded. */
export const FILLERS_NEED_WHISPER =
  'Finding “um” and “uh” needs Whisper, as macOS’s speech engine leaves them out. Download Whisper in Settings › Engines.';

/** Said beside Cut Um and Uh on the page, as it can't be done by macOS's
 *  engine alone. */
export const FILLERS_ABOUT =
  'Found by Whisper: macOS’s speech engine leaves them out.';
