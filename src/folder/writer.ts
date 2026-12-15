// SPDX-License-Identifier: GPL-3.0-or-later
// What the part that saves to the Offlane folder asks of the disk: check the
// folder, list one kind's files, read one, write one, delete one, and clear
// away what a stop left half-written. Locked files are sealed and opened
// here too, so what is private crosses to the disk already sealed.
//
// The same work is done two ways. `folderOps` does it where it is called,
// for tests that make a disk full or unplugged at each step. `threadWriter`
// does it on a thread of its own (./writerThread.ts), one piece at a time,
// so that a slow, sleeping or unplugged disk, or sealing a large picture,
// never holds up the core's main thread, and so the launcher. One piece at
// a time also means a disk that hangs holds at most one of the threads Node
// reads and writes files with.
//
// No Electron import, so unit tests load it.
import { type FileHandle, lstat, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

import { KINDS, type Kind } from '../../shared/folder/kinds';
import { type ItemFolder, SUPPORT } from '../../shared/folder/layout';
import {
  isOneFile,
  ONE_FILES,
  type OneFile,
} from '../../shared/folder/oneFiles';
import type { Part } from '../../shared/folder/saving';
import {
  type DiskSteps,
  FolderError,
  type FolderFault,
  faultOf,
  listHistoryDays,
  listItems,
  readSupportFile,
  realSteps,
  removeSupportFile,
  writeSupportFile,
} from './disk';
import { lockFile, openLocked } from './lockedFile';
import { checkFolder, type FolderCheck } from './place';

/** What sealing or opening one locked file needs: the folder's key, and
 *  what the file is, from its place: an item's kind and id, or `file` and
 *  the name of a part that is one file. */
export interface Sealing {
  key: Uint8Array;
  kind: string;
  id: string;
}

/** What reading one item's file found. */
export type Loaded =
  | { status: 'missing' }
  | { status: 'ok'; text: string }
  /** Locked in a way, or a form, this Offlane doesn't know. */
  | { status: 'newer'; needs: number }
  /** Cut short, changed, sealed with another key, or not text. */
  | { status: 'bad' };

/** What the part that saves asks of the disk. Each call may throw a
 *  FolderError; nothing else. */
export interface FolderWriter {
  check(): Promise<FolderCheck>;
  /** The ids of one kind's files, from their names; `more` when there were
   *  more than are read. */
  list(kind: Kind): Promise<{ ids: string[]; more: boolean }>;
  /** One file in `support`, as text; a locked one is opened with `sealing`.
   *  `relative` is from the Offlane folder. */
  load(relative: string, sealing?: Sealing): Promise<Loaded>;
  /** Writes one file whole, sealed first when `sealing` is given with the
   *  form it is in. Not written when it already holds the same. */
  save(
    relative: string,
    text: string,
    sealing?: Sealing & { format: number; needs: number },
  ): Promise<{ written: boolean }>;
  remove(relative: string): Promise<void>;
  /** Clears away what writes of one part's files left half-done, when a
   *  stop came between writing and swapping in; gives how many. Only ever
   *  called while nothing else writes. */
  tidy(part: Part): Promise<number>;
  /** Ends the thread, if there is one, and closes the files of writes
   *  still under way. Calls after this start it again. */
  close(): Promise<void>;
}

const strictText = new TextDecoder('utf-8', { fatal: true });

/** The disk's work, done where it is called. `steps` is for tests. */
export function folderOps(
  root: string,
  steps: DiskSteps = realSteps,
): FolderWriter {
  // The handles of writes still under way, closed by `close` should a disk
  // hang and a write never end, so none is left for the garbage collector.
  const held = new Set<FileHandle>();
  const load: FolderWriter['load'] = async (relative, sealing) => {
    const bytes = await readSupportFile(root, relative);
    if (bytes === null) return { status: 'missing' };
    let plain: Uint8Array = bytes;
    if (sealing) {
      const opened = openLocked(bytes, Buffer.from(sealing.key), {
        kind: sealing.kind,
        id: sealing.id,
      });
      if (!opened.ok) {
        // A later sealing doesn't say what it needs in a way this Offlane
        // can read, so it is taken as needing more than any form known.
        return opened.problem === 'newer'
          ? { status: 'newer', needs: Number.MAX_SAFE_INTEGER }
          : { status: 'bad' };
      }
      plain = opened.content;
    }
    try {
      return { status: 'ok', text: strictText.decode(plain) };
    } catch {
      return { status: 'bad' };
    }
  };
  return {
    check: () => checkFolder(root),
    async list(kind) {
      const listing =
        kind === 'history'
          ? await listHistoryDays(root)
          : await listItems(root, KINDS[kind].folder as ItemFolder);
      return { ids: listing.found, more: listing.more };
    },
    load,
    async save(relative, text, sealing) {
      const plain = Buffer.from(text, 'utf8');
      if (!sealing) {
        return writeSupportFile(root, relative, plain, steps, held);
      }
      // A sealed file is new bytes each time, so it is compared by what it
      // holds: one that already holds this isn't written again.
      const was = await load(relative, sealing).catch(() => null);
      if (was?.status === 'ok' && was.text === text) return { written: false };
      const sealed = lockFile(
        plain,
        Buffer.from(sealing.key),
        { kind: sealing.kind, id: sealing.id },
        { format: sealing.format, needs: sealing.needs },
      );
      return writeSupportFile(root, relative, sealed, steps, held);
    },
    remove: (relative) => removeSupportFile(root, relative),
    tidy: (part) =>
      isOneFile(part) ? tidyOneFile(root, part) : tidyKind(root, part),
    async close() {
      const open = [...held];
      held.clear();
      await Promise.all(open.map((handle) => handle.close().catch(() => {})));
    },
  };
}

/** The name a write in `support` gives its file before it is swapped in
 *  (see writeSupportFile in ./disk.ts): hidden, then the file's own name,
 *  then twelve random hex digits. */
const HALF_WRITTEN = /^\..+\.[0-9a-f]{12}\.tmp$/;
/** How long the end of that name is, after the file's own name: a dot,
 *  the twelve digits, and `.tmp`. */
const HALF_WRITTEN_END = '.0123456789ab.tmp'.length;

/**
 * Deletes the half-written files of one kind, in its folder and the
 * folders it is split into. Every folder on the way must be a folder and
 * not a link, and only plain files named as a write names them are
 * deleted, so nothing else there is ever touched.
 */
async function tidyKind(root: string, kind: Kind): Promise<number> {
  const top = path.join(root, SUPPORT, KINDS[kind].folder);
  try {
    for (const dir of [root, path.join(root, SUPPORT), top]) {
      // lstat: a link to a folder isn't one.
      if (!(await lstat(dir)).isDirectory()) return 0;
    }
    const dirs = [top];
    if (KINDS[kind].split || kind === 'history') {
      for (const entry of await readdir(top, { withFileTypes: true })) {
        if (entry.isDirectory()) dirs.push(path.join(top, entry.name));
      }
    }
    let removed = 0;
    for (const dir of dirs) {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !HALF_WRITTEN.test(entry.name)) continue;
        await unlink(path.join(dir, entry.name));
        removed += 1;
      }
    }
    return removed;
  } catch (error) {
    // Not there is nothing to tidy; anything else is the folder's fault.
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
    throw new FolderError(faultOf(error), { cause: error });
  }
}

/**
 * Deletes what writes of one part that is a single file left half-done at
 * the top of `support`: only plain files named as a write of that file
 * names them, so nothing else there is ever touched.
 */
async function tidyOneFile(root: string, file: OneFile): Promise<number> {
  const top = path.join(root, SUPPORT);
  const name = ONE_FILES[file].name;
  try {
    for (const dir of [root, top]) {
      if (!(await lstat(dir)).isDirectory()) return 0;
    }
    let removed = 0;
    for (const entry of await readdir(top, { withFileTypes: true })) {
      if (!entry.isFile() || !HALF_WRITTEN.test(entry.name)) continue;
      // `.settings.json.` then the random part: only this file's own.
      if (entry.name.slice(1, -HALF_WRITTEN_END) !== name) continue;
      await unlink(path.join(top, entry.name));
      removed += 1;
    }
    return removed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
    throw new FolderError(faultOf(error), { cause: error });
  }
}

/** One piece of work, as it is sent to the thread. */
export type WriterRequest =
  | { id: number; op: 'check' }
  | { id: number; op: 'list'; kind: Kind }
  | { id: number; op: 'load'; relative: string; sealing?: Sealing }
  | {
      id: number;
      op: 'save';
      relative: string;
      text: string;
      sealing?: Sealing & { format: number; needs: number };
    }
  | { id: number; op: 'remove'; relative: string }
  | { id: number; op: 'tidy'; part: Part };

/** Its answer. A fault is sent by its name alone: the message is made
 *  again here, so nothing of the disk crosses in words. */
export type WriterReply =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; fault: FolderFault };

/** Does one piece of work with `ops`, as the thread does. */
export async function answer(
  ops: FolderWriter,
  request: WriterRequest,
): Promise<WriterReply> {
  try {
    let value: unknown;
    switch (request.op) {
      case 'check':
        value = await ops.check();
        break;
      case 'list':
        value = await ops.list(request.kind);
        break;
      case 'load':
        value = await ops.load(request.relative, request.sealing);
        break;
      case 'save':
        value = await ops.save(request.relative, request.text, request.sealing);
        break;
      case 'remove':
        await ops.remove(request.relative);
        break;
      case 'tidy':
        value = await ops.tidy(request.part);
        break;
    }
    return { id: request.id, ok: true, value };
  } catch (error) {
    return { id: request.id, ok: false, fault: faultOf(error) };
  }
}

/** A request before it is given its number. */
type Unsent = WriterRequest extends infer Each
  ? Each extends unknown
    ? Omit<Each, 'id'>
    : never
  : never;

/** What asks the thread to close its files as it is ended, and the id its
 *  answer has: no piece of work is ever numbered 0. */
export const CLOSE = { id: 0, op: 'close' } as const;

/** How long the thread is given to close its files before it is ended. */
const CLOSE_WAIT_MS = 1_000;

/** The name of the thread's file, beside the core's when built. */
export const WRITER_THREAD_FILE = 'folder-writer.cjs';

/**
 * The disk's work, done one piece at a time on a thread of its own, started
 * from `file` (the built ./writerThread.ts) when it is first needed. A
 * thread that fails or ends fails what it was doing as `failed`, and a new
 * one is started for the next piece.
 */
export function threadWriter(root: string, file: string): FolderWriter {
  let worker: Worker | null = null;
  let next = 0;
  const waiting = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: unknown) => void }
  >();
  // One piece at a time, in the order asked for.
  let queue: Promise<unknown> = Promise.resolve();

  const failAll = () => {
    for (const each of waiting.values()) {
      each.reject(new FolderError('failed'));
    }
    waiting.clear();
  };

  const started = (): Worker => {
    if (worker) return worker;
    const made = new Worker(file, { workerData: { root } });
    // The core keeps running for its own reasons; this thread is never one.
    made.unref();
    made.on('message', (reply: WriterReply) => {
      const each = waiting.get(reply?.id);
      if (!each) return;
      waiting.delete(reply.id);
      if (reply.ok) each.resolve(reply.value);
      else each.reject(new FolderError(reply.fault));
    });
    const ended = () => {
      if (worker === made) worker = null;
      failAll();
    };
    made.on('error', ended);
    made.on('exit', ended);
    worker = made;
    return made;
  };

  const send = <T>(request: Unsent): Promise<T> => {
    const run = () =>
      new Promise<unknown>((resolve, reject) => {
        const id = (next += 1);
        waiting.set(id, { resolve, reject });
        try {
          started().postMessage({ ...request, id });
        } catch (error) {
          waiting.delete(id);
          reject(new FolderError('failed', { cause: error }));
        }
      });
    const result = queue.then(run, run);
    queue = result.catch(() => {});
    return result as Promise<T>;
  };

  return {
    check: () => send({ op: 'check' }),
    list: (kind) => send({ op: 'list', kind }),
    load: (relative, sealing) => send({ op: 'load', relative, sealing }),
    save: (relative, text, sealing) =>
      send({ op: 'save', relative, text, sealing }),
    remove: (relative) => send({ op: 'remove', relative }),
    tidy: (part) => send({ op: 'tidy', part }),
    async close() {
      const was = worker;
      worker = null;
      if (was) {
        // Its files are closed first, so none is left open as it ends.
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            was.off('message', closed);
            was.off('exit', done);
            resolve();
          };
          const closed = (reply: WriterReply) => {
            if (reply?.id === CLOSE.id && reply.ok) done();
          };
          const timer = setTimeout(done, CLOSE_WAIT_MS);
          was.on('message', closed);
          was.on('exit', done);
          try {
            was.postMessage(CLOSE);
          } catch {
            done();
          }
        });
      }
      failAll();
      await was?.terminate().catch(() => {});
    },
  };
}
