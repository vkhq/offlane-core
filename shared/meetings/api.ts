// SPDX-License-Identifier: GPL-3.0-or-later
// What a client is told about Record Meeting: how the meeting stands, the
// lines of its transcript, and the topics it hears them on. Types and names
// only: no Electron, Node or React, so the app's pages use them as they are.
import type { MeetingSource } from './mix';

/** The topic that tells of the meeting's state whenever it changes. */
export const MEETING_TOPIC = 'meeting';

/** The topic that tells of each line as it is written or grows. */
export const MEETING_LINE_TOPIC = 'meeting:line';

/** One line of the transcript. */
export type MeetingLine = {
  /** Its number: lines are numbered as they are first written, from 1. A
   *  line told of again with the same number has grown. */
  id: number;
  source: MeetingSource;
  /** Where it starts and ends in the meeting, in milliseconds. */
  start: number;
  end: number;
  text: string;
};

/** How the meeting stands, as a client is told. */
export type MeetingState = {
  /** The meeting being recorded, or being saved; null for none. */
  id: string | null;
  /** Still being recorded. */
  recording: boolean;
  /** Stopped, and its last words being written and kept. */
  saving: boolean;
  /** When it began, in milliseconds since 1970. */
  started: number | null;
  sources: MeetingSource[];
  /** The engine writing the transcript ("macOS", "Whisper Base"); null
   *  when none can, and then no transcript is made. */
  engine: string | null;
  /** Something the person should know, in a plain sentence. */
  note: string | null;
  /** How many lines the transcript has. */
  lines: number;
  /** Pieces heard and not yet written. */
  waiting: number;
};

/** The state with no meeting. */
export const NO_MEETING: MeetingState = {
  id: null,
  recording: false,
  saving: false,
  started: null,
  sources: [],
  engine: null,
  note: null,
  lines: 0,
  waiting: 0,
};

/** A page of lines, in the order they were first written. */
export type MeetingLinePage = {
  lines: MeetingLine[];
  /** Given back as `after` to ask for the next page; null on the last. */
  next: number | null;
};
