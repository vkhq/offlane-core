// How an image tool's handler runs one picture: in the image worker, in a
// temporary folder beside the output, with the result moved into place by
// writeOutput. What the worker says of it becomes the job's note.
//
// No Electron import, so it can be driven by plain Node in tests.
import { open } from 'node:fs/promises';
import path from 'node:path';

import type { HandlerContext } from '../tools/queue';
import { writeOutput } from '../tools/output';
import {
  type ImageFormat,
  extensionOf,
  sameFormatOut,
  sniffImage,
} from './formats';
import type { ImageOp } from './plan';
import { imageRunner } from './pool';

/** A file's first bytes, enough to tell its format; empty if unreadable. */
async function head(file: string): Promise<Uint8Array> {
  try {
    const handle = await open(file, 'r');
    try {
      const bytes = new Uint8Array(512);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      return bytes.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return new Uint8Array();
  }
}

/**
 * The extension the output will most likely have, to name it before the
 * work: the worker decides for certain, from the bytes it reads.
 */
export function plannedExtension(input: ImageFormat | null, op: ImageOp) {
  if (op.kind === 'convert') return extensionOf[op.format];
  return input ? extensionOf[sameFormatOut(input)] : 'png';
}

/**
 * Runs `op` on the job's input in the image worker and saves what it made,
 * named after the input with `suffix`. A picture with nothing worth keeping
 * (already as small as it gets) saves nothing, and its note says why.
 */
export async function runImage(
  context: HandlerContext<unknown>,
  { op, suffix }: { op: ImageOp; suffix: string },
): Promise<void> {
  const sniffed = sniffImage(await head(context.input));
  const input = sniffed === 'svg' ? null : sniffed;
  await writeOutput(
    context,
    suffix,
    plannedExtension(input, op),
    async (dir) => {
      const result = await imageRunner().run(
        // As the worker checks it: absolute, with no `.`, `..` or `//`.
        { input: path.resolve(context.input), dir: path.resolve(dir), op },
        { signal: context.signal, onProgress: context.progress },
      );
      if (result.note) context.note(result.note);
      return result.file ? { file: result.file, ext: result.ext } : null;
    },
  );
}
