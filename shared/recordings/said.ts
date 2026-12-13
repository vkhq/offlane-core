// SPDX-License-Identifier: GPL-3.0-or-later
// Search Recordings' rules: how the words of a recording or a transcript
// are cut into short passages, each with the moment it starts, so a search
// can open the recording at that moment; how a passage kept on disk is read
// back; and how what was found is shown and paged. Pure, so the core, the
// app's pages and the tests agree on every one of them.
//
// Everything read here (a transcript, a words file, what was kept) is
// untrusted: what doesn't read as a passage is passed over. No Electron,
// Node or React imports.
import type { LauncherItem } from '../launcher/types';
import type { ViewSection } from '../launcher/views';
import { type Cue, cueClock } from '../textResult';
import { type WordTimes, spaced } from '../text/words';

/** Where a recording's words came from: a recording in the Recordings
 *  Library (a meeting's among them), or a file transcribed in History. */
export type SaidSource = 'library' | 'history';

/** A few words said together, and when, in seconds from the start of the
 *  recording; null where the transcript doesn't say. */
export interface Passage {
  at: number | null;
  text: string;
}

/** What is kept of one recording's words: what it is called, when its
 *  transcript last changed, and its passages, in order. */
export interface SaidItem {
  source: SaidSource;
  title: string;
  modified: number;
  passages: Passage[];
}

/** The most words in one passage: a line of a few seconds, enough to know
 *  it by, short enough to land near the moment searched for. */
export const PASSAGE_WORDS = 16;

/** A pause longer than this, in seconds, starts a new passage. */
export const PASSAGE_PAUSE = 1.5;

/** The longest passage, in characters; a longer line is cut. */
export const MAX_PASSAGE_TEXT = 300;

/** The most passages kept for one recording: far more than eight hours of
 *  speech holds. */
export const MAX_PASSAGES = 60_000;

/** The longest title kept. */
export const MAX_SAID_TITLE = 200;

/** The latest moment a passage may start at, in seconds. */
const MAX_AT = 1e7;

/** How many passages found are shown at first, and how many more each
 *  Show More adds. */
export const SAID_PAGE = 50;

/** The most passages found that are listed in all: past that, the person
 *  types more. */
export const SAID_MOST = 1000;

/** A passage's text as it is kept: on one line, without control
 *  characters, no longer than the most. */
function cleanLine(text: string): string {
  return text
    .replace(/\s+/gu, ' ')
    .replace(/\p{Cc}/gu, '')
    .trim()
    .slice(0, MAX_PASSAGE_TEXT);
}

/** Whether a word ends a sentence. */
const endsSentence = (text: string) => /[.!?。！？…]["'”’)]*$/u.test(text);

/**
 * A recording's words, with their times, as passages: a new one starts
 * after PASSAGE_WORDS words, after a pause, or after a sentence ends once
 * a few words are in. Each starts when its first word does.
 */
export function passagesFromWords(times: WordTimes): Passage[] {
  const gap = spaced(times.language) ? ' ' : '';
  const passages: Passage[] = [];
  let words: string[] = [];
  let at = 0;
  let last: number | null = null;
  const close = () => {
    const text = cleanLine(words.join(gap));
    if (text) passages.push({ at, text });
    words = [];
  };
  for (const word of times.words) {
    if (passages.length >= MAX_PASSAGES) break;
    const paused = last !== null && word.start - last > PASSAGE_PAUSE;
    if (words.length > 0 && (paused || words.length >= PASSAGE_WORDS)) {
      close();
    }
    if (words.length === 0) at = word.start;
    words.push(word.text);
    last = word.end;
    if (words.length >= 4 && endsSentence(word.text)) close();
  }
  if (words.length > 0 && passages.length < MAX_PASSAGES) close();
  return passages;
}

/** A subtitle file's cues as passages: one to each cue. */
export function passagesFromCues(cues: readonly Cue[]): Passage[] {
  const passages: Passage[] = [];
  for (const cue of cues) {
    if (passages.length >= MAX_PASSAGES) break;
    const text = cleanLine(cue.text);
    if (text && Number.isFinite(cue.start) && cue.start >= 0) {
      passages.push({ at: Math.min(cue.start, MAX_AT), text });
    }
  }
  return passages;
}

// A meeting's line: "[0:00:03] Me: Morning, everyone." The time is hours,
// minutes and seconds, or minutes and seconds.
const STAMPED = /^\[(?:(\d{1,4}):)?(\d{1,2}):(\d{2})\]\s*(.*)$/u;

/** A line's time, in seconds, if it starts with one. */
function stampOf(line: string): { at: number; rest: string } | null {
  const found = STAMPED.exec(line);
  if (!found) return null;
  const [, h = '0', m, s, rest] = found;
  if (Number(m) > 59 || Number(s) > 59) return null;
  return { at: Number(h) * 3600 + Number(m) * 60 + Number(s), rest };
}

/**
 * A plain transcript as passages: one to each line, a line timed as a
 * meeting's and a transcript's paragraphs are ("[0:00:03] Me: …") starting
 * then, any other with no time. A long line is cut into passages of the
 * longest, each starting when the line does.
 */
export function passagesFromText(text: string): Passage[] {
  const passages: Passage[] = [];
  for (const raw of text.split(/\r\n?|\n/)) {
    if (passages.length >= MAX_PASSAGES) break;
    const stamped = stampOf(raw.trim());
    const line = stamped ? stamped.rest : raw;
    const at = stamped ? stamped.at : null;
    const flat = line
      .replace(/\s+/gu, ' ')
      .replace(/\p{Cc}/gu, '')
      .trim();
    for (
      let from = 0;
      from < flat.length && passages.length < MAX_PASSAGES;
      from += MAX_PASSAGE_TEXT
    ) {
      const text = flat.slice(from, from + MAX_PASSAGE_TEXT).trim();
      // A long paragraph's later parts start where it does, the nearest
      // moment the transcript gives.
      if (text) passages.push({ at, text });
    }
  }
  return passages;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** What was kept of a recording's words, read back; null where it isn't
 *  what this version keeps. */
export function readSaidItem(raw: unknown): SaidItem | null {
  if (!isObject(raw)) return null;
  const { source, title, modified, passages } = raw;
  if (source !== 'library' && source !== 'history') return null;
  if (typeof title !== 'string' || title.length > MAX_SAID_TITLE) return null;
  if (typeof modified !== 'number' || !Number.isSafeInteger(modified)) {
    return null;
  }
  if (!Array.isArray(passages)) return null;
  const kept: Passage[] = [];
  for (const one of passages.slice(0, MAX_PASSAGES)) {
    if (!isObject(one) || typeof one.text !== 'string') continue;
    const text = cleanLine(one.text);
    const at =
      typeof one.at === 'number' &&
      Number.isFinite(one.at) &&
      one.at >= 0 &&
      one.at <= MAX_AT
        ? one.at
        : null;
    if (text) kept.push({ at, text });
  }
  return { source, title, modified, passages: kept };
}

/** A title as it can be kept: on one line, no longer than the most. */
export const saidTitle = (title: string) =>
  cleanLine(title).slice(0, MAX_SAID_TITLE) || 'Recording';

/** One passage found, as a row shows it. */
export interface SaidHit {
  title: string;
  source: SaidSource;
  at: number | null;
  text: string;
  /** When its recording's transcript last changed, to list the newest
   *  first. */
  modified: number;
  /** Its place in its recording, to keep a recording's passages in the
   *  order they were said. */
  order: number;
}

/** Passages found, the newest recording first and each recording's in
 *  the order they were said. */
export function orderHits<T extends Pick<SaidHit, 'modified' | 'order'>>(
  hits: readonly T[],
): T[] {
  return [...hits].sort((a, b) =>
    a.modified !== b.modified ? b.modified - a.modified : a.order - b.order,
  );
}

/** How many of `found` are shown once Show More was chosen `more` times. */
export const shownCount = (found: number, more: number) =>
  Math.min(found, SAID_MOST, SAID_PAGE * (1 + Math.max(0, more)));

/** A row's second line: the recording, and the moment in it. */
export function hitSubtitle(hit: Pick<SaidHit, 'title' | 'at'>): string {
  return hit.at === null ? hit.title : `${hit.title} · ${cueClock(hit.at)}`;
}

/** What Search Recordings says with nothing to show. */
export const SAID_WORDS = {
  placeholder: 'Search what was said…',
  type: 'Type a word or two said in a recording.',
  nothing: 'Nothing said matches.',
  empty:
    'No recordings have words yet. Meetings and files transcribed in Offlane are searched by what was said.',
  off: 'Search Recordings is turned off. Turn it on in Settings › Launcher.',
  leftOut: 'Left Out of Search',
  gone: 'That recording is no longer there.',
  more: (count: number) => `Show ${count} More`,
} as const;

/** The launcher's command. */
export const SEARCH_RECORDINGS_COMMAND = {
  id: 'command:search-recordings',
  title: 'Search Recordings',
  keywords: [
    'transcript',
    'what was said',
    'meeting',
    'words',
    'find in recording',
  ],
} as const;

/** What a request to open a recording at a moment names: a recording of
 *  the Recordings Library by its id, or a transcribed file's run in
 *  History by its id, and the moment, in seconds. */
export type SaidMoment =
  | { recording: string; at: number }
  | { job: string; at: number };

/** A row of Search Recordings: a passage handed out while its view is
 *  open, by a number given then, so nothing can name one it wasn't
 *  handed; or the row that shows more. */
export const saidItemId = (count: number) => `said:${count}`;
export const SAID_MORE_ID = 'said:more';
export const isSaidId = (itemId: string) =>
  /^said:(?:[1-9]\d{0,11}|more)$/.test(itemId);

/** What a passage's row does: ↵ opens its recording at that moment, and
 *  it can be left out of the search. The row that shows more only does
 *  that. */
export const SAID_ACTIONS = ['open-moment', 'leave-out', 'show-more'] as const;
export const saidRowActions = (itemId: string) =>
  itemId === SAID_MORE_ID
    ? (['show-more'] as const)
    : (['open-moment', 'leave-out'] as const);

/**
 * The rows of Search Recordings for passages found, ordered already: as
 * many as Show More has asked for, each handed out by `hand`, and a row to
 * show more while there are more.
 */
export function saidSections(
  found: readonly SaidHit[],
  more: number,
  hand: (hit: SaidHit) => string,
): ViewSection[] {
  const listed = Math.min(found.length, SAID_MOST);
  const shown = shownCount(found.length, more);
  const items: LauncherItem[] = found.slice(0, shown).map((hit) => ({
    id: hand(hit),
    source: 'said',
    title: hit.text,
    subtitle: hitSubtitle(hit),
    label: hit.source === 'library' ? 'Recording' : 'Transcript',
    actions: [...saidRowActions('')],
  }));
  if (shown < listed) {
    items.push({
      id: SAID_MORE_ID,
      source: 'said',
      title: SAID_WORDS.more(Math.min(SAID_PAGE, listed - shown)),
      actions: [...saidRowActions(SAID_MORE_ID)],
    });
  }
  return items.length > 0 ? [{ items }] : [];
}
