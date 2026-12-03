import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  type HandlerContext,
  defineHandler,
  imageRunner,
  pdf,
  sniffImage,
  workFolderPrefix,
} from '../../backend';
import {
  TURNS_UNREADABLE,
  facingOf,
  marginOf,
  paperOf,
  readTurns,
} from '../../../shared/pdf/sheets';
import type { SheetPlan } from '../../../shared/pdf/jobs';
import { options } from './options';

/** Said when a choice on the page isn't one the tool offers. */
const NOT_A_CHOICE = 'Offlane can’t lay pictures out that way.';

/** A file's name as messages give it: on one line, whatever is in it. */
const shownName = (file: string) =>
  path.basename(file).replace(/[\p{Cc}\p{Cf}]/gu, ' ');

/** A file's first bytes, enough to tell what kind of picture it is; empty
 *  if it can't be read. */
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
 * The pictures as the PDF job takes them: JPEGs and PNGs as they are, and
 * every other kind (HEIC, WebP, TIFF, GIF, AVIF, BMP) made into a PNG by
 * the image worker first, stood the right way up, in `work()`, a folder
 * made when it is first needed. A file that isn't a picture, or one the
 * worker can't read, fails the run, by its name.
 */
async function readyPictures(
  context: HandlerContext<unknown>,
  work: () => Promise<string>,
): Promise<string[]> {
  const ready: string[] = [];
  for (const [index, input] of context.inputs.entries()) {
    const kind = sniffImage(await head(input));
    if (kind === 'jpeg' || kind === 'png') {
      ready.push(input);
      continue;
    }
    if (kind === null || kind === 'svg') {
      throw new Error(
        `“${shownName(input)}” isn’t a picture Offlane can put in a PDF.`,
      );
    }
    // The worker gives each picture it makes the same name, so each is
    // made in a folder of its own.
    const dir = path.join(await work(), String(index));
    await mkdir(dir);
    const result = await imageRunner().run(
      {
        input: path.resolve(input),
        dir: path.resolve(dir),
        op: { kind: 'convert', format: 'png' },
      },
      { signal: context.signal },
    );
    if (!result.file) {
      throw new Error(`“${shownName(input)}” couldn’t be read.`);
    }
    ready.push(result.file);
  }
  return ready;
}

/**
 * Lays each picture on a sheet of its own and saves them as one PDF, in
 * the order given, each turned as the page says: on paper of its own size,
 * or on A4 or Letter, upright or on its side, with a margin round it if
 * asked. JPEGs go in byte for byte, stood the way their camera meant; other
 * kinds are made into PNGs first. With One PDF per Picture, each makes a
 * PDF of its own, named after it.
 */
export default defineHandler({
  options,
  combines: true,
  async run(context) {
    const { values, inputs } = context;
    const paper = paperOf(values.pageSize);
    const margin = marginOf(values.margins);
    const orientation = facingOf(values.orientation);
    if (!paper || !margin || !orientation) throw new Error(NOT_A_CHOICE);
    const turns = readTurns(values.turns, inputs.length);
    if (!turns) throw new Error(TURNS_UNREADABLE);
    const laid: Omit<SheetPlan, 'turns'> = { paper, margin, orientation };

    // Pictures made over go beside the results, on the same disk, and are
    // deleted however the run ends. The name asked for only says where.
    let folder: string | null = null;
    const work = async () => {
      if (folder) return folder;
      const probe = context.outputPath('', 'pdf');
      context.unusedPath?.(probe);
      folder = await mkdtemp(path.join(path.dirname(probe), workFolderPrefix));
      return folder;
    };
    try {
      context.progress(null);
      const ready = await readyPictures(context, work);
      if (context.signal.aborted) return;

      if (!values.each || inputs.length === 1) {
        await pdf(
          { ...context, inputs: ready },
          {
            kind: 'from-pictures',
            inputs: ready,
            sheets: { ...laid, turns },
          },
          { name: values.name },
        );
        return;
      }
      // A PDF for each, named after its picture, one after another, with
      // progress across them all.
      for (const [index, input] of inputs.entries()) {
        if (context.signal.aborted) return;
        await pdf(
          {
            ...context,
            input,
            inputs: [ready[index]],
            progress: (percent) =>
              context.progress(
                percent === null
                  ? null
                  : ((index + percent / 100) / inputs.length) * 100,
              ),
          },
          {
            kind: 'from-pictures',
            inputs: [ready[index]],
            sheets: { ...laid, turns: [turns[index]] },
          },
        );
      }
    } finally {
      if (folder) {
        await rm(folder, { recursive: true, force: true }).catch(() => {
          // Nothing more can be done; it is hidden, beside the results.
        });
      }
    }
  },
});
