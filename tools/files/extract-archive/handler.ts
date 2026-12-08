// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  ARCHIVER,
  type ArchiveProblem,
  archiveStem,
  CANT_SAVE_BESIDE,
  defineHandler,
  EMPTY_ARCHIVE,
  ESCAPES,
  escapes,
  extractArgs,
  failureWords,
  listArgs,
  MAX_NUMBERED,
  namesEntry,
  NO_FOLDER,
  numbered,
  pdfPassword,
  worse,
} from '../../backend';
import { options } from './options';

/**
 * A new, empty folder in `dir` named `name`, or "name 2", "name 3" if that
 * is there. Made, not found: one that is there already is someone else's,
 * so nothing is ever extracted over what the person has.
 */
async function newFolder(dir: string, name: string): Promise<string> {
  for (let n = 1; n <= MAX_NUMBERED; n += 1) {
    const candidate = path.join(dir, numbered(name, n));
    try {
      await mkdir(candidate);
      return candidate;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') continue;
      if (code === 'ENOSPC') {
        throw new Error(failureWords('space', { doing: 'extract' }));
      }
      throw new Error(
        code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
          ? CANT_SAVE_BESIDE
          : NO_FOLDER,
      );
    }
  }
  throw new Error(NO_FOLDER);
}

/** Lets this user into every folder under `dir`, links never followed: an
 *  archive may hold folders that can't be written in, or even read. */
async function unlock(dir: string): Promise<void> {
  await chmod(dir, 0o700).catch(() => {});
  const inside = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const one of inside) {
    if (one.isDirectory()) await unlock(path.join(dir, one.name));
  }
}

/** Deletes a folder this run made, with what was extracted into it. */
async function removeMade(folder: string): Promise<void> {
  try {
    await rm(folder, { recursive: true, force: true });
  } catch {
    await unlock(folder);
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Extracts an archive into a new folder beside it, named after the
 * archive: every time, wherever results are saved otherwise, as that is
 * where an archive's files are looked for. The queue is told it saves
 * nothing, so it looks for no save folder; the folder made here is this
 * handler's to delete if the run fails or is stopped, and all of it goes,
 * so no half of an archive is ever left.
 *
 * The names in the archive are read first. One that would land outside
 * the new folder refuses the whole archive before anything is written,
 * and the archive program refuses such names again itself as it extracts.
 *
 * It is read by the archive program macOS ships; what that can't read,
 * Offlane says it can't. An archive locked with a password fails saying
 * so, and the page runs it again with the password typed.
 */
export default defineHandler({
  options,
  inPlace: true,
  async run(context) {
    const { input, values, signal } = context;
    // The ticket is taken once, before any work, so it isn't left waiting.
    const typed = values.password ? pdfPassword(values.password) : '';
    // The program must be given a passphrase or it asks on the terminal,
    // and it refuses an empty one. With none typed it gets one made up for
    // this run, which opens nothing: an archive that needs none never
    // looks at it, and a locked one fails as it should.
    const passphrase = typed || randomUUID();
    const failed = (problem: ArchiveProblem | null) =>
      new Error(
        failureWords(problem, { doing: 'extract', typed: typed !== '' }),
      );

    context.progress(null);
    let count = 0;
    let escaping = false;
    let problem: ArchiveProblem | null = null;
    const listed = await context.run(
      ARCHIVER,
      listArgs({ archive: input, passphrase }),
      {
        signal,
        onStdout: (line) => {
          count += 1;
          if (escapes(line)) escaping = true;
        },
        onStderr: (line) => {
          problem = worse(problem, line);
        },
      },
    );
    if (signal.aborted) throw new Error('Cancelled');
    if (listed.code !== 0) throw failed(problem);
    if (escaping) throw new Error(ESCAPES);
    if (count === 0) throw new Error(EMPTY_ARCHIVE);

    const folder = await newFolder(
      path.dirname(input),
      archiveStem(path.basename(input)),
    );
    try {
      let done = 0;
      const result = await context.run(
        ARCHIVER,
        extractArgs({ archive: input, folder, passphrase }),
        {
          signal,
          onStderr: (line) => {
            problem = worse(problem, line);
            if (!namesEntry(line)) return;
            done += 1;
            context.progress(Math.min(99, (done / count) * 100));
          },
        },
      );
      if (signal.aborted) throw new Error('Cancelled');
      if (result.code !== 0) throw failed(problem);
    } catch (error) {
      await removeMade(folder);
      throw error;
    }
    context.note(`Extracted to ${path.basename(folder)}.`);
  },
});
