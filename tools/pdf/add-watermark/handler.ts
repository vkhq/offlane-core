// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  STAMP_UNREADABLE,
  readStamp,
  type HandlerContext,
  defineHandler,
  imageKindOf,
  imageRunner,
  pdf,
  pdfPasswords,
  workFolderPrefix,
} from '../../backend';
import { options } from './options';
import { NO_PICTURE, NOT_A_PICTURE, PICTURE_UNREADABLE, SUFFIX } from './work';

/**
 * The picture as the PDF job takes it: a PNG as it is, and any other kind
 * (JPEG, HEIC, WebP, TIFF, GIF, camera RAW and the rest) made into a PNG
 * by the image worker first, stood the right way up, in `work()`, a folder
 * made when it is needed, with the worker's note on how it was made, if
 * any. A file that isn't a picture, or one the worker can't read, fails
 * the run.
 */
async function readyPicture(
  context: HandlerContext<unknown>,
  file: string,
  work: () => Promise<string>,
): Promise<{ file: string; note?: string }> {
  const kind = (await imageKindOf(file)).format;
  if (kind === 'png') return { file: path.resolve(file) };
  if (kind === null || kind === 'svg') throw new Error(NOT_A_PICTURE);
  const dir = path.join(await work(), 'picture');
  await mkdir(dir);
  const result = await imageRunner().run(
    {
      input: path.resolve(file),
      dir: path.resolve(dir),
      op: { kind: 'convert', format: 'png' },
    },
    { signal: context.signal },
  );
  if (!result.file) throw new Error(PICTURE_UNREADABLE);
  return {
    file: path.resolve(result.file),
    ...(result.note && { note: result.note }),
  };
}

/**
 * Saves a copy of a PDF with a watermark across its pages, or the pages
 * chosen: words, or a picture sent beside the run, turned and as faint as
 * the page chose. The file given is never changed; the copy is named as
 * typed, or after the file with "-watermarked".
 */
export default defineHandler({
  options,
  async run(context) {
    const { values } = context;
    const stamp = readStamp(values.stamp);
    if (stamp?.kind !== 'watermark') throw new Error(STAMP_UNREADABLE);
    const wantsPicture = stamp.text === '';
    if (wantsPicture && !values.picture) throw new Error(NO_PICTURE);
    // A PDF screen names the passwords of its files by one ticket.
    const [password = ''] = values.password
      ? pdfPasswords(values.password, [context.input])
      : [];

    // A picture made over goes beside the results, on the same disk, and
    // is deleted however the run ends.
    let folder: string | null = null;
    const work = async () => {
      if (folder) return folder;
      const probe = context.outputPath(SUFFIX, 'pdf');
      context.unusedPath?.(probe);
      folder = await mkdtemp(path.join(path.dirname(probe), workFolderPrefix));
      return folder;
    };
    try {
      const ready = wantsPicture
        ? await readyPicture(context, values.picture, work)
        : undefined;
      const picture = ready?.file;
      if (context.signal.aborted) return;
      // How the picture was made (a RAW file made by LibRaw), before
      // anything the PDF's own work says: only a job's last note is kept.
      const made = ready?.note;
      if (made) context.note(made);
      await pdf(
        made
          ? { ...context, note: (text) => context.note(`${made} ${text}`) }
          : context,
        {
          kind: 'stamp',
          input: context.input,
          stamp,
          ...(picture !== undefined && { picture }),
        },
        {
          ...(password && { secrets: { open: [password] } }),
          suffix: SUFFIX,
          name: values.name.trim(),
        },
      );
    } finally {
      if (folder) {
        await rm(folder, { recursive: true, force: true }).catch(() => {
          // Nothing more can be done; it is hidden, beside the results.
        });
      }
    }
  },
});
