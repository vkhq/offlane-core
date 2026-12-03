// SPDX-License-Identifier: GPL-3.0-or-later
// A transcript's timed lines (as an engine hears them) made into what a
// person keeps: subtitles that can be read (cues of at most two lines of 42
// characters, on screen for one to seven seconds, broken where the speaker
// pauses), written as SRT or VTT, or plain text in paragraphs, with a time
// at the start of each if asked. No Electron, Node or React imports.

/** A timed line of speech, in seconds from the start of the recording. */
export interface Segment {
  start: number;
  end: number;
  text: string;
}

/** One subtitle: its lines, and when it shows. */
export interface SubtitleCue {
  start: number;
  end: number;
  /** One or two lines, none longer than CUE_LINE_CHARS unless a single word
   *  is. */
  lines: string[];
}

/** The longest line of a subtitle, in characters. */
export const CUE_LINE_CHARS = 42;
/** The most lines a subtitle has. */
export const CUE_LINES = 2;
/** The shortest time a subtitle shows, in seconds, where the next one
 *  leaves room. */
export const CUE_MIN_SECONDS = 1;
/** The longest time a subtitle shows, in seconds. */
export const CUE_MAX_SECONDS = 7;
/** A silence at least this long, in seconds, starts a new subtitle. */
export const CUE_PAUSE_SECONDS = 0.3;

/** A silence at least this long, in seconds, starts a new paragraph of
 *  plain text. */
export const PARAGRAPH_PAUSE_SECONDS = 1.5;
/** A paragraph this long, in characters, ends at its next sentence. */
export const PARAGRAPH_CHARS = 600;
/** A paragraph this long ends at its next line, sentence or not. */
export const PARAGRAPH_MOST_CHARS = 1200;

/** One word, with the time it is guessed to be spoken at. */
type Word = {
  text: string;
  /** Whether a space comes before it: never between characters of
   *  Chinese or Japanese, which are written without. */
  spaced: boolean;
  start: number;
  end: number;
  /** It ends a sentence, or the engine's stretch of speech: where a
   *  subtitle that is full is best broken. */
  ends?: boolean;
};

// Chinese, Japanese and their punctuation are written without spaces, so a
// line can break between any two of their characters. Korean has spaces.
const unspaced =
  '\\u2e80-\\u2fdf\\u3000-\\u30ff\\u3100-\\u31ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef';
const tokens = new RegExp(`[${unspaced}]|[^\\s${unspaced}]+`, 'gu');
const unspacedChar = new RegExp(`^[${unspaced}]`, 'u');

/** Whether a piece of text needs a space between it and the next. */
const needsSpace = (before: string, after: string) =>
  !unspacedChar.test(before.slice(-1)) && !unspacedChar.test(after);

/** A finite time, never before 0, to the millisecond. */
const time = (value: number) =>
  Number.isFinite(value) ? Math.max(0, Math.round(value * 1000) / 1000) : 0;

/**
 * The segments as they can be worked with: their words tidied to one line,
 * empty ones left out, times kept to the millisecond with each ending no
 * earlier than it starts, in the order they start.
 */
export function tidySegments(segments: readonly Segment[]): Segment[] {
  return segments
    .map((segment) => {
      const start = time(segment.start);
      return {
        start,
        end: Math.max(start, time(segment.end)),
        text: segment.text.replace(/\s+/g, ' ').trim(),
      };
    })
    .filter((segment) => segment.text.length > 0)
    .sort((a, b) => a.start - b.start);
}

/**
 * A segment's words, each given a share of its time by where it stands in
 * its text: an engine gives a time for a line, not for each word, and words
 * take about as long to say as they are long.
 */
function wordsOf(segment: Segment, previous: string | null): Word[] {
  const found = [...segment.text.matchAll(tokens)];
  const length = segment.text.length || 1;
  const span = segment.end - segment.start;
  return found.map((match, index) => {
    const at = match.index ?? 0;
    const before = segment.text.slice(0, at);
    return {
      text: match[0],
      // A segment's first word follows the last segment's, so it is
      // spaced from it as any two words are.
      spaced:
        index === 0
          ? previous !== null && needsSpace(previous, match[0])
          : /\s$/.test(before) && needsSpace(before, match[0]),
      start: segment.start + (at / length) * span,
      end: segment.start + ((at + match[0].length) / length) * span,
    };
  });
}

/** Words joined as they are written. */
const joined = (words: readonly Word[]) =>
  words
    .map((word, i) => (i > 0 && word.spaced ? ' ' : '') + word.text)
    .join('');

/** How long a line of words is, in characters as people count them (an
 *  emoji is one). */
const width = (words: readonly Word[]) => [...joined(words)].length;

/**
 * Words as a subtitle's lines: one line if they fit on one, else two, broken
 * where the two are closest in length while each fits; null if they can't
 * fit on two lines. A word too long for a line has one of its own.
 */
function linesOf(words: readonly Word[]): string[] | null {
  if (words.length === 0) return [];
  if (width(words) <= CUE_LINE_CHARS) return [joined(words)];
  if (words.length === 1) return [joined(words)];
  let best: { at: number; longest: number } | null = null;
  for (let at = 1; at < words.length; at++) {
    const top = width(words.slice(0, at));
    const bottom = width(words.slice(at));
    const fits =
      (top <= CUE_LINE_CHARS || at === 1) &&
      (bottom <= CUE_LINE_CHARS || at === words.length - 1);
    if (!fits) continue;
    const longest = Math.max(top, bottom);
    if (!best || longest < best.longest) best = { at, longest };
  }
  if (!best) return null;
  return [joined(words.slice(0, best.at)), joined(words.slice(best.at))];
}

/**
 * Subtitles from a transcript's segments. Words are added to a subtitle
 * until the next would make it more than two lines of 42 characters, or
 * show it for more than seven seconds, or comes after a pause of 0.3
 * seconds or more; then a new one starts. Each shows for at least a second
 * where the next leaves room, never over the next, and at most seven.
 */
export function cuesFromSegments(segments: readonly Segment[]): SubtitleCue[] {
  const tidy = tidySegments(segments);
  const words = tidy.flatMap((segment, index) => {
    const found = wordsOf(segment, index === 0 ? null : tidy[index - 1].text);
    return found.map((word, i) => ({
      ...word,
      ends: i === found.length - 1 || sentenceEnd.test(word.text),
    }));
  });
  /** Whether `word` can't join `group`: it would make it too long to
   *  show, or more than two lines. */
  const overflows = (group: readonly Word[], word: Word) =>
    word.end - group[0].start > CUE_MAX_SECONDS ||
    linesOf([...group, word]) === null;
  const groups: Word[][] = [];
  let current: Word[] = [];
  for (const word of words) {
    const last = current.at(-1);
    if (last) {
      // To the millisecond, as times are kept: 2.3 − 2 is a hair under
      // 0.3 in floating point.
      const paused = word.start - last.end >= CUE_PAUSE_SECONDS - 0.0005;
      if (paused) {
        groups.push(current);
        current = [];
      } else if (overflows(current, word)) {
        // Full: broken after its last sentence or stretch of speech, if it
        // has one before its end, so a subtitle never stops mid-sentence
        // when it needn't; the rest starts the next.
        const at = current.findLastIndex(
          (one, i) => one.ends && i < current.length - 1,
        );
        if (at >= 0) {
          groups.push(current.slice(0, at + 1));
          current = current.slice(at + 1);
          current[0] = { ...current[0], spaced: false };
          if (overflows(current, word)) {
            groups.push(current);
            current = [];
          }
        } else {
          groups.push(current);
          current = [];
        }
      }
    }
    current.push(word);
  }
  if (current.length > 0) groups.push(current);

  return groups.map((group, index) => {
    const start = time(group[0].start);
    const next = groups[index + 1]?.[0].start;
    const spoken = Math.max(start, time(group.at(-1)!.end));
    // At least a second where there is room for it, but never over the
    // next, nor more than the longest a subtitle shows.
    const room = next === undefined ? Infinity : time(next);
    const end = Math.min(
      Math.max(spoken, Math.min(start + CUE_MIN_SECONDS, room)),
      start + CUE_MAX_SECONDS,
    );
    // The first word starts a line, spaced or not.
    const words = group.map((word, i) =>
      i === 0 ? { ...word, spaced: false } : word,
    );
    return { start, end: time(end), lines: linesOf(words) ?? [joined(words)] };
  });
}

/** `seconds` as a subtitle file writes a time: 00:01:02,345 (SRT) or
 *  00:01:02.345 (VTT). */
function stamp(seconds: number, mark: ',' | '.'): string {
  const total = Math.round(time(seconds) * 1000);
  const ms = total % 1000;
  const whole = Math.floor(total / 1000);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(Math.floor(whole / 3600))}:${two(Math.floor(whole / 60) % 60)}:${two(whole % 60)}${mark}${String(ms).padStart(3, '0')}`;
}

/** A line of words as a subtitle file can hold it: never an arrow that
 *  would read as a time line, nor an empty line that would end the cue. */
const safeLine = (line: string) => line.replaceAll('-->', '→').trim() || '…';

/** Subtitles as a SubRip (.srt) file: numbered cues, a comma before the
 *  milliseconds, a blank line after each. */
export function writeSrt(cues: readonly SubtitleCue[]): string {
  return cues
    .map(
      (cue, i) =>
        `${i + 1}\n${stamp(cue.start, ',')} --> ${stamp(cue.end, ',')}\n${cue.lines.map(safeLine).join('\n')}\n`,
    )
    .join('\n');
}

/** Subtitles as a WebVTT (.vtt) file. `&`, `<` and `>` are written as
 *  entities, as they would otherwise start markup. */
export function writeVtt(cues: readonly SubtitleCue[]): string {
  const escape = (text: string) =>
    text.replace(
      /[&<>]/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!,
    );
  return `WEBVTT\n\n${cues
    .map(
      (cue) =>
        `${stamp(cue.start, '.')} --> ${stamp(cue.end, '.')}\n${cue.lines.map((line) => escape(safeLine(line))).join('\n')}\n`,
    )
    .join('\n')}`;
}

/** A time as a paragraph of plain text starts with it: 0:42, 1:02:09. */
export function paragraphClock(seconds: number): string {
  const total = Math.floor(time(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** A paragraph of a transcript: its words, and when it starts. */
export type Paragraph = { start: number; text: string };

const sentenceEnd = /[.!?…。！？]["'”’)\]]*$/u;

/**
 * A transcript's segments as paragraphs: a new one after a silence of a
 * second and a half or more, or once one is long (at its next sentence's
 * end, or at its next line if it is very long).
 */
export function paragraphsOf(segments: readonly Segment[]): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  let current: Paragraph | null = null;
  let lastEnd = 0;
  for (const segment of tidySegments(segments)) {
    const long =
      current !== null &&
      ((current.text.length >= PARAGRAPH_CHARS &&
        sentenceEnd.test(current.text)) ||
        current.text.length >= PARAGRAPH_MOST_CHARS);
    const paused = segment.start - lastEnd >= PARAGRAPH_PAUSE_SECONDS - 0.0005;
    if (!current || paused || long) {
      current = { start: segment.start, text: segment.text };
      paragraphs.push(current);
    } else {
      const space = needsSpace(current.text, segment.text) ? ' ' : '';
      current.text += space + segment.text;
    }
    lastEnd = Math.max(lastEnd, segment.end);
  }
  return paragraphs;
}

/** A transcript as plain text: paragraphs with a blank line between, each
 *  starting with its time in brackets if `times`: "[1:02] So we began…". */
export function writePlainText(
  segments: readonly Segment[],
  times: boolean,
): string {
  const paragraphs = paragraphsOf(segments);
  if (paragraphs.length === 0) return '';
  return `${paragraphs
    .map((paragraph) =>
      times
        ? `[${paragraphClock(paragraph.start)}] ${paragraph.text}`
        : paragraph.text,
    )
    .join('\n\n')}\n`;
}

/** The formats a transcript is saved in, as the Format option names them. */
export const TRANSCRIPT_FORMATS = ['Plain Text', 'SRT', 'VTT'] as const;
export type TranscriptFormat = (typeof TRANSCRIPT_FORMATS)[number];

/** The extension a transcript in `format` is saved with. */
export const transcriptExt = (
  format: TranscriptFormat,
): 'txt' | 'srt' | 'vtt' =>
  format === 'SRT' ? 'srt' : format === 'VTT' ? 'vtt' : 'txt';

/** A transcript in `format`, with the extension its file takes. */
export function writeTranscript(
  segments: readonly Segment[],
  format: TranscriptFormat,
  times: boolean,
): { text: string; ext: 'txt' | 'srt' | 'vtt' } {
  const ext = transcriptExt(format);
  const text =
    ext === 'srt'
      ? writeSrt(cuesFromSegments(segments))
      : ext === 'vtt'
        ? writeVtt(cuesFromSegments(segments))
        : writePlainText(segments, times);
  return { text, ext };
}

/** The most of a transcript shown on its card while it is made, in
 *  characters: its newest lines. */
export const LIVE_CHARS = 2000;

/**
 * What a transcript's card shows while it is made: the words heard so far,
 * a segment to a line, only the newest when there are many (whole lines,
 * so none starts cut).
 */
export function liveText(segments: readonly Segment[]): string {
  const lines: string[] = [];
  let used = 0;
  for (let i = segments.length - 1; i >= 0; i--) {
    const line = segments[i].text.replace(/\s+/g, ' ').trim();
    if (!line) continue;
    if (used + line.length + 1 > LIVE_CHARS && lines.length > 0) break;
    lines.unshift(line.slice(-LIVE_CHARS));
    used += line.length + 1;
  }
  return lines.join('\n');
}
