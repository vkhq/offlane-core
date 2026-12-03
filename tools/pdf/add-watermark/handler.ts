// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  type HandlerContext,
  defineHandler,
  imageRunner,
  pdf,
  pdfPasswords,
  sniffImage,
  workFolderPrefix,
} from '../../backend';
import { STAMP_UNREADABLE, readStamp } from '../../../shared/pdf/stamp';
import { options } from './options';
import { NO_PICTURE, NOT_A_PICTURE, PICTURE_UNREADABLE, SUFFIX } from './work';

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
 * The picture as the PDF job takes it: a PNG as it is, and any other kind
 * (JPEG, HEIC, WebP, TIFF, GIF and the rest) made into a PNG by the image
 * worker first, stood the right way up, in `work()`, a folder made when it
 * is needed. A file that isn't a picture, or one the worker can't read,
 * fails the run.
 */
async function readyPicture(
  context: HandlerContext<unknown>,
  file: string,
  work: () => Promise<string>,
): Promise<string> {
  const kind = sniffImage(await head(file));
  if (kind === 'png') return path.resolve(file);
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
  return path.resolve(result.file);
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
      const picture = wantsPicture
        ? await readyPicture(context, values.picture, work)
        : undefined;
      if (context.signal.aborted) return;
      await pdf(
        context,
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
