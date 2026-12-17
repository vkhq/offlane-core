// SPDX-License-Identifier: GPL-3.0-or-later
// A look inside an Offlane folder that is already in use, before this Mac
// opens it: which Mac uses it and that Mac's name, whether it has a
// password, how many things each part holds, and whether the copy that came
// over is incomplete, as `contents.json` says what each part should hold.
// Nothing is opened that is locked, and nothing is written: the folder may
// still be another Mac's. Every file is read as untrusted.
//
// The folder's owner counts what each part holds the same way as it opens
// the folder, so the two can never disagree on what is missing.
//
// No Electron import: everything is passed in, so tests run under Node.
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

import type { FolderInside } from '../../shared/folder/api';
import { withinDepth } from '../../shared/folder/envelope';
import { KINDS, type Kind } from '../../shared/folder/kinds';
import { SCRIPTS, SUPPORT, SUPPORT_FILES } from '../../shared/folder/layout';
import {
  ONE_FILES,
  type OneFile,
  oneFilePath,
  readOneFile,
} from '../../shared/folder/oneFiles';
import { shortParts, shortWords } from '../../shared/folder/opening';
import {
  CONTENTS_PATH,
  contentsName,
  type FolderFile,
  readFolderFile,
} from '../../shared/folder/saving';
import {
  decideVersion,
  folderNeeds,
  neededOfflane,
  readVersionFile,
} from '../../shared/folder/version';
import { MAX_LISTED } from './disk';
import { checkFolder } from './place';
import type { FolderWriter } from './writer';
import { folderOps } from './writer';

/** The most `contents.json` is read to: it holds only counts. */
const MAX_CONTENTS_BYTES = 256 * 1024;

/** How many files each part holds now, by its name in `contents.json`. A
 *  kind with more files than are read isn't counted, as its count isn't
 *  known; nor is a part that is one file whose place holds something that
 *  can't be read as a file. */
export async function countHeld(
  writer: Pick<FolderWriter, 'list' | 'load'>,
  scripts: number | null,
): Promise<Map<string, number>> {
  const held = new Map<string, number>();
  for (const kind of Object.keys(KINDS) as Kind[]) {
    const listed = await writer.list(kind);
    if (!listed.more) held.set(contentsName(kind), listed.ids.length);
  }
  for (const file of Object.keys(ONE_FILES) as OneFile[]) {
    try {
      const loaded = await writer.load(oneFilePath(file));
      held.set(contentsName(file), loaded.status === 'missing' ? 0 : 1);
    } catch {
      // A link or a folder in its place: left uncounted, and left alone.
    }
  }
  if (scripts !== null) held.set(SCRIPTS, scripts);
  return held;
}

/** What `contents.json` says, read as untrusted; null where it can't be
 *  read, which says nothing is missing. */
export async function readContents(
  writer: Pick<FolderWriter, 'load'>,
): Promise<unknown> {
  try {
    const loaded = await writer.load(CONTENTS_PATH);
    if (loaded.status !== 'ok' || loaded.text.length > MAX_CONTENTS_BYTES) {
      return null;
    }
    const raw: unknown = JSON.parse(loaded.text);
    return withinDepth(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** How many files `support/scripts` holds, as the launcher counts them:
 *  every entry that isn't hidden or a folder. Null where it can't be read,
 *  or is a link. */
export async function countScripts(root: string): Promise<number | null> {
  const dir = path.join(root, SUPPORT, SCRIPTS);
  try {
    const info = await lstat(dir);
    if (!info.isDirectory()) return info.isSymbolicLink() ? null : 0;
  } catch {
    return 0;
  }
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  let count = 0;
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const info = await lstat(path.join(dir, name)).catch(() => null);
    if (info && !info.isDirectory()) count += 1;
    if (count >= MAX_LISTED) break;
  }
  return count;
}

/** Reads a small readable JSON file in `support`; null where it can't. */
async function readJson(
  writer: Pick<FolderWriter, 'load'>,
  relative: string,
): Promise<unknown> {
  try {
    const loaded = await writer.load(relative);
    if (loaded.status !== 'ok' || loaded.text.length > MAX_CONTENTS_BYTES) {
      return null;
    }
    const raw: unknown = JSON.parse(loaded.text);
    return withinDepth(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** The folder's own file at `root`, read as untrusted; null where it
 *  can't be read or isn't sound. */
export async function readOwnFile(
  root: string,
  writer: Pick<FolderWriter, 'load'> = folderOps(root),
): Promise<FolderFile | null> {
  return readFolderFile(
    await readJson(writer, `${SUPPORT}/${SUPPORT_FILES.folder}`),
  );
}

export interface LookOptions {
  /** This Mac's id, to tell whether the folder names this Mac. */
  macId?: () => Promise<string>;
  /** This Offlane's version, to say which one a newer folder needs. */
  appVersion: string;
  /** For tests: the disk's work. */
  writer?: Pick<FolderWriter, 'list' | 'load'>;
}

/**
 * What the Offlane folder at `root` holds, for the person to see before it
 * is opened here; null where it isn't an Offlane folder that can be read
 * now. Never writes, and never opens what is locked.
 */
export async function lookInside(
  root: string,
  options: LookOptions,
): Promise<FolderInside | null> {
  const check = await checkFolder(root);
  if (check.state !== 'ready') return null;
  const writer = options.writer ?? folderOps(root);
  const own = await readOwnFile(root, writer);
  if (!own || own.id !== check.id) return null;
  let thisMac: string | null = null;
  try {
    thisMac = (await options.macId?.()) ?? null;
  } catch {
    thisMac = null;
  }
  const usedBy =
    own.usedBy === null
      ? 'none'
      : thisMac !== null && own.usedBy === thisMac
        ? 'this'
        : thisMac === null
          ? 'unknown'
          : 'other';

  // Another Mac's own settings, which this Mac can be set up like; this
  // Mac's own are never offered.
  let otherMac: { savedAt: number } | null = null;
  const mine = await readJson(writer, oneFilePath('thisMac'));
  const read = readOneFile(mine, 'thisMac');
  if (read.status === 'ok') {
    const mac = read.read.value.mac;
    if (typeof mac === 'string' && mac !== thisMac) {
      otherMac = { savedAt: read.read.changed };
    }
  }

  let held: Map<string, number>;
  try {
    held = await countHeld(writer, await countScripts(root));
  } catch {
    return null;
  }
  const short = shortParts(await readContents(writer), held);
  const said = shortWords(short);

  const version = readVersionFile(check.version);
  const decided = decideVersion(version);
  const needs = folderNeeds({
    version: version?.version ?? null,
    needsOfflane: neededOfflane(check.version),
    newer: 0,
    whole: decided.action === 'newer',
    appVersion: options.appVersion,
  });

  return {
    usedBy,
    // Only of a Mac the folder names, as the name is that Mac's.
    ...(usedBy !== 'none' && own.macName !== null
      ? { macName: own.macName }
      : {}),
    locked: own.keyLock !== undefined && own.keyLock !== null,
    holds: [...held]
      .filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    short,
    ...(said === null ? {} : { shortWords: said }),
    setUpLike: otherMac !== null,
    ...(otherMac && otherMac.savedAt > 0 ? { savedAt: otherMac.savedAt } : {}),
    ...(version ? { version: version.version } : {}),
    ...(needs ? { needs } : {}),
  };
}
