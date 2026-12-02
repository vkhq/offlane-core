// Burning subtitles into a video: the subtitle file checked before a run,
// the look libass is told to give its lines, the moment the preview frame
// is taken at, how a value is written into FFmpeg's filter graph, and
// subtitles made from the speech heard in the video.
// No Electron, Node or React imports, so every side and the tests load it.

import { type Cue, decodeText, parseCues } from '../textResult';
import { type Segment, cuesFromSegments, writeSrt } from '../text/subtitles';
import { decodeWindows1252 } from '../text/windows1252';

/** The largest subtitle file taken: far more than any film's subtitles
 *  (a feature's SRT is about 100 KB), so a larger one is the wrong file. */
export const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024;

/** The kinds of subtitle file that can be burnt in, by extension. */
export type SubtitleKind = 'srt' | 'vtt' | 'ass';

/** The extensions a subtitle file may have, as a file picker takes them. */
export const SUBTITLE_ACCEPT = '.srt,.vtt,.ass';

/** Text Size's choices, as a share of the frame's height. */
export const TEXT_SIZES = { Small: 0.04, Medium: 0.055, Large: 0.07 } as const;
export type TextSize = keyof typeof TEXT_SIZES;

/** Style's choices: letters with a dark edge, or on a dark box. */
export const SUBTITLE_STYLES = ['Outline', 'Box'] as const;
export type SubtitleStyle = (typeof SUBTITLE_STYLES)[number];

/** The face SRT and VTT lines are drawn in: the app's own, written into
 *  the run's font folder. */
export const SUBTITLE_FONT = 'Noto Sans';

/** The subtitle kind a file name says it holds; null for anything else. */
export function subtitleKindOf(name: string): SubtitleKind | null {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return extension === 'srt' || extension === 'vtt' || extension === 'ass'
    ? extension
    : null;
}

/** A subtitle file that passed its checks. */
export interface CheckedSubtitles {
  kind: SubtitleKind;
  /** Its text, to be written out again as UTF-8 for FFmpeg to read. */
  text: string;
  /** Its lines with their times, in the order they start. */
  cues: Cue[];
}

/** A line quoted in a message, cut short if it is long. */
const quoted = (line: string) => {
  const trimmed = line.trim();
  return `“${trimmed.length > 60 ? `${trimmed.slice(0, 59)}…` : trimmed}”`;
};

/**
 * A subtitle file's bytes as text: UTF-16 with its byte order mark, else
 * UTF-8, else Windows Latin-1, as many subtitle files made on Windows are.
 * Null for bytes that hold a NUL, which no text file does.
 */
export function subtitleText(bytes: Uint8Array): string | null {
  const text = decodeText(bytes);
  if (text !== null) return text;
  if (bytes.includes(0)) return null;
  return decodeWindows1252(bytes);
}

// 0:01:02.34 in ASS: one digit of hours, hundredths after a point.
const assTime = /^(\d{1,2}):(\d{1,2}):(\d{1,2})\.(\d{1,3})$/;

function assSeconds(stamp: string): number | null {
  const match = assTime.exec(stamp.trim());
  if (!match) return null;
  const [, h, m, s, fraction] = match;
  if (Number(m) > 59 || Number(s) > 59) return null;
  return (
    Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(`0.${fraction}`)
  );
}

/** An ASS file's cues: its Dialogue lines, read by its Events' Format. */
function assCues(lines: string[]): Cue[] {
  let inEvents = false;
  let format: string[] | null = null;
  const cues: Cue[] = [];
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (/^\[.*\]$/.test(trimmed)) {
      inEvents = trimmed.toLowerCase() === '[events]';
      return;
    }
    if (!inEvents) return;
    const field = /^([A-Za-z]+):\s?(.*)$/.exec(trimmed);
    if (!field) return;
    const [, name, rest] = field;
    if (name.toLowerCase() === 'format') {
      format = rest.split(',').map((part) => part.trim().toLowerCase());
      return;
    }
    if (name.toLowerCase() !== 'dialogue') return;
    if (!format) {
      throw new Error(
        'This ASS file has no Format line before its subtitles, so they can’t be read.',
      );
    }
    // The text is the last field and may itself hold commas.
    const parts = rest.split(',');
    const values = [
      ...parts.slice(0, format.length - 1),
      parts.slice(format.length - 1).join(','),
    ];
    const at = (key: string) => values[format!.indexOf(key)] ?? '';
    const start = assSeconds(at('start'));
    const end = assSeconds(at('end'));
    if (start === null || end === null) {
      throw new Error(
        `Line ${index + 1} of this ASS file has a time Offlane can’t read: ${quoted(line)}.`,
      );
    }
    const text = at('text')
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\[Nn]/g, '\n')
      .trim();
    if (text) cues.push({ start, end: Math.max(start, end), text });
  });
  return cues.sort((a, b) => a.start - b.start);
}

// A time as SRT and VTT write it, for telling a damaged one apart.
const cueTime = /^(?:\d{1,3}:)?\d{1,2}:\d{1,2}[,.]\d{1,3}$/;

/** The first line of an SRT or VTT file whose times can't be read, with
 *  its number, or null if every time line is whole. A time line is the
 *  first or second of a block, as parseCues reads them; an arrow among a
 *  line's words is only words. */
function damagedTimeLine(lines: string[]): [number, string] | null {
  let inBlock = 0;
  for (const [index, line] of lines.entries()) {
    inBlock = line.trim() === '' ? 0 : inBlock + 1;
    if (inBlock > 2 || !line.includes('-->')) continue;
    const [from, rest = ''] = line.split('-->');
    const to = rest.trim().split(/\s+/)[0] ?? '';
    if (!cueTime.test(from.trim()) || !cueTime.test(to)) {
      return [index + 1, line];
    }
  }
  return null;
}

/**
 * Checks a subtitle file before anything is run with it: one of the kinds
 * that can be burnt in, small enough, text, and with at least one line
 * whose times can be read. Throws, in words a person can act on, for the
 * first thing wrong.
 */
export function checkSubtitles(
  name: string,
  bytes: Uint8Array,
): CheckedSubtitles {
  const kind = subtitleKindOf(name);
  if (!kind) {
    throw new Error('Choose an SRT, VTT or ASS subtitle file.');
  }
  if (bytes.byteLength > MAX_SUBTITLE_BYTES) {
    throw new Error(
      'This subtitle file is larger than 5 MB, far more than subtitles take. Check it’s the right file.',
    );
  }
  const decoded = subtitleText(bytes);
  if (decoded === null) {
    throw new Error(
      `This isn’t a subtitle file: it holds no text. Choose an SRT, VTT or ASS file.`,
    );
  }
  const text = decoded.replace(/^﻿/, '');
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const label = kind.toUpperCase();
  if (kind === 'vtt' && !/^WEBVTT(?:[ \t]|$)/.test(lines[0] ?? '')) {
    throw new Error(
      'This VTT file doesn’t start with “WEBVTT”, as every VTT file must.',
    );
  }
  if (kind !== 'ass') {
    const damaged = damagedTimeLine(lines);
    if (damaged) {
      throw new Error(
        `Line ${damaged[0]} of this ${label} file has a time Offlane can’t read: ${quoted(damaged[1])}.`,
      );
    }
  }
  const cues = kind === 'ass' ? assCues(lines) : parseCues(text);
  if (cues.length === 0) {
    throw new Error(
      `No subtitles could be read in this ${label} file. Check it has lines with times.`,
    );
  }
  return { kind, text, cues };
}

/**
 * The moment the preview frame is taken at: a little into the first line
 * shown before the video ends, so it is on screen. Null when every line
 * starts after the video ends (or the video's length is unknown and there
 * is none), which the preview and the run say.
 */
export function previewTime(
  cues: readonly Cue[],
  duration: number | null,
): number | null {
  const first = cues.find((cue) => duration === null || cue.start < duration);
  if (!first) return null;
  const at = first.start + Math.min(0.25, (first.end - first.start) / 2);
  // A line running past the end is taken just before it.
  return duration === null ? at : Math.min(at, Math.max(0, duration - 0.1));
}

/** Whether any line shows before the video ends. */
export const anyShown = (cues: readonly Cue[], duration: number | null) =>
  previewTime(cues, duration) !== null;

/** The size of a video's picture as it plays, in pixels. */
export interface Frame {
  width: number;
  height: number;
}

/** How SRT and VTT lines are drawn on a frame, in its pixels. */
export interface SubtitleLook {
  fontSize: number;
  /** From the frame's foot to the lowest line. */
  marginV: number;
  /** From each side to the longest line. */
  marginH: number;
  /** The dark edge around each letter, or the box's padding. */
  outline: number;
  style: SubtitleStyle;
}

/** How wide a line may grow, in characters, before libass wraps it. */
const LINE_CHARACTERS = 42;

/** An average letter's width in Noto Sans, as a share of its size. */
const LETTER_WIDTH = 0.5;

/**
 * The look of SRT and VTT lines on a frame: letters `size` of its height
 * tall, 6% of its height above its foot, lines kept to about 42 letters (or
 * the frame's width less 5% each side, where that is narrower), and an
 * edge or box in proportion to the letters.
 */
export function subtitleLook(
  size: TextSize,
  style: SubtitleStyle,
  frame: Frame,
): SubtitleLook {
  const width = Math.max(16, Math.round(frame.width));
  const height = Math.max(16, Math.round(frame.height));
  const fontSize = Math.max(8, Math.round(height * TEXT_SIZES[size]));
  const lineWidth = LINE_CHARACTERS * LETTER_WIDTH * fontSize;
  const marginH = Math.max(
    Math.round(width * 0.05),
    Math.round((width - lineWidth) / 2),
  );
  return {
    fontSize,
    marginV: Math.round(height * 0.06),
    marginH,
    outline:
      style === 'Box'
        ? Math.max(2, Math.round(fontSize * 0.2))
        : Math.max(1, Math.round(fontSize * 0.07)),
    style,
  };
}

/**
 * libass's style for SRT and VTT lines (the subtitles filter's
 * `force_style`), drawn in the frame's own pixels: white Noto Sans, centred
 * at the foot, with a black edge, or on a box of black at three quarters.
 * Wrapped by libass's own smart wrapping, which keeps lines about even.
 */
export function forceStyle(look: SubtitleLook, frame: Frame): string {
  const box = look.style === 'Box';
  // ASS colours are &HAABBGGRR, where AA 00 is solid and FF clear.
  const edge = box ? '&H40000000' : '&H00000000';
  return [
    `PlayResX=${Math.round(frame.width)}`,
    `PlayResY=${Math.round(frame.height)}`,
    'WrapStyle=0',
    'ScaledBorderAndShadow=yes',
    `FontName=${SUBTITLE_FONT}`,
    `FontSize=${look.fontSize}`,
    'PrimaryColour=&H00FFFFFF',
    `OutlineColour=${edge}`,
    `BackColour=${edge}`,
    'Bold=0',
    `BorderStyle=${box ? 3 : 1}`,
    `Outline=${look.outline}`,
    'Shadow=0',
    'Alignment=2',
    `MarginL=${look.marginH}`,
    `MarginR=${look.marginH}`,
    `MarginV=${look.marginV}`,
  ].join(',');
}

/**
 * A value as FFmpeg's filter graph reads it back: escaped once for the
 * filter's own options (`\`, `'` and `:`), then again for the graph
 * (`\`, `'`, `[`, `]`, `,` and `;`), so a path or style holding any of
 * them reaches the filter as it is.
 */
export function filterValue(value: string): string {
  const option = value.replace(/[\\':]/g, (c) => `\\${c}`);
  return option.replace(/[\\'[\],;]/g, (c) => `\\${c}`);
}

/**
 * The subtitles filter that draws `file` with the fonts in `fontsDir`: an
 * ASS file in its own styling, SRT and VTT in `style` (see forceStyle).
 */
export function subtitlesFilter({
  file,
  fontsDir,
  style,
}: {
  file: string;
  fontsDir: string;
  style: string | null;
}): string {
  return [
    `subtitles=filename=${filterValue(file)}`,
    `fontsdir=${filterValue(fontsDir)}`,
    ...(style ? [`force_style=${filterValue(style)}`] : []),
  ].join(':');
}

/** Said with a run on an ASS file, whose look is its own. */
export const ASS_LOOK_KEPT =
  'This ASS file kept its own look: Text Size and Style are for SRT and VTT files.';

/** Said when every line of the file starts after the video ends. */
export const NONE_SHOWN =
  'None of these subtitles start before the video ends. Check it’s the right file.';

/**
 * Subtitles made from the lines heard in a video, as Transcribe makes an
 * SRT: at most two lines of 42 characters a cue, each shown for one to
 * seven seconds. Null when nothing was heard, which the run says.
 */
export function heardSubtitles(
  segments: readonly Segment[],
): CheckedSubtitles | null {
  const text = writeSrt(cuesFromSegments(segments));
  const cues = parseCues(text);
  return cues.length === 0 ? null : { kind: 'srt', text, cues };
}

/** The line the preview shows before the words are heard. */
export const SAMPLE_LINE = 'The words heard in the video will look like this.';

/** Said under that preview, so the sample isn't taken for what was heard. */
export const SAMPLE_NOTE =
  'A sample line: the words are heard from the video when it is burned in.';

/**
 * A sample cue from the start of a video, for the preview when the
 * subtitles are to be heard from it: the size, the style and the wrapping
 * can be checked before anything is transcribed.
 */
export function sampleSubtitles(): CheckedSubtitles {
  const text = writeSrt(
    cuesFromSegments([{ start: 0, end: 4, text: SAMPLE_LINE }]),
  );
  return { kind: 'srt', text, cues: parseCues(text) };
}

/** Said when no words were heard in the video. */
export const NONE_HEARD =
  'No speech was heard in this video. Choose a subtitle file under Subtitles instead.';
