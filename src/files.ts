import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';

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
