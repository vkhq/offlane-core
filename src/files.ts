import { randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  constants,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  copyFile,
  link,
  lstat,
  open,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

/** True if the path exists and is a file, not a folder or a dangling link. */
export const isFile = (file: string) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** An executable's file name on this platform: "ffmpeg" or "ffmpeg.exe". */
export const exeName = (name: string) =>
  process.platform === 'win32' ? `${name}.exe` : name;

/**
 * Writes JSON via a temp file and a rename, so a crash never half-writes it.
 * A write that fails part way (the disk full) takes its temp file away
 * again, so no half-written file is left beside the whole one.
 *
 * Only for Offlane's own data: the file is readable by the person alone.
 */
export function writeJsonAtomic(file: string, value: unknown) {
  const tmp = `${file}.tmp`;
  try {
    // One left by a crash would keep the mode it had, so it goes first.
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify(value, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * Writes `text` whole, by way of a temp file of its own beside `file` and a
 * rename: a crash leaves the old contents or the new, never part of them,
 * and a failed write leaves no temp file behind. Only for Offlane's own
 * data: the file is readable by the person alone.
 */
export async function writeTextAtomic(file: string, text: string) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, text, { flag: 'wx', mode: 0o600 });
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** How a file gets its second place: the disk's own ways, or fakes in
 *  tests. */
export interface PlacingDisk {
  link(from: string, to: string): Promise<void>;
  copyFile(from: string, to: string): Promise<void>;
}

const realDisk: PlacingDisk = {
  link,
  copyFile: (from, to) => copyFile(from, to, constants.COPYFILE_EXCL),
};

const taken = () =>
  Object.assign(new Error('Something has that name'), { code: 'EEXIST' });

/**
 * Puts the file `from` at `to` as well, never over a file there: by a hard
 * link, which fails on one that is there, or, where that can't be made (as
 * across disks), by a copy. Throws EEXIST if something is at `to`.
 *
 * The copy is made under a hidden name of its own beside `to`, and put in
 * place once it is whole. A copy that fails deletes what is at its target,
 * by name, whoever put it there: so it is never given `to` as its target.
 */
export async function placeNew(
  from: string,
  to: string,
  disk: PlacingDisk = realDisk,
): Promise<void> {
  try {
    await disk.link(from, to);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
  }
  // Looked at first only so that nothing is copied for a name already taken:
  // what comes later is refused as the copy is put in place.
  if (await lstat(to).catch(() => null)) throw taken();
  // Named as an unfinished download is, so no folder rule takes it.
  const copy = path.join(path.dirname(to), `.offlane-${randomUUID()}.part`);
  try {
    await disk.copyFile(from, copy);
    try {
      await disk.link(copy, to);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
      await renameNew(copy, to);
    }
  } finally {
    await rm(copy, { force: true }).catch(() => {});
  }
}

/**
 * Renames `from` to `to` where the disk has no hard links, whose refusal of
 * a taken name can't be had: `to` is first made, empty, and only where
 * nothing is, then replaced. It is looked at just before it is replaced, or
 * deleted after a failure, and left alone unless it is still that empty
 * file. Nothing here can do both in one step, so a file saved over it in
 * the moment between would be lost; on a disk with links, none can be.
 */
async function renameNew(from: string, to: string): Promise<void> {
  const isOurs = async (made: BigIntStats) => {
    const now = await lstat(to, { bigint: true }).catch(() => null);
    return now?.dev === made.dev && now.ino === made.ino && now.size === 0n;
  };
  const held = await open(to, 'wx', 0o600);
  let made: BigIntStats;
  try {
    made = await held.stat({ bigint: true });
    // Not said to be taken, which would have the next name tried: on a disk
    // that can't tell files apart, each try would leave an empty one.
    if (!(await isOurs(made))) {
      throw new Error('Something else changed the file as it was saved.');
    }
  } finally {
    // Closed before it is replaced, as a file server may refuse otherwise.
    await held.close().catch(() => {});
  }
  try {
    await rename(from, to);
  } catch (error) {
    if (await isOurs(made)) await unlink(to).catch(() => {});
    throw error;
  }
}

/**
 * Reads a plain file of its own, never what a link in its place points to.
 * It is opened without following a link, then checked and read through
 * that same handle, so nothing can be put in its place between the check
 * and the read; it is opened without waiting, so a pipe there can't hold
 * the read up. Gives null where it isn't there, isn't a plain file, is
 * empty and `empty` is false, or is larger than `max`; with `cut`, a larger
 * one gives its first `max` bytes instead.
 */
export async function readOwnFile(
  file: string,
  options: { max: number; cut?: boolean; empty?: boolean },
): Promise<Buffer | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await handle.stat();
    if (!info.isFile()) return null;
    if (info.size === 0 && options.empty === false) return null;
    if (info.size > options.max && !options.cut) return null;
    const bytes = Buffer.alloc(Math.min(info.size, options.max));
    let filled = 0;
    while (filled < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        filled,
        bytes.length - filled,
        filled,
      );
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return bytes.subarray(0, filled);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}
