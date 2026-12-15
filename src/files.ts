import { randomUUID } from 'node:crypto';
import {
  constants,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { open, rename, rm, writeFile } from 'node:fs/promises';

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
 */
export function writeJsonAtomic(file: string, value: unknown) {
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * Writes `text` whole, by way of a temp file of its own beside `file` and a
 * rename: a crash leaves the old contents or the new, never part of them,
 * and a failed write leaves no temp file behind.
 */
export async function writeTextAtomic(file: string, text: string) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, text, { flag: 'wx' });
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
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
