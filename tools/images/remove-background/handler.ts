// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, rename } from 'node:fs/promises';
import path from 'node:path';

import {
  EngineError,
  type HandlerContext,
  HelperError,
  defineHandler,
  imageRunner,
  runEngine,
  writeOutput,
} from '../../backend';
import type { OptionValues } from '../../options';
import {
  CUTOUT_EXTENSIONS,
  type CutoutChoice,
  PREVIEW_SIDE,
  cutoutChoice,
  noSubject,
} from '../../../shared/images/cutout';
import type { HelperErrorCode } from '../../../shared/helper/protocol';
import { FIRST_MACOS } from '../../../shared/helper/reasons';
import { options } from './options';

type Context = HandlerContext<OptionValues<typeof options>>;

/** What went wrong in the Mac's engine, in words a person can act on. */
function engineWords(code: HelperErrorCode, name: string): string {
  switch (code) {
    case 'unreadable':
      return `macOS couldn’t read ${name}.`;
    case 'unsupported-os':
      return `Remove Background needs macOS ${FIRST_MACOS.subject} or later.`;
    case 'too-long':
      return `${name} took too long to cut out.`;
    case 'cancelled':
      return 'Cancelled';
    default:
      return `macOS couldn’t cut out the subject of ${name}.`;
  }
}

/** A fresh folder of its own inside the run's working folder: the image
 *  worker writes only in the folder it is given. */
async function folder(dir: string, name: string): Promise<string> {
  const made = path.join(dir, name);
  await mkdir(made);
  return made;
}

/**
 * Cuts the subject out of the run's picture, puts it over `choice`'s
 * background and saves it. The picture is first made into a PNG in the
 * image worker (so a HEIC, or one turned by its camera, reaches the engine
 * upright), then the engine chosen lifts the subject onto a transparent
 * picture, then the image worker puts it over the background and writes
 * the format. For a preview, a copy at most PREVIEW_SIDE pixels along its
 * longest side, written beside the picture as it is.
 */
async function cutOut(
  context: Context,
  choice: CutoutChoice,
  preview: boolean,
): Promise<void> {
  const { values, signal } = context;
  const name = path.basename(context.input);
  const ext = preview ? 'png' : CUTOUT_EXTENSIONS[choice.format];
  const stage = (from: number, to: number) => (percent: number) =>
    context.progress(from + ((to - from) * percent) / 100);

  await writeOutput(context, '-cutout', ext, async (dir) => {
    const source = await imageRunner().run(
      {
        input: path.resolve(context.input),
        dir: await folder(dir, 'picture'),
        op: { kind: 'cutout-source', longest: preview ? PREVIEW_SIDE : null },
      },
      { signal, onProgress: stage(0, 15) },
    );
    if (!source.file) throw new Error(`Offlane couldn’t read ${name}.`);

    // The engine writes the subject, on a transparent picture the size of
    // the one it was given, into a folder of its own. Cutting down to the
    // subject is done after, the same way on every engine.
    const lifted = path.join(await folder(dir, 'subject'), 'subject.png');
    let found: { subjects: number };
    try {
      found = await runEngine(
        'subject',
        values.engine,
        {
          command: 'lift-subject',
          input: { image: source.file, out: lifted, crop: false },
        },
        {
          signal,
          onProgress: (fraction) =>
            context.progress(fraction === null ? null : 15 + 70 * fraction),
        },
      );
    } catch (error) {
      if (signal.aborted) throw new Error('Cancelled');
      if (error instanceof HelperError) {
        throw new Error(engineWords(error.code, name));
      }
      if (error instanceof EngineError) throw error;
      throw new Error(`The subject of ${name} couldn’t be cut out.`);
    }
    if (found.subjects === 0) throw new Error(noSubject(name));

    const made = await imageRunner().run(
      {
        input: lifted,
        dir: await folder(dir, 'made'),
        op: {
          kind: 'cutout',
          background: choice.background,
          format: preview ? 'png' : choice.format,
          crop: choice.crop,
          before: preview ? source.file : null,
        },
      },
      { signal, onProgress: stage(85, 100) },
    );
    if (!made.file)
      throw new Error(`The subject of ${name} couldn’t be saved.`);
    // Saved from the run's own folder, as writeOutput takes it.
    const file = path.join(dir, `cutout.${made.ext}`);
    await rename(made.file, file);
    return { file, ext: made.ext };
  });
}

/** The run's choices, or the words why they can't be made. */
function chosen(context: Context): CutoutChoice {
  const choice = cutoutChoice(context.values);
  if ('problem' in choice) throw new Error(choice.problem);
  return choice;
}

/**
 * Cuts the subject out of each picture with the engine chosen (macOS's
 * own subject lifting, or a downloaded model) and saves it as
 * `<name>-cutout`, see-through or over a colour, cut down to the subject
 * if asked. A picture with no subject found fails on its own card, saying
 * so; the others still run.
 */
export default defineHandler({
  options,
  // Its page shows the first picture cut out before it is run.
  previews: true,
  async run(context) {
    await cutOut(context, chosen(context), false);
  },
  // The first picture at up to 1,024 px, as it is and cut out, side by
  // side in one PNG, which the page lays one over the other.
  async preview(context) {
    await cutOut(context, chosen(context), true);
  },
});
