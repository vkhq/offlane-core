// SPDX-License-Identifier: GPL-3.0-or-later
// The Notes Folder, apart from the disk: which folders may be chosen, the
// pattern that names the day's note, the line a note becomes and what is
// kept of the choice. A folder of Markdown files belongs to the person and
// often to another notes app too, so Offlane only ever adds to the end of a
// file in it; src/notes/folder.ts does that and nothing else.
//
// Pure: no Electron, Node or React here.

/** The pattern a new choice starts with: `2026-12-13.md`. */
export const DEFAULT_NOTE_PATTERN = 'YYYY-MM-DD';

export const NOTES_LIMITS = {
  /** The longest folder path, as macOS allows. */
  folder: 1024,
  /** The longest pattern, so a name stays well under macOS's 255 bytes. */
  pattern: 64,
  /** The most text added at once: a long meeting's notes fit. */
  text: 200_000,
} as const;

/** The parts of a pattern that stand for the day; anything else is kept as
 *  it is typed. The longest come first, so `YYYY` isn't read as two `YY`. */
const TOKENS = ['YYYY', 'YY', 'MM', 'DD'] as const;

/** What a pattern may hold besides its tokens: letters, digits, spaces and
 *  a few marks that every notes app and file system takes. No `/`, so the
 *  note is always directly in the chosen folder. */
const PATTERN_CHARS = /^[\p{L}\p{N} _\-.,()]+$/u;

/** Control, format and other unseen characters, bidirectional marks among
 *  them, which could make a name or a line read other than it is. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;
const UNSEEN_ALL = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/gu;

/** Why a pattern can't name a note, or null if it can. */
export function patternProblem(pattern: unknown): string | null {
  if (typeof pattern !== 'string' || pattern.trim() === '') {
    return 'Type a name for the day’s note';
  }
  if (pattern.length > NOTES_LIMITS.pattern) return 'That name is too long';
  if (!PATTERN_CHARS.test(pattern) || pattern.startsWith('.')) {
    return 'Use letters, numbers, spaces, - and _ in the name';
  }
  if (pattern !== pattern.trim())
    return 'The name can’t start or end with a space';
  return null;
}

/** A day, as the Mac's own clock reads it. */
export interface NoteDay {
  year: number;
  /** 1 to 12. */
  month: number;
  day: number;
}

/** The time of day a line is stamped with. */
export interface NoteTime extends NoteDay {
  hour: number;
  minute: number;
}

const two = (value: number) => String(value).padStart(2, '0');

/** The day's note's file name: the pattern with its tokens filled in, and
 *  `.md`. The pattern must already have passed `patternProblem`. */
export function noteName(pattern: string, day: NoteDay): string {
  let name = '';
  for (let at = 0; at < pattern.length; ) {
    const token = TOKENS.find((each) => pattern.startsWith(each, at));
    if (token === undefined) {
      name += pattern[at];
      at += 1;
      continue;
    }
    if (token === 'YYYY') name += String(day.year).padStart(4, '0');
    else if (token === 'YY') name += two(day.year % 100);
    else if (token === 'MM') name += two(day.month);
    else name += two(day.day);
    at += token.length;
  }
  return `${name}.md`;
}

/** Text as it may be added: its line ends made `\n`, unseen characters
 *  taken out (tabs kept), and blank lines at either end dropped. Empty when
 *  nothing is left to add. */
export function cleanNoteText(text: string): string {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) =>
      line
        .replaceAll('\t', '    ')
        .replace(UNSEEN_ALL, '')
        .replace(/\s+$/u, ''),
    );
  while (lines.length > 0 && lines[0] === '') lines.shift();
  while (lines.length > 0 && lines.at(-1) === '') lines.pop();
  return lines.join('\n');
}

/**
 * What is added to the note for `text` at `time`: one Markdown list item
 * that starts with the time, its later lines indented so they stay part of
 * it, and a line end. `before` is the note's last character, if it has one,
 * so that the item starts on a line of its own. The text must be cleaned.
 */
export function noteEntry(
  text: string,
  time: Pick<NoteTime, 'hour' | 'minute'>,
  before: string | null,
): string {
  const [first = '', ...rest] = text.split('\n');
  const lines = [
    `- ${two(time.hour)}:${two(time.minute)} ${first}`.trimEnd(),
    ...rest.map((line) => (line === '' ? '' : `  ${line}`)),
  ];
  const start = before === null || before === '\n' ? '' : '\n';
  return `${start}${lines.join('\n')}\n`;
}

/** What is kept of the choice. `real` is the folder as it was when chosen,
 *  with any link in its path followed, so that a link put in its place
 *  later can't send notes somewhere else. */
export interface NotesChoice {
  folder: string;
  real: string;
  pattern: string;
}

/** Whether `value` is one whole folder path: from the top, with no part
 *  that is empty or climbs out of it, and nothing unseen. */
export function isFolderPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 1 &&
    value.length <= NOTES_LIMITS.folder &&
    value.startsWith('/') &&
    !value.endsWith('/') &&
    !UNSEEN.test(value) &&
    !value
      .slice(1)
      .split('/')
      .some((part) => part === '' || part === '.' || part === '..')
  );
}

/** Folders in Library that hold synced files a notes app may use: iCloud
 *  Drive and the cloud storage apps. Library is otherwise refused. */
const SYNCED = ['Mobile Documents', 'CloudStorage'];

/**
 * Why `folder` can't be the Notes Folder, or null if it can: a folder
 * inside the home folder or on a disk, but not the home folder itself,
 * anything hidden, or Library except where synced files are kept. `home` is
 * the home folder as the Mac names it. Checked on the path as typed and
 * again on where its links lead.
 */
export function notesFolderProblem(
  folder: string,
  home: string,
): string | null {
  if (!isFolderPath(folder)) return 'Choose a folder';
  const parts = folder.slice(1).split('/');
  if (parts.some((part) => part.startsWith('.'))) {
    return 'Notes can’t go in a hidden folder';
  }
  if (folder === home) return 'Choose a folder inside your home folder';
  if (folder.startsWith(`${home}/`)) {
    const inside = folder.slice(home.length + 1).split('/');
    if (inside[0] === 'Library' && !SYNCED.includes(inside[1] ?? '')) {
      return 'Notes can’t go in the Library folder';
    }
    return null;
  }
  if (parts[0] === 'Volumes' && parts.length >= 2) return null;
  return 'Choose a folder in your home folder or on a disk';
}

/** The choice as kept on disk, read back: anything that doesn't fit reads
 *  as no choice, so the Notes Folder is off. */
export function readNotesChoice(raw: unknown): NotesChoice | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const { v, folder, real, pattern } = raw as Record<string, unknown>;
  if (v !== 1 || !isFolderPath(folder) || !isFolderPath(real)) return null;
  if (patternProblem(pattern) !== null) return null;
  return { folder, real, pattern: pattern as string };
}
