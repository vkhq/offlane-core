// SPDX-License-Identifier: GPL-3.0-or-later
// Snapshots of the working copy, made before anything is taken in from the
// Offlane folder, so that nothing that was on this Mac is lost to what a
// folder held. The last few are kept, on this Mac only, in the core's own
// folder for its notes on the Offlane folder.
//
// A snapshot holds each item as its kind gave it, and much of that is
// private, so every item is sealed with a key made for that snapshot alone,
// and that key is kept wrapped by this Mac's Keychain (the sealer passed
// in). A snapshot is put together under a hidden name and given its own
// name only once whole, so one cut short by a stop is never taken for one,
// and is cleared away at the next.
//
// No Electron import, so unit tests load it.
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import { isItemId, isKind } from '../../shared/folder/kinds';
import { isOneFile, WHOLE } from '../../shared/folder/oneFiles';
import { isPart, type Part } from '../../shared/folder/saving';
import type { KeySealer } from '../launcher/db';
import { FOLDER_KEY_BYTES } from './key';
import { lockFile, MAX_LOCKED_BYTES, openLocked } from './lockedFile';

/** The folder snapshots are kept in, in the core's notes folder. */
export const SNAPSHOTS_DIR = 'snapshots';

/** How many are kept. */
export const KEPT_SNAPSHOTS = 5;

/** A snapshot's wrapped key, in its folder. */
const KEY_FILE = 'key';
/** What starts the name of one being put together. */
const MAKING = '.making-';
/** A snapshot's name: when it was made, then a few random characters. */
const NAME = /^\d{8}T\d{9}Z-[0-9a-f]{8}$/;

/** One item, as its kind gave it; a part that is one file is one item,
 *  whose id is WHOLE. */
export interface SnapshotItem {
  kind: Part;
  id: string;
  text: string;
}

/** Whether `id` can name an item of `part` in a snapshot. */
const isSnapshotId = (part: Part, id: unknown): id is string =>
  isOneFile(part) ? id === WHOLE : isKind(part) && isItemId(part, id);

/** The kind a snapshot's sealed file is tied to, so it is never taken for
 *  one of the folder's own. */
const sealedKind = (kind: Part) => `snapshot.${kind}`;

/** A snapshot's name for a time: sorts as the times do. */
const nameFor = (at: number) =>
  `${new Date(at)
    .toISOString()
    .replace(/[-:.]/g, '')
    .replace(/Z$/, '')}Z-${randomBytes(4).toString('hex')}`;

/** Writes a new file that only this user can read. */
async function writeNew(file: string, bytes: Uint8Array): Promise<void> {
  const handle = await open(
    file,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The snapshots kept in `dir`, newest first. Nothing is opened. */
export async function listSnapshots(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(path.join(dir, SNAPSHOTS_DIR));
  } catch {
    return [];
  }
  return names
    .filter((name) => NAME.test(name))
    .sort()
    .reverse();
}

/**
 * Makes a snapshot of `items` in `dir`, the core's notes folder, and keeps
 * only the newest few. Gives its name. A failure leaves nothing of it
 * behind, and throws: whoever asked for it must not go on to take anything
 * in.
 */
export async function makeSnapshot(
  dir: string,
  sealer: KeySealer,
  items: Iterable<SnapshotItem> | AsyncIterable<SnapshotItem>,
  now: () => number = Date.now,
): Promise<string> {
  const top = path.join(dir, SNAPSHOTS_DIR);
  await mkdir(top, { recursive: true, mode: 0o700 });
  const name = nameFor(now());
  const making = path.join(top, `${MAKING}${name}`);
  try {
    await mkdir(making, { mode: 0o700 });
    const key = randomBytes(FOLDER_KEY_BYTES);
    const wrapped = await sealer.encrypt(key.toString('base64'));
    await writeNew(path.join(making, KEY_FILE), wrapped);
    const made = new Set<Part>();
    for await (const item of items) {
      if (!isPart(item.kind) || !isSnapshotId(item.kind, item.id)) continue;
      if (!made.has(item.kind)) {
        await mkdir(path.join(making, item.kind), { mode: 0o700 });
        made.add(item.kind);
      }
      await writeNew(
        path.join(making, item.kind, `${item.id}.locked`),
        lockFile(
          Buffer.from(item.text, 'utf8'),
          key,
          { kind: sealedKind(item.kind), id: item.id },
          { format: 1, needs: 1 },
        ),
      );
    }
    await rename(making, path.join(top, name));
  } catch (error) {
    await rm(making, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  await prune(top);
  return name;
}

/** Clears away snapshots cut short, and all but the newest few. */
async function prune(top: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(top);
  } catch {
    return;
  }
  const whole = names.filter((each) => NAME.test(each)).sort();
  const gone = [
    ...names.filter((each) => each.startsWith(MAKING)),
    ...whole.slice(0, Math.max(0, whole.length - KEPT_SNAPSHOTS)),
  ];
  for (const each of gone) {
    await rm(path.join(top, each), { recursive: true, force: true }).catch(
      () => {},
    );
  }
}

/** Reads a small file without following a link. */
async function readFileNoLink(file: string, max: number): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > max) throw new Error('Not a snapshot.');
    return await handle.readFile();
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * The items of one snapshot, by kind and id. An item that can't be opened
 * is left out and counted; a snapshot whose key can't be unwrapped throws.
 */
export async function readSnapshot(
  dir: string,
  name: string,
  sealer: KeySealer,
): Promise<{ items: SnapshotItem[]; unreadable: number }> {
  if (!NAME.test(name)) throw new Error('Not a snapshot.');
  const at = path.join(dir, SNAPSHOTS_DIR, name);
  const info = await lstat(at);
  if (!info.isDirectory()) throw new Error('Not a snapshot.');
  const wrapped = await readFileNoLink(path.join(at, KEY_FILE), 64 * 1024);
  const key = Buffer.from(await sealer.decrypt(wrapped), 'base64');
  if (key.length !== FOLDER_KEY_BYTES) throw new Error('Not a snapshot.');
  const items: SnapshotItem[] = [];
  let unreadable = 0;
  for (const kind of await readdir(at)) {
    if (kind === KEY_FILE) continue;
    if (!isPart(kind)) {
      unreadable += 1;
      continue;
    }
    for (const file of await readdir(path.join(at, kind))) {
      const id = file.replace(/\.locked$/, '');
      if (!file.endsWith('.locked') || !isSnapshotId(kind, id)) {
        unreadable += 1;
        continue;
      }
      try {
        const opened = openLocked(
          await readFileNoLink(path.join(at, kind, file), MAX_LOCKED_BYTES),
          key,
          { kind: sealedKind(kind), id },
        );
        if (!opened.ok) throw new Error('Not whole.');
        items.push({ kind, id, text: opened.content.toString('utf8') });
      } catch {
        unreadable += 1;
      }
    }
  }
  return { items, unreadable };
}
