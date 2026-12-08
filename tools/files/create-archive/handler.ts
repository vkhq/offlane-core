// SPDX-License-Identifier: GPL-3.0-or-later
import { lstat } from 'node:fs/promises';
import path from 'node:path';

import {
  ARCHIVER,
  type ArchiveProblem,
  archiveName,
  createArgs,
  createFormat,
  defineHandler,
  failureWords,
  pdfPassword,
  SAME_NAME,
  sameName,
  workFolderPrefix,
  worse,
  writeOutput,
} from '../../backend';
import { cleanName } from '../../options';
import { options } from './options';

/** Whether `file` is a folder itself, not a link to one. */
async function isFolder(file: string): Promise<boolean> {
  try {
    return (await lstat(file)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Packs the files and folders it was given into one new archive, each at
 * the top of it under its own name. They are taken together, so one run
 * makes one archive; what was given is never changed. The archive is named
 * as typed, or after the one thing in it, or "Archive" for several, and is
 * written in a folder of its own until it is whole.
 *
 * It is made by the archive program macOS ships, so nothing is installed
 * for it. A ZIP can be locked with a password, with AES-256.
 */
export default defineHandler({
  options,
  combines: true,
  folders: true,
  async run(context) {
    const { inputs, values, signal } = context;
    const format = createFormat(values.format);
    // The ticket is taken once, before any work, so it isn't left waiting.
    const passphrase = values.password ? pdfPassword(values.password) : '';
    const items = inputs.map((input) => ({
      dir: path.dirname(input),
      name: path.basename(input),
    }));
    const names = items.map(({ name }) => name);
    // A disk's own top folder has no name to go in an archive under.
    if (names.includes('')) throw new Error('That can’t be archived.');
    if (sameName(names)) throw new Error(SAME_NAME);
    const folders = await Promise.all(inputs.map(isFolder));
    const fallback = archiveName(
      names.map((name, at) => ({ name, folder: folders[at] })),
    );
    const name = cleanName(values.name, fallback);
    const { namedPath } = context;
    if (!namedPath)
      throw new Error('Create Archive can’t name its archive here.');

    let problem: ArchiveProblem | null = null;
    context.progress(null);
    await writeOutput(
      {
        signal,
        unusedPath: context.unusedPath,
        // Named after what it holds, not after the first file given.
        outputPath: (_suffix, ext) => namedPath(name, ext),
      },
      '',
      format.ext,
      async (dir) => {
        const file = path.join(dir, `archive.${format.ext}`);
        const result = await context.run(
          ARCHIVER,
          createArgs({
            output: file,
            format,
            items,
            passphrase,
            // The folder this is written in, when the save folder is in
            // one of the folders being packed.
            leaveOut: [`${workFolderPrefix}*`],
          }),
          {
            signal,
            onStderr: (line) => {
              problem = worse(problem, line);
            },
          },
        );
        if (signal.aborted) throw new Error('Cancelled');
        if (result.code !== 0) {
          throw new Error(failureWords(problem, { doing: 'create' }));
        }
        return { file, ext: format.ext };
      },
    );
  },
});
