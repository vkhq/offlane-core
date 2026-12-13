// How an image tool's handler runs one picture: in the image worker, in a
// temporary folder beside the output, with the result moved into place by
// writeOutput. What the worker says of it becomes the job's note.
//
// No Electron import, so it can be driven by plain Node in tests.
import path from 'node:path';

import type { HandlerContext } from '../tools/queue';
import { writeOutput } from '../tools/output';
import { type ImageFormat, extensionOf, sameFormatOut } from './formats';
import { imageKindOf } from './kind';
import type { BackdropOp } from '../../shared/images/backdrop';
import type { MarkupOp } from '../../shared/images/markup';
import type { ImageOp } from './plan';
import { imageRunner } from './pool';

/**
 * The extension the output will most likely have, to name it before the
 * work: the worker decides for certain, from the bytes it reads.
 */
export function plannedExtension(
  input: ImageFormat | null,
  op: ImageOp | MarkupOp | BackdropOp,
) {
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
  { op, suffix }: { op: ImageOp | BackdropOp; suffix: string },
): Promise<void> {
  const { format } = await imageKindOf(context.input);
  const input = format === 'svg' ? null : format;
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
