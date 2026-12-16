// SPDX-License-Identifier: GPL-3.0-or-later
// Which files an AI app may name, and where its results go. An AI app can be
// talked into asking for anything ("extract the text of ~/.ssh/id_ed25519"),
// so a path it sends is only a request: it is followed through every link to
// where it really is, must lie inside a folder the person gave that app, and
// must not be somewhere Offlane never opens, whatever was granted. The file
// is then opened, and the opened file must be the very one that was checked,
// so swapping a link or a file between the check and the open is caught.
//
// Every refusal says why in plain words and never repeats the path, so an
// error can't be used to learn what is on the disk outside the grant.
//
// No Electron import.
import { constants, type Stats } from 'node:fs';
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  realpath,
} from 'node:fs/promises';
import path from 'node:path';

import type { Grant } from '../../shared/core/grants';
import { type FolderInUse, inSupport } from '../../shared/folder/keptOut';
import { outputFolder } from '../tools/outputFolder';

/** Why a path was refused, for tests and the audit log. The words shown to
 *  the person are the error's message. */
export type PathRefusal =
  | 'no-access'
  | 'malformed'
  | 'outside'
  | 'never'
  | 'hidden'
  | 'missing'
  | 'not-a-file'
  | 'linked'
  | 'empty'
  | 'too-large'
  | 'changed'
  | 'not-allowed'
  | 'too-many';

const words: Record<PathRefusal, string> = {
  'no-access': 'This app hasn’t been given any files.',
  malformed: 'That isn’t a file Offlane can use.',
  outside: 'That file isn’t in a folder this app was given.',
  never: 'Offlane never opens files there.',
  hidden: 'Offlane doesn’t open hidden files.',
  missing: 'That file isn’t there.',
  'not-a-file': 'That isn’t a file Offlane can use.',
  linked: 'Offlane can’t open a file that is linked from elsewhere.',
  empty: 'That file is empty.',
  'too-large': 'That file is too large for this tool.',
  changed: 'That file changed while Offlane was opening it.',
  'not-allowed': 'Offlane isn’t allowed to open that file.',
  'too-many': 'That’s too many files at once.',
};

/** A refusal whose message is fit to show the person, and the app, as it is. */
export class PathError extends Error {
  readonly reason: PathRefusal;
  constructor(reason: PathRefusal) {
    super(words[reason]);
    this.reason = reason;
  }
}

const refuse = (reason: PathRefusal): never => {
  throw new PathError(reason);
};

/** What a grant brings to the check: whether it may name files at all, and
 *  the folders it may name them in. */
export type GrantFiles = Pick<Grant, 'scopes' | 'folders'>;

export type InputRules = {
  grant: GrantFiles;
  /** The person's home folder. */
  home: string;
  /** Offlane's own data folder, which no grant may read from. */
  userData: string;
  /** More folders never to open from, such as the socket's own. */
  alsoRefused?: readonly string[];
  /** The Offlane folder in use, if any: its `support` is never opened,
   *  whatever folder was granted. */
  offlaneFolder?: FolderInUse | null;
  /** The tool's own size limit, in bytes; none when not given. */
  maxBytes?: number;
};

/** Folders under the home folder that are never opened, whatever was
 *  granted: secrets, settings and every app's own data. */
const refusedInHome = ['Library', '.ssh', '.gnupg', '.aws', '.config'];

/** Keychains outside the home folder. */
const refusedEverywhere = ['/Library/Keychains', '/System/Library/Keychains'];

/** The longest path macOS opens, in bytes. */
const longestPath = 1024;

/** How many files one call may name. */
export const mostInputs = 100;

/** Control characters, and the marks that turn text around or hide it: a
 *  name holding a new line could pass for two lines of a log or a result. */
const unprintable = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * The path as sent, checked for shape alone: absolute, printable, not too
 * long, and with no `.` or `..` in it. An AI app has no need for either,
 * and refusing them leaves only one way to read a path.
 */
export function inputPath(raw: unknown): string {
  if (
    typeof raw !== 'string' ||
    !raw.startsWith('/') ||
    Buffer.byteLength(raw) > longestPath ||
    unprintable.test(raw)
  ) {
    return refuse('malformed');
  }
  const parts = raw.split('/').slice(1);
  if (parts.some((part) => part === '.' || part === '..')) {
    return refuse('malformed');
  }
  return raw.replace(/\/+/g, '/');
}

/**
 * A path as compared with the refused places: in one Unicode form and one
 * case. Most Macs' disks ignore case, so `~/library` is `~/Library`; folding
 * both sides can only refuse more, never let more through.
 */
const folded = (value: string) => value.normalize('NFD').toLowerCase();

/** Whether `file` is `dir` or inside it, comparing exactly as given. */
export function within(file: string, dir: string): boolean {
  if (dir === '/') return file.startsWith('/');
  return file === dir || file.startsWith(`${dir}/`);
}

/** Whether a component of `file` (or `file` itself) is hidden. */
export const hidden = (file: string) =>
  file.split('/').some((part) => part.startsWith('.'));

/**
 * The places a grant never reads from, as they really are on this disk.
 * A place that isn't there is kept as written, so it is refused all the
 * same should it appear later.
 */
async function refusedPlaces(rules: InputRules): Promise<string[]> {
  const places = [
    ...refusedInHome.map((name) => path.join(rules.home, name)),
    ...refusedEverywhere,
    rules.userData,
    ...(rules.alsoRefused ?? []),
  ];
  const real = await Promise.all(
    places.map((place) => realpath(place).catch(() => null)),
  );
  return [...new Set([...places, ...real.filter((p) => p !== null)])].map(
    folded,
  );
}

/** The granted folders as they really are now; one that has gone, or that
 *  is now the top of the disk, grants nothing. */
async function realFolders(folders: readonly string[]): Promise<string[]> {
  const real = await Promise.all(
    folders.map((folder) => realpath(folder).catch(() => null)),
  );
  return real.filter((folder): folder is string => !!folder && folder !== '/');
}

/** What was found when a path was checked: where it really is, and which
 *  file was there. */
export type CheckedInput = {
  /** The path with every link followed. */
  path: string;
  dev: number;
  ino: number;
};

/** The file's kind and size, refused as `rules` say. */
function fileFacts(stats: Stats, maxBytes: number | undefined): void {
  if (!stats.isFile()) refuse('not-a-file');
  // Following links can't see through a hard link: the same file may also
  // have a name in a folder that was never granted.
  if (stats.nlink !== 1) refuse('linked');
  if (stats.size === 0) refuse('empty');
  if (maxBytes !== undefined && stats.size > maxBytes) refuse('too-large');
}

const missingCodes = new Set(['ENOENT', 'ENOTDIR']);
const loopCodes = new Set(['ELOOP', 'EMLINK']);

/** A file error as a refusal, without the path Node puts in its own. */
function fileRefusal(error: unknown, otherwise: PathRefusal): PathError {
  if (error instanceof PathError) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code ?? '';
  if (missingCodes.has(code)) return new PathError('missing');
  if (code === 'EACCES' || code === 'EPERM') {
    return new PathError('not-allowed');
  }
  if (loopCodes.has(code)) return new PathError('changed');
  return new PathError(otherwise);
}

/**
 * Checks a path an AI app sent, without opening it: its shape, where it
 * really is, that it lies in one of the grant's folders and in no refused
 * place, and that it is a plain file of a size the tool takes.
 */
export async function checkInput(
  raw: unknown,
  rules: InputRules,
): Promise<CheckedInput> {
  if (!rules.grant.scopes.includes('files.granted')) refuse('no-access');
  const asked = inputPath(raw);
  const folders = await realFolders(rules.grant.folders);
  if (folders.length === 0) refuse('no-access');
  let real: string;
  try {
    real = await realpath(asked);
  } catch (error) {
    throw fileRefusal(error, 'missing');
  }
  if (!folders.some((folder) => within(real, folder))) refuse('outside');
  const refused = await refusedPlaces(rules);
  const realFolded = folded(real);
  if (refused.some((place) => within(realFolded, place))) refuse('never');
  // Offlane's own part of its folder, reached either way.
  const offlane = rules.offlaneFolder ?? null;
  if (inSupport(asked, offlane) || inSupport(real, offlane)) refuse('never');
  // Hidden on the way there (a link named like a dot file) or where it
  // ends up: both are refused.
  if (hidden(asked) || hidden(real)) refuse('hidden');
  let stats: Stats;
  try {
    stats = await lstat(real);
  } catch (error) {
    throw fileRefusal(error, 'missing');
  }
  fileFacts(stats, rules.maxBytes);
  return { path: real, dev: stats.dev, ino: stats.ino };
}

/**
 * A granted file, open and checked: the path the queue is given, and the
 * open file it was checked against. Close it once the job no longer needs it.
 */
export type HeldInput = {
  /** The file's real path, which the job is given. */
  path: string;
  size: number;
  dev: number;
  ino: number;
  /** The open file, for work that can read from it rather than the path. */
  handle: FileHandle;
  /**
   * Whether the path still names the file that was opened. Asked again just
   * before a program is given the path, since a program opens by path.
   */
  stillSame: () => Promise<boolean>;
  close: () => Promise<void>;
};

/** Opening flags: read only, never through a link at the end, never
 *  waiting on a pipe, never taking a terminal. */
const openFlags =
  constants.O_RDONLY |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK |
  constants.O_NOCTTY;

const sameFile = (a: { dev: number; ino: number }, b: Stats) =>
  a.dev === b.dev && a.ino === b.ino;

/**
 * Opens a checked file and makes sure it is the one that was checked: the
 * open file's device and inode match those found by the check, the path
 * still leads there, and the open file is still a plain file with one name
 * and a size the tool takes.
 */
export async function openChecked(
  checked: CheckedInput,
  maxBytes?: number,
): Promise<HeldInput> {
  let handle: FileHandle;
  try {
    handle = await open(checked.path, openFlags);
  } catch (error) {
    throw fileRefusal(error, 'changed');
  }
  try {
    const opened = await handle.stat();
    if (!sameFile(checked, opened)) refuse('changed');
    fileFacts(opened, maxBytes);
    const stillSame = async () => {
      try {
        const [now, there] = await Promise.all([
          realpath(checked.path),
          lstat(checked.path),
        ]);
        return now === checked.path && sameFile(checked, there);
      } catch {
        return false;
      }
    };
    if (!(await stillSame())) refuse('changed');
    let closed = false;
    return {
      path: checked.path,
      size: opened.size,
      dev: opened.dev,
      ino: opened.ino,
      handle,
      stillSame,
      close: async () => {
        if (closed) return;
        closed = true;
        await handle.close().catch(() => {});
      },
    };
  } catch (error) {
    await handle.close().catch(() => {});
    throw fileRefusal(error, 'changed');
  }
}

/** Checks a path an AI app sent and opens it: `checkInput`, then
 *  `openChecked`. */
export async function openGrantedInput(
  raw: unknown,
  rules: InputRules,
): Promise<HeldInput> {
  const checked = await checkInput(raw, rules);
  return openChecked(checked, rules.maxBytes);
}

/**
 * Every path of one call, opened, or none: if one is refused, those already
 * opened are closed and the refusal is passed on.
 */
export async function openGrantedInputs(
  raw: unknown,
  rules: InputRules,
): Promise<HeldInput[]> {
  if (!Array.isArray(raw) || raw.length === 0) refuse('malformed');
  const list = raw as unknown[];
  if (list.length > mostInputs) refuse('too-many');
  const held: HeldInput[] = [];
  try {
    for (const one of list) held.push(await openGrantedInput(one, rules));
  } catch (error) {
    await closeAll(held);
    throw error;
  }
  // The same file named twice would be worked on twice.
  const seen = new Set(held.map((one) => `${one.dev}:${one.ino}`));
  if (seen.size !== held.length) {
    await closeAll(held);
    refuse('malformed');
  }
  return held;
}

export async function closeAll(held: readonly HeldInput[]): Promise<void> {
  await Promise.all(held.map((one) => one.close()));
}

/** The folder inside the save folder that every AI app's results go into. */
export const resultsFolderName = 'Offlane';

/**
 * The name of a grant's own results folder. A grant's name is already kept
 * free of slashes, colons and a leading dot; this checks again, since the
 * name becomes part of a path, and falls back to the grant's id.
 */
export function grantFolderName(grant: Pick<Grant, 'id' | 'name'>): string {
  const name = grant.name.trim();
  const fine =
    name !== '' &&
    !name.startsWith('.') &&
    !/[/:\\]/.test(name) &&
    !unprintable.test(name) &&
    Buffer.byteLength(name) <= 255;
  return fine ? name : grant.id;
}

export type OutputRules = {
  grant: Pick<Grant, 'id' | 'name' | 'outputs'>;
  /** The person's save folder. */
  saveDir: string;
  /** The job's inputs, as held: results may go beside them if allowed. */
  inputs: readonly Pick<HeldInput, 'path'>[];
  /** Whether results can be written in a folder. */
  writable: (dir: string) => boolean;
  /** The Offlane folder in use, if any: no result goes in its `support`. */
  offlaneFolder?: FolderInUse | null;
};

/**
 * Where a grant's job saves: `<save folder>/Offlane/<grant name>/`, made if
 * need be, or, when the person allowed it for this grant, beside its inputs
 * (which were checked to be in its folders), falling back to its own folder
 * as a job of the app's would to the save folder. The folder made must be
 * where it was meant to be, not somewhere a link leads.
 */
export async function grantOutputFolder(
  rules: OutputRules,
): Promise<{ dir: string; note?: string }> {
  const saveDir = await realpath(rules.saveDir).catch(() =>
    refuse('not-allowed'),
  );
  const own = path.join(
    saveDir,
    resultsFolderName,
    grantFolderName(rules.grant),
  );
  // A save folder inside Offlane's own part of its folder is never written
  // in by an AI app's job, whatever led it there.
  const offlane = rules.offlaneFolder ?? null;
  if (inSupport(rules.saveDir, offlane) || inSupport(own, offlane)) {
    refuse('not-allowed');
  }
  const place = rules.grant.outputs === 'beside' ? 'beside' : 'folder';
  const inputs = rules.inputs.map((one) => one.path);
  if (place === 'beside') {
    const chosen = outputFolder({
      inputs,
      isFile: () => true,
      place,
      saveDir: own,
      temporary: () => false,
      writable: rules.writable,
    });
    if (chosen.dir !== own) {
      if (inSupport(chosen.dir, offlane)) return { dir: await ownFolder(own) };
      // Where and what it says, without why: an AI app's folder is its own.
      return chosen.note
        ? { dir: chosen.dir, note: chosen.note }
        : { dir: chosen.dir };
    }
    const made = await ownFolder(own);
    return chosen.note ? { dir: made, note: chosen.note } : { dir: made };
  }
  return { dir: await ownFolder(own) };
}

/** Makes a grant's own results folder and checks it is really there. */
async function ownFolder(own: string): Promise<string> {
  try {
    await mkdir(own, { recursive: true });
    const [real, stats] = await Promise.all([realpath(own), lstat(own)]);
    if (real !== own || !stats.isDirectory()) refuse('not-allowed');
    return own;
  } catch (error) {
    throw fileRefusal(error, 'not-allowed');
  }
}
