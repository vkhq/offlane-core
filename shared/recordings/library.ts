// SPDX-License-Identifier: GPL-3.0-or-later
// The Recordings Library's rules: which files in the chosen folder are
// recordings, the order they are listed in and how the list is paged, what
// a recording may be renamed to, and which parts of one are kept when it is
// trimmed, has a range cut out, or is split. Pure, so the core, the app's
// pages and the tests agree on every one of them.

/** A recording is an M4A file in the chosen folder. */
export const RECORDING_EXTENSION = '.m4a';

/** One recording, as a face lists it. It is named by an id, never a path. */
export type LibraryRecording = {
  id: string;
  /** Its name without the extension, as a person reads and changes it. */
  title: string;
  /** When it was last changed, in milliseconds. */
  modified: number;
  size: number;
  /** Its length in seconds, or null where the file doesn't say. */
  duration: number | null;
};

/** One page of the library, newest first. */
export type LibraryPage = {
  /** Whether a folder is chosen and can be read; with neither, `problem`
   *  says what to do and there are no recordings. */
  ready: boolean;
  problem: string | null;
  recordings: LibraryRecording[];
  /** How many recordings the folder holds in all. */
  total: number;
  /** Given back to ask for the next page; null on the last. */
  next: string | null;
};

/** How many recordings a page holds unless asked otherwise, and at most:
 *  a page of the most, with the longest names, fits well inside one
 *  message. */
export const LIBRARY_PAGE = 50;
export const MAX_LIBRARY_PAGE = 200;

/** Whether a file's name makes it a recording: an M4A that isn't hidden,
 *  so a file half made (see the library's own) is never listed. */
export const isRecordingName = (name: string) =>
  !name.startsWith('.') &&
  name.length > RECORDING_EXTENSION.length &&
  name.toLowerCase().endsWith(RECORDING_EXTENSION);

/** A recording's title: its file's name without the extension. */
export const titleOf = (name: string) =>
  name.slice(0, -RECORDING_EXTENSION.length);

/** What the list is ordered by. */
export type Listed = { name: string; modified: number };

/** Newest first; two changed in the same millisecond go by name, so the
 *  order is always the same and a page never repeats or skips one. */
export function newestFirst(a: Listed, b: Listed): number {
  if (a.modified !== b.modified) return b.modified - a.modified;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** A page's cursor: the last recording it held. */
export const cursorAfter = ({ modified, name }: Listed) =>
  `${modified}/${name}`;

/** A cursor a caller sent, which is untrusted: null for anything that
 *  isn't one. */
export function readCursor(cursor: string): Listed | null {
  const found = /^(\d{1,16})\/([^/]+)$/s.exec(cursor);
  if (!found) return null;
  const modified = Number(found[1]);
  return Number.isSafeInteger(modified) && isRecordingName(found[2])
    ? { modified, name: found[2] }
    : null;
}

/**
 * The page of `entries` after `cursor` (the first, for null), at most
 * `limit` of them, newest first. The cursor is a place in the order, not a
 * count, so a recording made or removed between two pages neither repeats
 * one nor skips one.
 */
export function pageOf<T extends Listed>(
  entries: readonly T[],
  cursor: Listed | null,
  limit: number,
): { items: T[]; next: string | null } {
  const size = Math.min(
    MAX_LIBRARY_PAGE,
    Math.max(1, Math.floor(limit) || LIBRARY_PAGE),
  );
  const ordered = [...entries].sort(newestFirst);
  const rest = cursor
    ? ordered.filter((entry) => newestFirst(entry, cursor) > 0)
    : ordered;
  const items = rest.slice(0, size);
  return {
    items,
    next: rest.length > size ? cursorAfter(items[items.length - 1]) : null,
  };
}

/** The longest title: with the extension and a number after a clash, well
 *  inside the 255 bytes a file's name may be, whatever its letters. */
export const MAX_TITLE = 80;

/**
 * The file name for a title a person typed, or why it can't be one. Spaces
 * around it go; a slash or a colon (which Finder shows as a slash) would
 * name another folder, and a leading full stop would hide the file.
 */
export function nameForTitle(
  typed: string,
): { name: string } | { problem: string } {
  const title = typed.trim();
  if (!title) return { problem: 'Give the recording a name.' };
  if (title.length > MAX_TITLE) {
    return { problem: `Use a name of ${MAX_TITLE} characters or fewer.` };
  }
  if (/[/:\\]/.test(title)) {
    return { problem: 'A name can’t have a slash or a colon in it.' };
  }
  if (title.startsWith('.')) {
    return { problem: 'A name can’t start with a full stop.' };
  }
  // Control characters, which no name a person reads has.
  const control = [...title].some((letter) => {
    const code = letter.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
  if (control) {
    return { problem: 'That name has characters a file’s name can’t have.' };
  }
  return { name: `${title}${RECORDING_EXTENSION}` };
}

/**
 * `name` if no file has it, else the first of "name 2", "name 3" and so on
 * that none has. Names are compared without regard to case, as the Mac's
 * disk compares them.
 */
export function freeName(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((one) => one.toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  const title = titleOf(name);
  for (let count = 2; ; count++) {
    const next = `${title} ${count}${RECORDING_EXTENSION}`;
    if (!used.has(next.toLowerCase())) return next;
  }
}

/** A stretch of a recording, in seconds from its start. */
export type Stretch = { from: number; to: number };

/** One recording an edit makes: what its title adds to the original's, and
 *  the stretches of the original it holds, in order. */
export type EditPiece = { suffix: string; keep: Stretch[] };

export type EditPlan = { pieces: EditPiece[] } | { problem: string };

/** The shortest recording an edit makes, in seconds: anything less is a
 *  slip of the hand, and too short to hear. */
export const MIN_PIECE = 0.1;

const isTime = (value: number) => Number.isFinite(value) && value >= 0;

const NO_LENGTH = 'Offlane can’t tell how long this recording is.';

/** A range's two ends within a recording of `duration`, an end past the
 *  recording's being its end; null for one that isn't a range. */
function rangeIn(duration: number, start: number, end: number): Stretch | null {
  if (!isTime(start) || !isTime(end)) return null;
  const to = Math.min(end, duration);
  return start < to ? { from: start, to } : null;
}

/** Trim: the recording from `start` to `end`, alone. */
export function trimPlan(
  duration: number | null,
  start: number,
  end: number,
): EditPlan {
  if (!duration) return { problem: NO_LENGTH };
  const kept = rangeIn(duration, start, end);
  if (!kept) return { problem: 'Choose the part to keep.' };
  if (kept.to - kept.from < MIN_PIECE) {
    return { problem: 'The part to keep is too short.' };
  }
  if (kept.from === 0 && kept.to === duration) {
    return {
      problem: 'That is the whole recording: there is nothing to trim.',
    };
  }
  return { pieces: [{ suffix: ' (Trimmed)', keep: [kept] }] };
}

/** Cut Out: the recording without `start` to `end`, what is on either
 *  side joined into one. */
export function cutOutPlan(
  duration: number | null,
  start: number,
  end: number,
): EditPlan {
  if (!duration) return { problem: NO_LENGTH };
  const cut = rangeIn(duration, start, end);
  if (!cut) return { problem: 'Choose the part to cut out.' };
  const keep = [
    { from: 0, to: cut.from },
    { from: cut.to, to: duration },
  ].filter(({ from, to }) => to > from);
  const left = keep.reduce((sum, { from, to }) => sum + to - from, 0);
  if (left < MIN_PIECE) {
    return { problem: 'That would cut out the whole recording.' };
  }
  return { pieces: [{ suffix: ' (Cut)', keep }] };
}

/** Split at Playhead: the recording up to `at`, and the rest of it. */
export function splitPlan(duration: number | null, at: number): EditPlan {
  if (!duration) return { problem: NO_LENGTH };
  if (!isTime(at) || at < MIN_PIECE || duration - at < MIN_PIECE) {
    return {
      problem: 'Move the playhead away from the start and the end to split.',
    };
  }
  return {
    pieces: [
      { suffix: ' (Part 1)', keep: [{ from: 0, to: at }] },
      { suffix: ' (Part 2)', keep: [{ from: at, to: duration }] },
    ],
  };
}

/** How long a piece is, in seconds. */
export const pieceSeconds = (piece: EditPiece) =>
  piece.keep.reduce((sum, { from, to }) => sum + to - from, 0);

/** A microphone, as the page that records knows it. */
export type Microphone = { id: string; label: string };

/** The longest id and label a microphone is remembered with. */
export const MAX_MICROPHONE_TEXT = 512;

/**
 * The microphone to record from: the one chosen last if it is plugged in,
 * found by its id, or by its name where its id has changed (as it does
 * when a page's data is cleared); else null, for the Mac's own choice.
 */
export function chooseMicrophone(
  available: readonly Microphone[],
  chosen: Microphone | null,
): Microphone | null {
  if (!chosen) return null;
  return (
    available.find(({ id }) => id === chosen.id) ??
    (chosen.label
      ? available.find(({ label }) => label === chosen.label)
      : undefined) ??
    null
  );
}

/**
 * The bitrate an edited recording is made at, in kbps: the original's,
 * worked out from its size and length, within what AAC is made at; 128
 * where that can't be worked out.
 */
export function editKbps(size: number, duration: number | null): number {
  if (!duration || !(size > 0)) return 128;
  const kbps = Math.round((size * 8) / duration / 1000 / 8) * 8;
  return Math.min(256, Math.max(48, kbps));
}
