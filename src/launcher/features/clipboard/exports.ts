// A copied picture, written out so a tool can open it: tools take files, and
// clipboard history keeps pictures only sealed. They go in a folder of their
// own in the system's temporary folder, which on macOS is the person's own,
// and those a day old are deleted as the launcher starts and every hour, or
// all of them with clipboard history. No Electron import,
// so unit tests can load it.
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** How long one is kept: a tool may still be working on it. */
const KEPT_MS = 86_400_000;

/** "Clipboard Image 2026-11-30 at 14.05.09.png", in local time; with a
 *  number after it if that is taken. */
export function imageFileName(at: number, taken: (name: string) => boolean) {
  const date = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  const stem = `Clipboard Image ${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} at ${two(date.getHours())}.${two(date.getMinutes())}.${two(date.getSeconds())}`;
  let name = `${stem}.png`;
  for (let n = 2; taken(name); n += 1) name = `${stem} ${n}.png`;
  return name;
}

/** Writes a picture in `dir`, readable by the person only; its path. */
export async function writeImageFile(
  dir: string,
  png: Buffer,
  now = Date.now(),
): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const there = new Set(await readdir(dir));
  const file = path.join(
    dir,
    imageFileName(now, (name) => there.has(name)),
  );
  await writeFile(file, png, { mode: 0o600, flag: 'wx' });
  return file;
}

/** Deletes those older than a day; with `all`, every one. Never throws. */
export async function removeOldImageFiles(
  dir: string,
  now = Date.now(),
  all = false,
): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    const file = path.join(dir, name);
    const info = await stat(file).catch(() => null);
    if (info?.isFile() && (all || now - info.mtimeMs > KEPT_MS)) {
      await rm(file, { force: true }).catch((error) =>
        console.error('[launcher] A picture stayed behind:', error),
      );
    }
  }
}
