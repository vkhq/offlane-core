// SPDX-License-Identifier: GPL-3.0-or-later
// How Compress Images fits one picture under a size: tries in the image
// worker, quality first and then a smaller picture, in folders of their
// own inside the output's temporary folder, until one is under it. Only
// that one is kept; if none gets there, nothing is made, and the run says
// the smallest it could be.
//
// No Electron import, so it can be driven by plain Node in tests.
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  alreadyUnder,
  cannotFitPicture,
  nextPictureTry,
  type PictureTried,
} from '../../shared/targetSize';
import type { HandlerContext } from '../tools/queue';
import { writeOutput } from '../tools/output';
import { imageKindOf } from './kind';
import { imageRunner, type ImageRunner } from './pool';
import { plannedExtension } from './run';

/** Said when the picture is made smaller to fit, not only lower in
 *  quality. */
export const MADE_SMALLER = 'The picture was made smaller to fit.';

/** The bytes in `file`, or a sentence if it can't be read. */
async function sizeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).size;
  } catch {
    throw new Error('Can’t read this file. It may have been moved.');
  }
}

/**
 * Makes the job's picture under `target` bytes, in the format it came in,
 * and saves it named with "-compressed". A picture already under it is
 * left alone, and nothing is made.
 */
export async function fitImage(
  context: HandlerContext<unknown>,
  target: number,
  runner: ImageRunner = imageRunner(),
): Promise<void> {
  const size = await sizeOf(context.input);
  if (size <= target) {
    context.note(alreadyUnder(target));
    return;
  }
  const { format } = await imageKindOf(context.input);
  const ext = plannedExtension(format === 'svg' ? null : format, {
    kind: 'compress',
    quality: 80,
  });
  await writeOutput(context, '-compressed', ext, async (dir) => {
    const tried: PictureTried[] = [];
    let smallest = size;
    for (
      let next = nextPictureTry(tried, target);
      next;
      next = nextPictureTry(tried, target)
    ) {
      const index = tried.length;
      const folder = path.join(dir, `try-${index}`);
      await mkdir(folder);
      // Each try fills half of what is left of the bar, so it never goes
      // back however many are needed.
      const from = 100 - 100 / 2 ** index;
      const span = 100 / 2 ** (index + 1);
      const result = await runner.run(
        {
          // As the worker checks it: absolute, with no `.`, `..` or `//`.
          input: path.resolve(context.input),
          dir: path.resolve(folder),
          op: {
            kind: 'compress',
            quality: next.quality,
            ...(next.scale < 1 && { scale: next.scale }),
          },
        },
        {
          signal: context.signal,
          onProgress: (percent) =>
            context.progress(from + (span * percent) / 100),
        },
      );
      if (context.signal.aborted) return null;
      // Nothing made means nothing smaller than the original.
      const bytes = result.file ? await sizeOf(result.file) : size;
      tried.push({ ...next, bytes });
      smallest = Math.min(smallest, bytes);
      if (result.file && bytes <= target) {
        const file = path.join(dir, path.basename(result.file));
        await rename(result.file, file);
        const notes = [result.note, next.scale < 1 && MADE_SMALLER].filter(
          (note): note is string => Boolean(note),
        );
        if (notes.length) context.note(notes.join(' '));
        return { file, ext: result.ext };
      }
      // A try not kept goes at once, as the next may need the room.
      await rm(folder, { recursive: true, force: true });
    }
    throw new Error(cannotFitPicture(target, smallest));
  });
}
