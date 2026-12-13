// SPDX-License-Identifier: GPL-3.0-or-later
// What Cut by Words' page hands its tool, and what the tool makes of it:
// the stretches of the file to keep and the words put right, written as one
// plan; the plan checked as untrusted; each cut moved to the quietest
// moment near it, as cutting by words always is; and the subtitles of what
// is kept, with their times moved to match the cut file.
//
// The plan names the words it was made on by a print of them, so words put
// right are only ever applied to the words they were put right in: words
// heard again, or a file changed meanwhile, give another print.
//
// No Electron, Node or React imports: the app's pages use this.
import {
  cuesFromSegments,
  type SubtitleCue,
  writeSrt,
  writeVtt,
} from '../text/subtitles';
import {
  keptBetween,
  keptRanges,
  type Loudness,
  MAX_WORD_TEXT,
  MAX_WORDS,
  quietestNear,
  SNAP_AFTER,
  SNAP_BEFORE,
  type TimedWord,
  type TimeRange,
  type WordTimes,
} from '../text/words';
import { gapsOf, MAX_CUTS } from './silences';
import { fixedWords, MAX_FIXES } from './wordEdits';

/** What the tool is given: the stretches to keep, the words put right by
 *  their place, and the print of the words they were put right in. */
export interface CutPlan {
  spans: TimeRange[];
  fixes: Map<number, string>;
  print: string;
}

/** The most stretches kept: one more than the most cuts a run makes. */
export const MAX_SPANS = MAX_CUTS + 1;

/** How far past a file's end a stretch may say it ends, in seconds: the
 *  page's length and the tool's may differ by a frame or two. */
const PAST_END = 0.5;

/** Said where the plan can't be read. */
export const PLAN_UNREADABLE =
  'The cuts couldn’t be read. Open the file in Cut by Words again.';
/** Said where nothing is struck out. */
export const NOTHING_STRUCK =
  'Nothing is struck out, so there is nothing to cut.';
/** Said where everything is struck out. */
export const NOTHING_KEPT = 'Cutting these would leave nothing of the file.';
/** Said where there are more cuts than one run makes. */
export const TOO_MANY_CUTS =
  'That’s more cuts than can be made at once. Save part of them first.';

/** A time to the millisecond, as words are kept. */
const ms = (seconds: number) => Math.round(seconds * 1000) / 1000;

/**
 * A print of `times`: the same for the same words, times, language and
 * engine, and almost surely not for others. Eight hexadecimal digits.
 */
export function wordsPrint(times: WordTimes): string {
  // FNV-1a, over everything the words file keeps, to the millisecond.
  let hash = 0x811c9dc5;
  const add = (text: string) => {
    for (let at = 0; at < text.length; at++) {
      hash ^= text.charCodeAt(at);
      hash = Math.imul(hash, 0x01000193);
    }
    // A mark no character is, so "ab" and "c" differ from "a" and "bc".
    hash = Math.imul(hash ^ 0x10000, 0x01000193);
  };
  add(times.language);
  add(times.engine);
  for (const word of times.words) {
    add(word.text);
    add(String(ms(word.start)));
    add(String(ms(word.end)));
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** The plan as the tool's option holds it. */
export function cutPlanJson(plan: {
  spans: readonly TimeRange[];
  fixes: ReadonlyMap<number, string>;
  print: string;
}): string {
  return JSON.stringify({
    v: 1,
    spans: plan.spans.map((span) => [ms(span.start), ms(span.end)]),
    fixes: [...plan.fixes].sort((a, b) => a[0] - b[0]),
    print: plan.print,
  });
}

const finiteTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * The plan the page sent, which is untrusted, checked against a file
 * `length` seconds long: stretches in order, apart, within the file, at
 * most MAX_SPANS, cutting something and keeping something; words put right
 * by a place a transcript can have, each to a word's worth of text, at
 * most MAX_FIXES. Why not, in words, where it isn't one.
 */
export function readCutPlan(
  text: string,
  length: number,
): { plan: CutPlan } | { problem: string } {
  const unreadable = { problem: PLAN_UNREADABLE };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return unreadable;
  }
  if (typeof parsed !== 'object' || parsed === null) return unreadable;
  const { v, spans, fixes, print } = parsed as Record<string, unknown>;
  if (
    v !== 1 ||
    !Array.isArray(spans) ||
    !Array.isArray(fixes) ||
    typeof print !== 'string' ||
    !/^[0-9a-f]{8}$/.test(print) ||
    !(length > 0)
  ) {
    return unreadable;
  }
  if (spans.length > MAX_SPANS) return { problem: TOO_MANY_CUTS };
  const kept: TimeRange[] = [];
  for (const span of spans as unknown[]) {
    if (!Array.isArray(span) || span.length !== 2) return unreadable;
    const [start, end] = span as unknown[];
    if (!finiteTime(start) || !finiteTime(end) || !(end > start)) {
      return unreadable;
    }
    const last = kept.at(-1);
    if ((last && start < last.end) || start > length + PAST_END) {
      return unreadable;
    }
    kept.push({ start, end: Math.min(end, length) });
  }
  if (fixes.length > MAX_FIXES) return unreadable;
  const fixed = new Map<number, string>();
  for (const fix of fixes as unknown[]) {
    if (!Array.isArray(fix) || fix.length !== 2) return unreadable;
    const [index, word] = fix as unknown[];
    if (
      !Number.isSafeInteger(index) ||
      (index as number) < 0 ||
      (index as number) >= MAX_WORDS ||
      typeof word !== 'string' ||
      word.length > MAX_WORD_TEXT ||
      !/[\p{L}\p{N}]/u.test(word) ||
      /[\p{Cc}\p{Zl}\p{Zp}]/u.test(word) ||
      fixed.has(index as number)
    ) {
      return unreadable;
    }
    fixed.set(index as number, word.trim());
  }
  // Tidied as every cut is: slivers too short to hear are cut too.
  const tidy = keptBetween(gapsOf(kept, length), length);
  if (tidy.length === 0) return { problem: NOTHING_KEPT };
  if (tidy.length === 1 && tidy[0].start === 0 && tidy[0].end === length) {
    return { problem: NOTHING_STRUCK };
  }
  return { plan: { spans: tidy, fixes: fixed, print } };
}

/**
 * `kept` with each cut moved to the quietest moment near it, as words'
 * times are a little early: the end of a stretch (where a cut starts) and
 * the start of the next (where it ends) each from SNAP_BEFORE before to
 * SNAP_AFTER after where the page put it, never past the other end of its
 * own cut or stretch. The very start and end of the file stay. Tidied
 * again after, so no sliver is left.
 */
export function snapSpans(
  kept: readonly TimeRange[],
  loudness: Loudness,
  length: number,
): TimeRange[] {
  const clamp = (value: number) => Math.min(length, Math.max(0, value));
  const moved: TimeRange[] = [];
  for (let index = 0; index < kept.length; index++) {
    const span = kept[index];
    const before = moved.at(-1);
    let start = span.start;
    if (start > 0) {
      start = quietestNear(
        start,
        loudness,
        Math.max(before?.end ?? 0, clamp(start - SNAP_BEFORE)),
        Math.min(span.end, clamp(start + SNAP_AFTER)),
      );
    }
    let end = span.end;
    if (end < length) {
      const next = kept[index + 1]?.start ?? length;
      end = quietestNear(
        end,
        loudness,
        Math.max(start, clamp(end - SNAP_BEFORE)),
        Math.min(next, clamp(end + SNAP_AFTER)),
      );
    }
    if (end > start) moved.push({ start, end });
  }
  return keptBetween(gapsOf(moved, length), length);
}

/** How far a stretch worked out again may be from the plan's, in seconds:
 *  the plan is written to the millisecond. */
const SAME = 0.002;

/**
 * The stretches a plan keeps, its cuts placed by the words it was made on
 * and the sound together, as Cut Silences places those around an "um": a
 * word an engine starts late keeps its first sounds, and an "um" it didn't
 * name goes with the words struck out beside it. Null where `times` isn't
 * what the plan was made on, or the plan keeps anything but what striking
 * out whole words leaves; the plan's own stretches are then all there is
 * to go by (see snapSpans).
 */
export function spansByWords(
  plan: CutPlan,
  times: WordTimes,
  loudness: Loudness,
  length: number,
): TimeRange[] | null {
  if (wordsPrint(times) !== plan.print) return null;
  const struck: number[] = [];
  let at = 0;
  times.words.forEach((word, index) => {
    const middle = (word.start + word.end) / 2;
    while (at < plan.spans.length && plan.spans[at].end <= middle) at += 1;
    const span = plan.spans[at];
    if (!span || middle < span.start) struck.push(index);
  });
  const same = keptRanges(times.words, struck, length);
  if (
    same.length !== plan.spans.length ||
    same.some(
      (span, index) =>
        Math.abs(span.start - plan.spans[index].start) > SAME ||
        Math.abs(span.end - plan.spans[index].end) > SAME,
    )
  ) {
    return null;
  }
  return keptRanges(times.words, struck, length, loudness);
}

/**
 * The words that are kept in `kept`, with their times as they fall in the
 * cut file: a word is kept where its middle is, and its times are kept
 * within that stretch. Words put right are as they were put right.
 */
export function movedWords(
  words: readonly TimedWord[],
  fixes: ReadonlyMap<number, string>,
  kept: readonly TimeRange[],
): TimedWord[] {
  // Where each stretch starts in the cut file.
  const offsets: number[] = [];
  let total = 0;
  for (const span of kept) {
    offsets.push(total);
    total += span.end - span.start;
  }
  const out: TimedWord[] = [];
  for (const word of fixedWords(words, fixes)) {
    const middle = (word.start + word.end) / 2;
    let low = 0;
    let high = kept.length - 1;
    let found = -1;
    while (low <= high) {
      const at = (low + high) >> 1;
      if (middle < kept[at].start) high = at - 1;
      else if (middle >= kept[at].end) low = at + 1;
      else {
        found = at;
        break;
      }
    }
    if (found < 0) continue;
    const span = kept[found];
    const start = Math.max(word.start, span.start) - span.start;
    const end = Math.min(word.end, span.end) - span.start;
    out.push({
      text: word.text,
      start: offsets[found] + start,
      end: offsets[found] + Math.max(start, end),
    });
  }
  return out;
}

/** The subtitles of what is kept, as cues timed to the cut file. */
export function cutCues(
  words: readonly TimedWord[],
  fixes: ReadonlyMap<number, string>,
  kept: readonly TimeRange[],
): SubtitleCue[] {
  return cuesFromSegments(movedWords(words, fixes, kept));
}

/** The kinds of subtitles the tool saves beside the cut file. */
export const CUT_SUBTITLES = ['SRT', 'VTT', 'None'] as const;
export type CutSubtitles = (typeof CUT_SUBTITLES)[number];

/** Subtitles as a file of `kind` holds them, and its extension; null for
 *  none. */
export function subtitlesFile(
  cues: readonly SubtitleCue[],
  kind: string,
): { text: string; ext: string } | null {
  if (kind === 'SRT') return { text: writeSrt(cues), ext: 'srt' };
  if (kind === 'VTT') return { text: writeVtt(cues), ext: 'vtt' };
  return null;
}
