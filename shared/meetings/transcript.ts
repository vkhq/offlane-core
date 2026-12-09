// SPDX-License-Identifier: GPL-3.0-or-later
// Record Meeting's transcript: what each stream says, written a piece at a
// time as it is heard, as lines a window shows while the meeting goes on and
// a text file kept beside the recording once it ends. What the microphone
// hears is the person's own ("Me"); what the Mac plays is everyone else's
// ("Others"). A piece cut without a pause goes on the line before it from
// the same stream, its shared words said once. What a client is told about
// a meeting, and the topics it is told on, are in ./api.ts.
//
// No Electron, Node or React imports, so the core, the app's pages and the
// unit tests all load it.
import { joinPieces } from '../launcher/speakText';
import type { MeetingLine, MeetingLinePage } from './api';
import type { MeetingSource } from './mix';

/** Who each stream is, in the transcript. */
export const SPEAKERS: Readonly<Record<MeetingSource, string>> = {
  microphone: 'Me',
  system: 'Others',
};

/** Said when no speech engine can write the transcript. */
export const NO_ENGINE_NOTE =
  'No transcript is being written. Download Whisper in Settings › Engines.';

/** Said when a piece couldn't be written. */
export const PIECE_FAILED_NOTE =
  'Some of what was said couldn’t be written down.';

/** How many lines a page holds unless asked otherwise, and at most: a page
 *  of the most, each as long as a piece can be, fits well inside one
 *  message. */
export const MEETING_LINES_PAGE = 200;
export const MAX_MEETING_LINES_PAGE = 500;

/** A piece of one stream, written as words. */
export type WrittenPiece = {
  source: MeetingSource;
  start: number;
  end: number;
  text: string;
  /** Cut from the piece before without a pause: its first words may be
   *  that one's last. */
  overlaps: boolean;
};

/** The transcript as it is written. */
export class MeetingTranscript {
  private readonly all: MeetingLine[] = [];
  /** Each stream's last line, which a piece that overlaps it goes on. */
  private readonly last = new Map<MeetingSource, MeetingLine>();

  get length(): number {
    return this.all.length;
  }

  /** Adds a piece's words; gives the line they were put on, or null when
   *  it held none. */
  add(piece: WrittenPiece): MeetingLine | null {
    const text = piece.text.trim();
    if (!text) return null;
    const before = this.last.get(piece.source);
    if (piece.overlaps && before) {
      before.text = joinPieces([
        { text: before.text, overlaps: false },
        { text, overlaps: true },
      ]);
      before.end = Math.max(before.end, piece.end);
      return { ...before };
    }
    const line: MeetingLine = {
      id: this.all.length + 1,
      source: piece.source,
      start: piece.start,
      end: piece.end,
      text,
    };
    this.all.push(line);
    this.last.set(piece.source, line);
    return { ...line };
  }

  /** The lines after line `after` (from the first, for 0), at most `limit`
   *  of them. */
  page(after: number, limit: number): MeetingLinePage {
    const size = Math.min(
      MAX_MEETING_LINES_PAGE,
      Math.max(1, Math.floor(limit) || MEETING_LINES_PAGE),
    );
    const from = Math.max(0, Math.floor(after) || 0);
    const lines = this.all.slice(from, from + size).map((line) => ({
      ...line,
    }));
    return {
      lines,
      next: from + size < this.all.length ? from + size : null,
    };
  }

  /** Every line, in the order they were said. */
  lines(): MeetingLine[] {
    return inOrderSaid(this.all);
  }
}

/** Lines in the order they were said: by where they start, and two that
 *  start together in the order they were written. */
export function inOrderSaid(lines: readonly MeetingLine[]): MeetingLine[] {
  return [...lines].sort((a, b) => a.start - b.start || a.id - b.id);
}

const pad = (value: number) => String(value).padStart(2, '0');

/** "Meeting 2026-12-09 at 10.15.32", in local time: a recording's title. */
export function meetingName(when: Date): string {
  const date = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
  const time = `${pad(when.getHours())}.${pad(when.getMinutes())}.${pad(when.getSeconds())}`;
  return `Meeting ${date} at ${time}`;
}

/** Where in the meeting something was said, as the file shows it:
 *  "0:01:05". */
export function meetingTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  return `${hours}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

/** Said in the file when nothing was heard. */
export const NOTHING_SAID = 'Nothing was heard.';

/**
 * The transcript as the text file kept beside the recording: its title, a
 * blank line, then one line for each thing said, in the order said:
 *
 *     Meeting 2026-12-09 at 10.15.32
 *
 *     [0:00:03] Me: Morning, everyone.
 *     [0:00:05] Others: Morning.
 */
export function transcriptText(
  title: string,
  lines: readonly MeetingLine[],
): string {
  const said = inOrderSaid(lines).map(
    (line) =>
      `[${meetingTime(line.start)}] ${SPEAKERS[line.source]}: ${line.text.replace(/\s+/g, ' ').trim()}`,
  );
  return `${[title, '', ...(said.length > 0 ? said : [NOTHING_SAID])].join('\n')}\n`;
}
