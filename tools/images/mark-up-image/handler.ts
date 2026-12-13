// SPDX-License-Identifier: GPL-3.0-or-later
import path from 'node:path';

import {
  defineHandler,
  imageKindOf,
  imageRunner,
  plannedExtension,
  writeOutput,
} from '../../backend';
import {
  MARK_UP_SUFFIX,
  MARK_UP_UNREADABLE,
  cleanName,
  readMarkUpWork,
} from '../../options';
import { options } from './options';

/**
 * Saves a copy of a picture with the marks made on its page drawn in at
 * its full size, in the order they were made, then cropped. Blurred and
 * covered parts are replaced, not hidden, and the copy keeps none of the
 * picture's metadata, its location included. The file given is never
 * changed; the copy is named as typed, or after the file with "-marked".
 */
export default defineHandler({
  options,
  async run(context) {
    const { values } = context;
    const work = readMarkUpWork(values.marks);
    if (!work) throw new Error(MARK_UP_UNREADABLE);
    const op = { kind: 'markup' as const, work };
    const { format } = await imageKindOf(context.input);
    const ext = plannedExtension(format === 'svg' ? null : format, op);
    // A name typed takes the place of the file's own, made safe.
    const typed = values.name.trim();
    const stem = path.basename(context.input, path.extname(context.input));
    const { namedPath } = context;
    const target =
      typed && namedPath
        ? {
            signal: context.signal,
            unusedPath: context.unusedPath,
            outputPath: (_suffix: string, newExt: string) =>
              namedPath(cleanName(typed, `${stem}${MARK_UP_SUFFIX}`), newExt),
          }
        : context;
    await writeOutput(target, MARK_UP_SUFFIX, ext, async (dir) => {
      const result = await imageRunner().run(
        // As the worker checks it: absolute, with no `.`, `..` or `//`.
        { input: path.resolve(context.input), dir: path.resolve(dir), op },
        { signal: context.signal, onProgress: context.progress },
      );
      if (result.note) context.note(result.note);
      return result.file ? { file: result.file, ext: result.ext } : null;
    });
  },
});
