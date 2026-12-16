// A person's files as the Mac helper can be given them. The helper takes
// only plain absolute paths (see checkHelperPath), but macOS lets a file's
// name hold a line break or another control character. Such a file is
// given to the helper as a link with a plain name, in a folder of its own,
// so it is read where it is, never copied, and nothing else changes.
//
// No Electron import, so tests load it.
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { checkHelperPath } from '../../shared/helper/checks';
import { SAVE_FOLDER_NAME } from '../../shared/saveFolder';

/** Said when the save folder's own path can't be given to the helper. */
export const UNSAVABLE_FOLDER = `macOS’s engine can’t save into a folder whose name holds a line break. Choose another ${SAVE_FOLDER_NAME}, or another engine.`;

/** The extension a link is given: the file's own where it is plain, as
 *  the frameworks may go by it, else none. */
const plainExtension = (file: string) =>
  /^\.[A-Za-z0-9]{1,10}$/.exec(path.extname(file))?.[0] ?? '';

/**
 * `files` as paths the helper takes, in order: each as it is where its
 * path passes the protocol's check, else a link to it named `file-<n>`
 * (with its extension) in a new folder of the run's own. `done` removes
 * that folder, and is safe to call more than once.
 */
export async function helperPaths(
  files: readonly string[],
): Promise<{ paths: string[]; done: () => Promise<void> }> {
  const absolute = files.map((file) => path.resolve(file));
  if (absolute.every((file) => checkHelperPath(file))) {
    return { paths: absolute, done: async () => {} };
  }
  const folder = await mkdtemp(path.join(os.tmpdir(), 'offlane-link-'));
  const done = () =>
    rm(folder, { recursive: true, force: true }).catch(() => {});
  try {
    const paths: string[] = [];
    for (const [index, file] of absolute.entries()) {
      if (checkHelperPath(file)) {
        paths.push(file);
        continue;
      }
      const linked = path.join(folder, `file-${index}${plainExtension(file)}`);
      await symlink(file, linked);
      paths.push(linked);
    }
    // The temporary folder is the system's own, whose path is plain; were
    // it not, the request would be turned away, and said.
    return { paths, done };
  } catch (error) {
    await done();
    throw error;
  }
}

/** Throws, in words, when a file the helper is to write (in the save
 *  folder) has a path it can't be given. */
export function checkHelperOutput(file: string): void {
  if (!checkHelperPath(path.resolve(file))) throw new Error(UNSAVABLE_FOLDER);
}
