// SPDX-License-Identifier: GPL-3.0-or-later
// The Notes Folder: a folder of Markdown files the person picks, often one
// another notes app also uses, and the day's note in it that Offlane adds
// timed lines to. Adding to the end is the only thing done to these files:
// one is never read whole and written back, renamed, moved or deleted, so
// nothing another app wrote can be lost, even if it writes at the same
// moment. Each line goes in with a single write to a file opened for
// appending, which the system puts at the end as it is then.
//
// Only a file directly in the chosen folder is ever written. A link is never
// followed out of it: the note itself is opened so that a link fails, the
// folder must still be where it was when chosen, and the file opened must be
// the one found there, with no other name elsewhere. An editor that saves by
// putting a new file in the old one's place while a line goes in is noticed,
// and the line added again where it is missing.
//
// The choice is kept in `notes.json` in the core's data folder, written only
// here. Turning the Notes Folder off takes that file away, and nothing else:
// the notes are the person's.
//
// No Electron import: tests run it on a temporary folder with a fake clock.
import { constants } from 'node:fs';
import {
  type FileHandle,
  lstat,
  open,
  realpath,
  rm,
  stat,
} from 'node:fs/promises';
import path from 'node:path';

import {
  cleanNoteText,
  DEFAULT_NOTE_PATTERN,
  isFolderPath,
  noteEntry,
  noteName,
  NOTES_LIMITS,
  type NotesChoice,
  notesFolderProblem,
  patternProblem,
  readNotesChoice,
} from '../../shared/notes/notes';
import { writeTextAtomic } from '../files';
import { openKept } from '../storage/kept';
import { lastWrite } from '../storage/lastWrites';

/** Why the Notes Folder couldn't do what it was asked, in words for the
 *  person. None holds a path. */
export const NOTES_WORDS = {
  off: 'Choose a notes folder first.',
  empty: 'There’s nothing to add.',
  'too-long': 'That’s too much text to add at once.',
  missing: 'The notes folder isn’t there any more. Choose it again.',
  moved: 'The notes folder has moved. Choose it again.',
  'not-folder': 'That isn’t a folder.',
  'read-only': 'Offlane can’t write to the notes folder.',
  'disk-full': 'The disk is full.',
  'in-cloud':
    'Today’s note is in iCloud and isn’t downloaded yet. Open it in Finder, then try again.',
  link: 'Today’s note is a link. Offlane only adds to files in the notes folder itself.',
  'not-file': 'Today’s note isn’t a file Offlane can add to.',
  'other-name':
    'Today’s note also has another name elsewhere, so Offlane won’t add to it.',
  busy: 'Today’s note kept changing. Try again.',
  failed: 'The note couldn’t be added.',
} as const;

export type NotesReason = keyof typeof NOTES_WORDS;

export class NotesError extends Error {
  constructor(
    readonly reason: NotesReason,
    /** A problem with the choice, worded for the person, in place of the
     *  reason's own words. */
    words?: string,
  ) {
    super(words ?? NOTES_WORDS[reason]);
    this.name = 'NotesError';
  }
}

/** The Notes Folder as a face is given it. `problem` says, in words for the
 *  person, why a line can't be added now; `today` is the day's note's name. */
export interface NotesState {
  folder: string | null;
  pattern: string;
  today: string | null;
  problem: string | null;
}

/** A line that went in: the note's name, and when the line says. */
export interface NoteAdded {
  name: string;
  at: number;
}

export interface NotesFolderDeps {
  /** Where the choice is kept. */
  file: string;
  /** The person's home folder, as the Mac names it. */
  home: string;
  /** The time now; the Mac's own time zone names the day. */
  now?: () => Date;
  /** Called with the note open, just before its line is written: tests use
   *  it to write to the note or replace it at that moment, as another app
   *  might. */
  beforeWrite?: (file: string) => Promise<void>;
}

/** How many times a line is tried when the note keeps being replaced. */
const TRIES = 3;

/** The most of a replaced note read to see whether the line is in it. */
const MOST_READ = 16 * 1024 * 1024;

/** Opening the note: for adding to its end, never through a link, and
 *  never waiting, as opening a named pipe would. */
const OPEN_FLAGS =
  constants.O_RDWR |
  constants.O_APPEND |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;

const codeOf = (error: unknown) =>
  (error as NodeJS.ErrnoException | null)?.code ?? '';

/** The reason for a failure of the disk, as the person would say it. */
function diskReason(error: unknown): NotesReason {
  switch (codeOf(error)) {
    case 'ENOENT':
    case 'ENOTDIR':
      return 'missing';
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return 'read-only';
    case 'ENOSPC':
    case 'EDQUOT':
      return 'disk-full';
    case 'ELOOP':
    case 'EMLINK':
      return 'link';
    case 'EISDIR':
    case 'ENXIO':
      return 'not-file';
    default:
      return 'failed';
  }
}

const asNotesError = (error: unknown) =>
  error instanceof NotesError ? error : new NotesError(diskReason(error));

/** The parts of a date the day's note and its line are named by, in the
 *  Mac's own time zone. */
const partsOf = (date: Date) => ({
  year: date.getFullYear(),
  month: date.getMonth() + 1,
  day: date.getDate(),
  hour: date.getHours(),
  minute: date.getMinutes(),
});

const sameFile = (
  a: { dev: number; ino: number },
  b: { dev: number; ino: number },
) => a.dev === b.dev && a.ino === b.ino;

/** Writes all of `bytes`: to a file opened for appending, each write goes
 *  at its end. */
async function writeAll(handle: FileHandle, bytes: Buffer): Promise<void> {
  for (let done = 0; done < bytes.length;) {
    const { bytesWritten } = await handle.write(bytes, done);
    if (bytesWritten <= 0) throw new NotesError('failed');
    done += bytesWritten;
  }
}

/** The note's last character, or null if it is empty. Only one byte is
 *  read: a line end is one byte in UTF-8. */
async function lastCharacter(
  handle: FileHandle,
  size: number,
): Promise<string | null> {
  if (size === 0) return null;
  const byte = Buffer.alloc(1);
  const { bytesRead } = await handle.read(byte, 0, 1, size - 1);
  return bytesRead === 1 ? byte.toString('latin1') : null;
}

export class NotesFolder {
  private loaded: Promise<NotesChoice | null> | null = null;
  /** Changes to the choice, and lines added, one at a time and in order. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Set when the file is to be left as it is: a newer Offlane's, or one
   *  the disk refused. What is chosen is then kept for this run only. */
  private held = false;
  private readonly now: () => Date;

  constructor(private readonly deps: NotesFolderDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** Runs `work` after everything asked before it. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Resolves once every change asked for is written, as the core quits. */
  written(): Promise<void> {
    return lastWrite(() => this.queue);
  }

  /** The choice kept. One that can't be read is none: the folder is off,
   *  and the file is set aside. */
  private choice(): Promise<NotesChoice | null> {
    this.loaded ??= openKept(this.deps.file, { marker: 'v' }).then((opened) => {
      if (opened.state === 'held') this.held = true;
      if (opened.state !== 'read') return null;
      try {
        return readNotesChoice(opened.value);
      } catch {
        return null;
      }
    });
    return this.loaded;
  }

  /** The folder chosen, as it is now, with any problem it has. */
  async state(): Promise<NotesState> {
    const choice = await this.choice();
    if (!choice) {
      return {
        folder: null,
        pattern: DEFAULT_NOTE_PATTERN,
        today: null,
        problem: null,
      };
    }
    let problem: string | null = null;
    try {
      await this.checkFolder(choice);
    } catch (error) {
      problem = asNotesError(error).message;
    }
    return {
      folder: choice.folder,
      pattern: choice.pattern,
      today: noteName(choice.pattern, partsOf(this.now())),
      problem,
    };
  }

  /**
   * Chooses the folder notes go to, and the pattern for the day's note; null
   * turns the Notes Folder off, which forgets the choice and leaves every
   * note where it is. The folder must be there and be one notes may go in,
   * both as typed and where any link in its path leads.
   */
  choose(folder: unknown, pattern: unknown): Promise<NotesState> {
    return this.inTurn(async () => {
      // Read first, so a file to be left as it is is known to be one.
      await this.choice();
      if (folder === null) {
        this.loaded = Promise.resolve(null);
        if (this.held) return this.state();
        try {
          await rm(this.deps.file, { force: true });
        } catch (error) {
          this.loaded = null;
          throw asNotesError(error);
        }
        return this.state();
      }
      const given = pattern ?? DEFAULT_NOTE_PATTERN;
      const badPattern = patternProblem(given);
      if (badPattern) throw new NotesError('failed', badPattern);
      if (!isFolderPath(folder)) throw new NotesError('not-folder');
      const home = await realpath(this.deps.home).catch(() => this.deps.home);
      const asTyped = notesFolderProblem(folder, this.deps.home);
      if (asTyped) throw new NotesError('not-folder', asTyped);
      let real: string;
      try {
        real = await realpath(folder);
        if (!(await stat(real)).isDirectory()) {
          throw new NotesError('not-folder');
        }
      } catch (error) {
        throw asNotesError(error);
      }
      const where = notesFolderProblem(real, home);
      if (where) throw new NotesError('not-folder', where);
      const choice: NotesChoice = {
        folder,
        real,
        pattern: given as string,
      };
      const text = `${JSON.stringify({ v: 1, ...choice })}\n`;
      if (this.held) {
        this.loaded = Promise.resolve(choice);
        return this.state();
      }
      try {
        await writeTextAtomic(this.deps.file, text);
      } catch (error) {
        // What is on disk is read again, rather than a choice not kept.
        this.loaded = null;
        throw asNotesError(error);
      }
      this.loaded = Promise.resolve(choice);
      return this.state();
    });
  }

  /** That the chosen folder is still there, still a folder, and still
   *  reached by the path chosen without leading anywhere else. */
  private async checkFolder(choice: NotesChoice): Promise<void> {
    const real = await realpath(choice.folder);
    if (real !== choice.real || (await realpath(choice.real)) !== real) {
      throw new NotesError('moved');
    }
    if (!(await stat(real)).isDirectory()) throw new NotesError('missing');
  }

  /**
   * Adds `text` to the end of the day's note, as one timed line; later lines
   * of it are indented under the first. The note is made if it isn't there.
   * Nothing in it is changed or taken away.
   */
  add(text: string): Promise<NoteAdded> {
    return this.inTurn(async () => {
      if (text.length > NOTES_LIMITS.text) throw new NotesError('too-long');
      const clean = cleanNoteText(text);
      if (clean === '') throw new NotesError('empty');
      const choice = await this.choice();
      if (!choice) throw new NotesError('off');
      const date = this.now();
      const parts = partsOf(date);
      const name = noteName(choice.pattern, parts);
      try {
        await this.append(choice, name, (before) =>
          noteEntry(clean, parts, before),
        );
      } catch (error) {
        throw asNotesError(error);
      }
      return { name, at: date.getTime() };
    });
  }

  /** Puts `entryFor`'s text at the end of the note `name`, made if need be,
   *  until it is there in the file that has that name. */
  private async append(
    choice: NotesChoice,
    name: string,
    entryFor: (before: string | null) => string,
  ): Promise<void> {
    await this.checkFolder(choice);
    const file = path.join(choice.real, name);
    // A note iCloud has taken off the Mac is a hidden stand-in beside where
    // it was. Making a new one would leave two copies of the day for iCloud
    // to sort out, so the person is asked to fetch it first.
    const away = path.join(choice.real, `.${name}.icloud`);
    if (
      await lstat(away).then(
        () => true,
        () => false,
      )
    ) {
      throw new NotesError('in-cloud');
    }
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      const handle = await this.openNote(file);
      try {
        const info = await handle.stat();
        if (!info.isFile()) throw new NotesError('not-file');
        if (info.nlink !== 1) throw new NotesError('other-name');
        // The file opened must be the one in the chosen folder now, reached
        // with no link: a folder swapped for a link as it opened is caught.
        await this.checkFolder(choice);
        const there = await lstat(file).catch(() => null);
        if (!there || !sameFile(there, info)) continue;
        const entry = entryFor(await lastCharacter(handle, info.size));
        await this.deps.beforeWrite?.(file);
        await writeAll(handle, Buffer.from(entry, 'utf8'));
        await handle.datasync().catch(() => {});
        const after = await lstat(file).catch(() => null);
        if (after && sameFile(after, info)) return;
        // Another app put a new file in the note's place as the line went
        // in, so the line is only in the old one. If the new one was made
        // after it and holds it, it is there; if not, it goes in again.
        if (after && (await holds(file, entry.trim()))) return;
      } finally {
        await handle.close().catch(() => {});
      }
    }
    throw new NotesError('busy');
  }

  /** The note opened for adding to, made if it isn't there. One open does
   *  both, so a note another app makes at the same moment is the one
   *  opened; with no link followed, a link in its place makes nothing
   *  where it points. */
  private openNote(file: string): Promise<FileHandle> {
    return open(file, OPEN_FLAGS | constants.O_CREAT, 0o644);
  }
}

/** Whether the note `file` holds `text`, read through no link. A note too
 *  large to read is taken not to, so the line goes in again: twice is
 *  better than lost. */
async function holds(file: string, text: string): Promise<boolean> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await handle.stat();
    if (!info.isFile() || info.size > MOST_READ) return false;
    return (await handle.readFile('utf8')).includes(text);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}
