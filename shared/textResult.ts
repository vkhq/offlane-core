// A text tool's result, shown as its text on its card: which outputs are
// text, how their bytes become text, the times in a subtitle file, how much
// of it the card shows at first, the line under it saying where it was
// made, and a transcript's lines as they play and as keys move among them.
// No Electron, Node or React imports, so every side loads it.

/** The most of a text output that is read for its card: larger ones are
 *  refused, not cut, so the card never shows half a file as if it were all. */
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;

/** How many characters the card shows before Show All. */
export const SHOWN_CHARS = 4000;

/** What kind of text an output is, by its extension. */
export type TextKind = 'plain' | 'markdown' | 'srt' | 'vtt';

/** A text output, as main hands it to the page that ran it. */
export interface OutputText {
  kind: TextKind;
  text: string;
}

const kinds: Record<string, TextKind> = {
  txt: 'plain',
  md: 'markdown',
  srt: 'srt',
  vtt: 'vtt',
};

/** The kind of text a file name says it holds; null for anything else. */
export function textKindOf(name: string): TextKind | null {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return (extension && kinds[extension]) || null;
}

/** Whether a kind of text has a time on each line. */
export const isTimed = (kind: TextKind): kind is 'srt' | 'vtt' =>
  kind === 'srt' || kind === 'vtt';

/**
 * A text file's bytes as text: UTF-16 with its byte order mark, else UTF-8
 * (with or without one). Null for anything that isn't text, as a picture
 * saved with a text file's name would be: bytes that aren't UTF-8, or that
 * hold a NUL, which no text tool writes.
 */
export function decodeText(bytes: Uint8Array): string | null {
  let text: string;
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      text = new TextDecoder('utf-16le', { fatal: true }).decode(
        bytes.subarray(2),
      );
    } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      text = new TextDecoder('utf-16be', { fatal: true }).decode(
        bytes.subarray(2),
      );
    } else {
      // The decoder drops a UTF-8 byte order mark itself.
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    }
  } catch {
    return null;
  }
  return text.includes('\0') ? null : text;
}

/** One timed line of a subtitle file. */
export interface Cue {
  /** Seconds from the start. */
  start: number;
  end: number;
  text: string;
}

// 00:01:02,345 in SRT; 01:02.345 or 00:01:02.345 in VTT. Either separator
// is taken in both, as files made by hand often mix them.
const timePattern = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})$/;

function seconds(stamp: string): number | null {
  const match = timePattern.exec(stamp.trim());
  if (!match) return null;
  const [, h = '0', m, s, fraction] = match;
  if (Number(m) > 59 || Number(s) > 59) return null;
  return (
    Number(h) * 3600 +
    Number(m) * 60 +
    Number(s) +
    Number(fraction.padEnd(3, '0')) / 1000
  );
}

/** A cue's words without the markup subtitle files put in them: tags such
 *  as <i> and <v Speaker>, a karaoke time, and {\an8}-style overrides. */
function plainWords(lines: string[]): string {
  return lines
    .map((line) =>
      line
        // Neither pattern runs on past another opening mark, so a line of
        // thousands of them with none closed is read once, not once each.
        .replace(/<[^<>]*>/g, '')
        .replace(/\{\\[^{}]*\}/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .trim(),
    )
    .filter(Boolean)
    .join('\n');
}

/**
 * The cues of an SRT or VTT file, in the order they start (cues that start
 * together keep the file's order). A block that isn't a cue (a VTT header,
 * NOTE, STYLE or REGION, or a damaged one) is passed over; a cue that ends
 * before it starts ends where it starts. Cues past the media's end and
 * cues that overlap are kept as they are: the file says so.
 */
export function parseCues(text: string): Cue[] {
  const blocks = text
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n/);
  const cues: Cue[] = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    // The time line is the first or, after a number or a VTT identifier,
    // the second; anything else is not a cue.
    const at = lines.findIndex((line) => line.includes('-->'));
    if (at < 0 || at > 1) continue;
    const [from, rest = ''] = lines[at].split('-->');
    // VTT settings (align:start and the like) follow the end time.
    const start = seconds(from);
    const end = seconds(rest.trim().split(/\s+/)[0] ?? '');
    if (start === null || end === null) continue;
    const words = plainWords(lines.slice(at + 1));
    if (!words) continue;
    cues.push({ start, end: Math.max(start, end), text: words });
  }
  // Stable, so cues that start together keep their order.
  return cues.sort((a, b) => a.start - b.start);
}

/** A cue's time as the card shows it beside its words: 0:42, 1:02:09. */
export function cueClock(at: number): string {
  const total = Math.floor(at);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** A transcript's words without its times, a cue to a line: what Copy
 *  copies from a timed result. */
export const wordsOf = (cues: Cue[]): string =>
  cues.map((cue) => cue.text).join('\n');

/**
 * The start of a text, for the card before Show All: at most `limit`
 * characters, ended at the last line break or space in its final fifth so
 * no word is cut in half, and never in the middle of an emoji or other
 * character made of two halves.
 */
export function shownPart(
  text: string,
  limit = SHOWN_CHARS,
): { shown: string; more: boolean } {
  if (text.length <= limit) return { shown: text, more: false };
  let end = limit;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  const floor = Math.floor(end * 0.8);
  const breakAt = Math.max(
    text.lastIndexOf('\n', end),
    text.lastIndexOf(' ', end),
  );
  if (breakAt > floor) end = breakAt;
  return { shown: text.slice(0, end).trimEnd(), more: true };
}

/** The cues the card shows before Show All: as many as fit in `limit`
 *  characters of words, and always the first. */
export function shownCues(
  cues: Cue[],
  limit = SHOWN_CHARS,
): { shown: Cue[]; more: boolean } {
  let used = 0;
  let count = 0;
  for (const cue of cues) {
    used += cue.text.length + 1;
    if (used > limit && count > 0) break;
    count += 1;
  }
  return { shown: cues.slice(0, count), more: count < cues.length };
}

/** Whether a tool's text card shows what its text was made from beside
 *  it: Translate's, Original ⇄ Translation. */
export const showsOriginal = (toolId: string) => toolId === 'translate';

/** What each text tool did, as the line under its text says it. */
const made: Record<string, string> = {
  'extract-text': 'Recognized on this Mac',
  transcribe: 'Transcribed on this Mac',
  translate: 'Translated on this Mac',
  summarize: 'Summarized on this Mac',
};

/**
 * The line under a text result, saying it was made here and, once a tool
 * has a choice of engines, with which: "Transcribed on this Mac with
 * Whisper Small". A summary adds that it should be checked, since a model
 * can get things wrong. Null for a tool that makes text another way (a
 * subtitle file it was given, converted).
 */
export function madeOnThisMac(toolId: string, engine?: string): string | null {
  const line = made[toolId];
  if (!line) return null;
  const withEngine = engine ? `${line} with ${engine}` : line;
  return toolId === 'summarize'
    ? `${withEngine}. Check it before relying on it.`
    : withEngine;
}

/** Tools whose transcript's times are times in the file they were run on,
 *  so pressing one plays that file from there. Main holds a page to the
 *  same list when it asks to play a run's source. */
const playsItsSource = new Set(['transcribe']);

/** Whether a run of `toolId` plays its source from its transcript's times. */
export const playsSource = (toolId: string): boolean =>
  playsItsSource.has(toolId);

/**
 * The cue being heard `seconds` in: of those it falls within (from its
 * start, up to its end), the one that started last. Null in a pause
 * between cues, before the first and after the last.
 */
export function cueAt(cues: readonly Cue[], seconds: number): number | null {
  let found: number | null = null;
  for (let index = 0; index < cues.length; index += 1) {
    const cue = cues[index];
    // Sorted by start, so none later can hold it.
    if (cue.start > seconds) break;
    if (seconds < cue.end || (cue.end === cue.start && seconds === cue.start)) {
      found = index;
    }
  }
  return found;
}

/**
 * Where a key moves among `count` lines from line `at`: ↑ and ↓ to the
 * one before or after (staying at the first or last), Home and End to the
 * first or last. Null for any other key, or no lines.
 */
export function lineAfterKey(
  at: number,
  key: string,
  count: number,
): number | null {
  if (count <= 0) return null;
  const last = count - 1;
  const from = Math.min(Math.max(0, at), last);
  switch (key) {
    case 'ArrowUp':
      return Math.max(0, from - 1);
    case 'ArrowDown':
      return Math.min(last, from + 1);
    case 'Home':
      return 0;
    case 'End':
      return last;
    default:
      return null;
  }
}
