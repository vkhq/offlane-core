import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  TURNS_UNREADABLE,
  facingOf,
  marginOf,
  paperOf,
  readTurns,
  type SheetPlan,
  type HandlerContext,
  defineHandler,
  imageKindOf,
  imageRunner,
  pdf,
  workFolderPrefix,
} from '../../backend';
import { options } from './options';

/** Said when a choice on the page isn't one the tool offers. */
const NOT_A_CHOICE = 'Offlane can’t lay pictures out that way.';

/** A file's name as messages give it: on one line, whatever is in it. */
const shownName = (file: string) =>
  path.basename(file).replace(/[\p{Cc}\p{Cf}]/gu, ' ');

/**
 * The pictures as the PDF job takes them: JPEGs and PNGs as they are, and
 * every other kind (HEIC, WebP, TIFF, GIF, AVIF, BMP) made into a PNG by
 * the image worker first, stood the right way up, in `work()`, a folder
 * made when it is first needed. A camera RAW file is made into a JPEG at
 * high quality instead, as a photo is best kept in a PDF. What the worker
 * says of how it made one is added to `notes`. A file that isn't a picture,
 * or one the worker can't read, fails the run, by its name.
 */
async function readyPictures(
  context: HandlerContext<unknown>,
  work: () => Promise<string>,
  notes: Set<string>,
): Promise<string[]> {
  const ready: string[] = [];
  for (const [index, input] of context.inputs.entries()) {
    const kind = (await imageKindOf(input)).format;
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
        op: { kind: 'convert', format: kind === 'raw' ? 'jpeg' : 'png' },
      },
      { signal: context.signal },
    );
    if (!result.file) {
      throw new Error(`“${shownName(input)}” couldn’t be read.`);
    }
    if (result.note) notes.add(result.note);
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
      // What the worker said of how a picture was made (a RAW file made
      // by LibRaw), once each, before anything the PDF's own work says:
      // only a job's last note is kept.
      const notes = new Set<string>();
      const ready = await readyPictures(context, work, notes);
      if (context.signal.aborted) return;
      const said = [...notes];
      if (said.length > 0) context.note(said.join(' '));
      const note = (text: string) => context.note([...said, text].join(' '));

      if (!values.each || inputs.length === 1) {
        await pdf(
          { ...context, inputs: ready, note },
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
            note,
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
