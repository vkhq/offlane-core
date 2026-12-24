// Making a tool's output safely: the work happens in a temporary folder
// beside where the output goes, and the finished file is moved into place
// only when it is whole, under a name the queue gave it, never over a file
// that is there. The folder is deleted however the work ends: done, failed
// or cancelled.
//
// No Electron import, so it can be driven by plain Node in tests.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  open,
  rm,
  rmdir,
  stat,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';

import { SAVE_FOLDER_NAME } from '../../shared/saveFolder';
import type { HandlerContext } from './queue';

/** What the work made: a file in the temporary folder, and its extension
 *  (which may differ from the one first asked for). */
export type Made = { file: string; ext: string };

/** The start of every temporary folder's name: hidden in Finder. */
export const workFolderPrefix = '.offlane-work-';

/** A sentence for a file error, without the path Node puts in its own. */
export function plainFileError(error: unknown): Error {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  switch (code) {
    case 'ENOSPC':
      return new Error('There isn’t enough free space to save it.');
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return new Error(
        `Offlane isn’t allowed to save in the ${SAVE_FOLDER_NAME}.`,
      );
    case 'ENOENT':
    case 'ENOTDIR':
      return new Error(`The ${SAVE_FOLDER_NAME} isn’t there any more.`);
    default:
      return error instanceof Error ? error : new Error(String(error));
  }
}

/**
 * Gives `file` the permissions a new file gets from this process: what
 * the umask allows of reading and writing, and of running too if it could
 * be run already. A program may have made it as a temporary file
 * of its own, readable by its owner alone, and a link or a copy keeps
 * that, so one result would be private where every other one isn't.
 *
 * The umask is learnt from a folder made beside the file, as reading it
 * from the process would change it for a moment. A link or anything else
 * that isn't a plain file is left as it is, as is a disk whose files have
 * no permissions to set.
 */
async function giveNewFileMode(file: string): Promise<void> {
  const probe = path.join(path.dirname(file), `.mode-${randomUUID()}`);
  let allowed: number;
  try {
    await mkdir(probe, 0o777);
    allowed = (await stat(probe)).mode & 0o777;
  } catch {
    return;
  } finally {
    await rmdir(probe).catch(() => {});
  }
  let handle;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const { mode } = await handle.stat();
    if ((mode & constants.S_IFMT) !== constants.S_IFREG) return;
    const wanted = (mode & 0o111 ? 0o777 : 0o666) & allowed;
    if ((mode & 0o7777) !== wanted) await handle.chmod(wanted);
  } catch {
    // Left as it was made: a result is still a result.
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Moves `from` to `to` only if nothing is at `to`: a hard link (instant, and
 * refused if `to` exists), or, where the disk has none or `to` is on
 * another, a copy that is also refused if `to` exists. Throws EEXIST if
 * something is there. `linked` makes the link: one that fails in tests.
 */
export async function moveNew(
  from: string,
  to: string,
  linked: (from: string, to: string) => Promise<void> = link,
): Promise<void> {
  try {
    await linked(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
    await copyFile(
      from,
      to,
      constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
    );
  }
  await unlink(from).catch(() => {});
}

/**
 * Gives `file` the time it is now. A result can be made well before it gets
 * its name, and a link keeps the older time: the queue, which deletes what
 * a run that fails had saved only if it changed since its name was claimed,
 * would take it for the person's and leave it.
 */
async function giveTimeNow(file: string): Promise<void> {
  let handle;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const now = new Date();
    if ((await handle.stat()).isFile()) await handle.utimes(now, now);
  } catch {
    // Left as it was made: a result is still a result.
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Moves a tool's result as moveNew does. It is given the permissions a new
 * file gets first, so every result has the same, and the time it is saved.
 */
export async function placeFile(from: string, to: string) {
  await giveTimeNow(from);
  await giveNewFileMode(from);
  await moveNew(from, to);
}

/**
 * Makes one output by `make`, which works in the temporary folder it is
 * given and answers with the file it made there, or null for none (as when
 * a picture is already as small as it gets). The output is named by the
 * queue (`context.outputPath`) from `suffix` and the extension; if `make`
 * changes the extension, or a file takes the name meanwhile, a new name is
 * asked for. Returns where the output went, or null.
 */
export async function writeOutput(
  context: Pick<
    HandlerContext<unknown>,
    'outputPath' | 'unusedPath' | 'signal'
  >,
  suffix: string,
  ext: string,
  make: (dir: string) => Promise<Made | null>,
): Promise<string | null> {
  // The name it has now, until the output is there: a name given up is no
  // longer the job's, whoever's file is there.
  let target = context.outputPath(suffix, ext);
  let placed = false;
  const renamed = (newExt: string) => {
    context.unusedPath?.(target);
    target = context.outputPath(suffix, newExt);
  };
  let dir: string;
  try {
    dir = await mkdtemp(path.join(path.dirname(target), workFolderPrefix));
  } catch (error) {
    context.unusedPath?.(target);
    throw plainFileError(error);
  }
  try {
    let made: Made | null;
    try {
      made = await make(dir);
    } catch (error) {
      // A full disk, said plainly, whatever said it; the rest as they are.
      const message = error instanceof Error ? error.message : '';
      const full =
        (error as NodeJS.ErrnoException | null)?.code === 'ENOSPC' ||
        /No space left on device/i.test(message);
      throw full ? plainFileError({ code: 'ENOSPC' }) : error;
    }
    if (context.signal.aborted) throw new Error('Cancelled');
    if (!made) return null;
    if (path.dirname(made.file) !== dir) {
      throw new Error('The output was made in the wrong place.');
    }
    if (made.ext !== ext) renamed(made.ext);
    for (let tries = 0; ; tries++) {
      try {
        await placeFile(made.file, target);
        placed = true;
        return target;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' || tries >= 10) throw plainFileError(error);
        renamed(made.ext);
      }
    }
  } finally {
    if (!placed) context.unusedPath?.(target);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
