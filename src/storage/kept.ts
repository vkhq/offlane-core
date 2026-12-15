// SPDX-License-Identifier: GPL-3.0-or-later
// How the core reads back a file it keeps, so that a file it can't use is
// never taken for an empty one and written over. Three things can be found:
//
// - A file in a newer form (saved by a later Offlane, which said so) is left
//   exactly as it is. This run goes on with defaults for that part, saves it
//   nowhere, and the person is told once.
// - A file that can't be read at all (empty, cut short, not what it should
//   be) is set aside under another name first, so what was there is kept
//   for someone to look at, and the part starts fresh.
// - A file that can't be opened now (the disk refused it) is left alone, and
//   nothing is written over it until the next start.
//
// A file says its form with a number: `v` or `version`, whichever it has
// always had, and, for every file, `needs`, the oldest form a reader must
// know to use it. A later Offlane that adds to a file in a way older ones
// can still use keeps those numbers as they are, and only raises them for a
// change that would mislead an older one.
//
// No Electron import, so unit tests can load it.
import {
  existsSync,
  linkSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { link, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

/** How a file says which form it is in. */
export interface Form {
  /** The key holding its form's number, if it has one. */
  marker?: 'v' | 'version';
  /** The newest form this Offlane knows. 1 if not given. */
  known?: number;
  /** What it holds at its top: an object (the default) or a list. */
  shape?: 'object' | 'list';
}

/** What reading a kept file found. */
export type Judged =
  /** Its contents, of a form this Offlane knows. */
  | { state: 'read'; value: unknown }
  /** A newer Offlane saved it, in a form this one doesn't know. */
  | { state: 'newer' }
  /** It can't be read at all: empty, cut short, or not what it should be. */
  | { state: 'unreadable' };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * What a value read from a kept file is, by its form. Only the numbers are
 * looked at: whether its contents are right is for its own reader to say.
 * Pure, so it is tested alone.
 */
export function judgeValue(value: unknown, form: Form = {}): Judged {
  const known = form.known ?? 1;
  if (form.shape === 'list') {
    if (Array.isArray(value)) return { state: 'read', value };
    // A list that became an object in a later form says so as any object.
    if (isObject(value) && isCount(value.needs) && value.needs > known) {
      return { state: 'newer' };
    }
    return { state: 'unreadable' };
  }
  if (!isObject(value)) return { state: 'unreadable' };
  if (isCount(value.needs) && value.needs > known) return { state: 'newer' };
  if (form.marker) {
    const number = value[form.marker];
    // No form was ever numbered 0, so one that says so isn't one of ours.
    if (!isCount(number) || number < 1) return { state: 'unreadable' };
    if (number > known) return { state: 'newer' };
  }
  return { state: 'read', value };
}

/** What JSON text read from a kept file is. Never throws. */
export function judgeText(text: string, form: Form = {}): Judged {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { state: 'unreadable' };
  }
  return judgeValue(value, form);
}

/** The highest first byte taken for a way of sealing: they count up from
 *  1, so a byte past this is damage, never a newer Offlane's. */
const MOST_SEALING = 15;

/** Whether a sealed file's first byte says a newer way of sealing it: told
 *  before any key is looked for, as a newer one may need another. */
export const sealedNewer = (sealed: Uint8Array, sealing = 1) =>
  sealed.length > 0 && sealed[0] > sealing && sealed[0] <= MOST_SEALING;

/**
 * What a sealed file is: its first byte says how it was sealed, readable
 * without the key, so a newer way of sealing is told apart from damage.
 * Sealed in a way this Offlane knows, it is opened with `unseal` (which
 * throws if it can't be) and judged as JSON. Never throws.
 */
export function judgeSealed(
  sealed: Uint8Array,
  unseal: (data: Uint8Array) => Buffer,
  form: Form = {},
  sealing = 1,
): Judged {
  if (sealedNewer(sealed, sealing)) return { state: 'newer' };
  let text: string;
  try {
    text = unseal(sealed).toString('utf8');
  } catch {
    return { state: 'unreadable' };
  }
  return judgeText(text, form);
}

/** What was found on the disk, once anything unreadable was set aside. */
export type Opened =
  /** There is no file: the part starts fresh, and may be saved. */
  | { state: 'missing' }
  /** Its contents, of a form this Offlane knows. */
  | { state: 'read'; value: unknown }
  /** It is to be left as it is: the part goes on with defaults, and is
   *  saved nowhere until this Offlane is updated or started again. */
  | { state: 'held' }
  /** It couldn't be read, and was set aside: the part starts fresh, and
   *  may be saved. */
  | { state: 'setAside' };

/** The name a file is set aside under: beside it, and never one in use. */
export const asideName = (file: string, now: number, tries = 1) =>
  tries === 1
    ? `${file}.unreadable-${now}`
    : `${file}.unreadable-${now}-${tries}`;

/** How many names in one millisecond are tried before giving up. */
const ASIDE_TRIES = 100;

/** Moves `file` aside under a name no copy has yet, never replacing one: a
 *  second file set aside in the same millisecond gets the next name. A link
 *  is made first, as only it refuses a name that is taken; where the disk
 *  can't link, a name nothing has is moved to instead. */
function moveAsideSync(file: string, now: number): void {
  for (let tries = 1; tries <= ASIDE_TRIES; tries += 1) {
    const target = asideName(file, now, tries);
    try {
      linkSync(file, target);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'EEXIST') continue;
      if (code === 'ENOENT') throw error;
      if (existsSync(target)) continue;
      renameSync(file, target);
      return;
    }
    unlinkSync(file);
    return;
  }
  throw Object.assign(new Error('No free name'), { code: 'EEXIST' });
}

/** As moveAsideSync, without blocking. */
async function moveAside(file: string, now: number): Promise<void> {
  for (let tries = 1; tries <= ASIDE_TRIES; tries += 1) {
    const target = asideName(file, now, tries);
    try {
      await link(file, target);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'EEXIST') continue;
      if (code === 'ENOENT') throw error;
      if (existsSync(target)) continue;
      await rename(file, target);
      return;
    }
    await unlink(file);
    return;
  }
  throw Object.assign(new Error('No free name'), { code: 'EEXIST' });
}

/** Whether `name`, in a file's folder, is a copy of `base` set aside. */
export const isAsideOf = (name: string, base: string) =>
  name.startsWith(`${base}.unreadable-`);

const errorCode = (error: unknown) =>
  String((error as NodeJS.ErrnoException)?.code ?? 'error');

/** A short name for a log: never the whole path, which holds the person's
 *  name. */
const shortName = (file: string) =>
  `${path.basename(path.dirname(file))}/${path.basename(file)}`;

/**
 * The files found in a newer form this run, and who is told of them. The
 * first is said at once, every one after it only in the log: the person is
 * told once.
 */
class NewerFiles {
  private readonly names = new Set<string>();
  private listener: (() => void) | null = null;
  private told = false;

  /** Notes one, and tells of it if nobody was told yet. */
  note(file: string): void {
    const name = shortName(file);
    if (this.names.has(name)) return;
    this.names.add(name);
    console.error(
      `[storage] ${name} was saved by a newer Offlane. It is left as it is, and isn't saved until Offlane is updated.`,
    );
    this.tell();
  }

  /** Who is told, once, of the first found, or of those found before. */
  listen(listener: () => void): void {
    this.listener = listener;
    if (this.names.size > 0) this.tell();
  }

  /** Those found, by short name: for diagnostics and tests. */
  list(): string[] {
    return [...this.names];
  }

  /** Forgets them all, and who was told: for tests. */
  reset(): void {
    this.names.clear();
    this.listener = null;
    this.told = false;
  }

  private tell(): void {
    if (this.told || !this.listener) return;
    this.told = true;
    try {
      this.listener();
    } catch (error) {
      console.error(
        `[storage] Couldn't tell of a newer file: ${errorCode(error)}`,
      );
    }
  }
}

/** The one list of files found in a newer form, for the whole core. */
export const newerFiles = new NewerFiles();

/** What the words are when the person is told. */
export const NEWER_NOTE = {
  title: 'Update Offlane',
  body: 'Some of your settings were saved by a newer version of Offlane. They’re left as they are, and changes to them won’t be kept until you update.',
} as const;

/** Said when a change is refused, as it couldn't be kept and leaving it
 *  half-kept would mislead: where a part can't simply run with defaults. */
export const HELD_CHANGE =
  'This was chosen in a newer version of Offlane. Update Offlane to change it.';

/** Sets aside a file that couldn't be read, or says why it couldn't be. */
function judgedAside(file: string, moved: Error | null): Opened {
  if (!moved || errorCode(moved) === 'ENOENT') {
    if (!moved) {
      console.error(
        `[storage] ${shortName(file)} couldn't be read, and was set aside.`,
      );
    }
    return { state: 'setAside' };
  }
  console.error(
    `[storage] ${shortName(file)} couldn't be read or set aside (${errorCode(moved)}). It isn't saved until Offlane starts again.`,
  );
  return { state: 'held' };
}

function opened(file: string, judged: Judged): Opened | null {
  if (judged.state === 'read') return judged;
  if (judged.state === 'newer') {
    newerFiles.note(file);
    return { state: 'held' };
  }
  return null;
}

/** A read the disk refused, rather than a file that isn't there. */
function refused(file: string, error: unknown): Opened {
  // A file where a folder should be: nothing can be there to lose, and a
  // write says plainly that it failed.
  const code = errorCode(error);
  if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'missing' };
  console.error(
    `[storage] ${shortName(file)} couldn't be opened (${errorCode(error)}). It isn't saved until Offlane starts again.`,
  );
  return { state: 'held' };
}

/**
 * Reads a kept JSON file: its contents if they can be used, or what to do
 * instead. A file that can't be read is set aside before this returns, so
 * nothing written after it can take its place.
 */
export function openKeptSync(
  file: string,
  form: Form = {},
  now: () => number = Date.now,
): Opened {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    return refused(file, error);
  }
  return openTextSync(file, text, form, now);
}

/** As openKeptSync, with the file's text already read. */
export function openTextSync(
  file: string,
  text: string,
  form: Form = {},
  now: () => number = Date.now,
): Opened {
  const judged = opened(file, judgeText(text, form));
  if (judged) return judged;
  return setAsideSync(file, now);
}

/** Sets aside a kept file that couldn't be read. */
export function setAsideSync(file: string, now: () => number = Date.now) {
  try {
    moveAsideSync(file, now());
    return judgedAside(file, null);
  } catch (error) {
    return judgedAside(file, error as Error);
  }
}

/** As openKeptSync, without blocking. */
export async function openKept(
  file: string,
  form: Form = {},
  now: () => number = Date.now,
): Promise<Opened> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    return refused(file, error);
  }
  const judged = opened(file, judgeText(text, form));
  if (judged) return judged;
  return setAside(file, now);
}

/** Sets aside a kept file that couldn't be read, without blocking. */
export async function setAside(
  file: string,
  now: () => number = Date.now,
): Promise<Opened> {
  try {
    await moveAside(file, now());
    return judgedAside(file, null);
  } catch (error) {
    return judgedAside(file, error as Error);
  }
}

/** Notes a kept file found in a newer form, by a reader that judged it
 *  itself (a sealed file says its form in its first byte). */
export const noteNewer = (file: string) => newerFiles.note(file);
