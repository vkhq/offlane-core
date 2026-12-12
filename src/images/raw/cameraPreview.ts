// SPDX-License-Identifier: GPL-3.0-or-later
// Convert Images' Camera's Preview: the JPEG a camera saved inside its RAW
// file, taken out by the camera RAW reader (engines/libraw.ts) and saved as
// it was, with the RAW file's details and orientation added (previewJpeg.ts).
// To another format, that JPEG is converted as any JPEG would be. A RAW
// file with no JPEG the reader can use is made the usual way instead, by
// macOS, and the note says so.
//
// What the reader can't open or give is made the usual way too, as macOS
// may know a camera LibRaw doesn't yet. Cancelling never does so.
//
// The reader works on a copy of the file in the job's own folder, so what
// it is asked about and what it takes the picture from are the same bytes,
// even if the file is changed or swapped while the job runs.
//
// No Electron import, so it can be driven by plain Node in tests.
import { constants, createWriteStream } from 'node:fs';
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import { RawError, RawReader } from '../../engines/libraw';
import { RAW_PROGRAM } from '../../toolkits/catalog';
import type { HandlerContext } from '../../tools/queue';
import { writeOutput } from '../../tools/output';
import { type ImageFormat, extensionOf } from '../formats';
import { imageKindOf, withFileSource } from '../kind';
import { RAW_UNREADABLE } from '../os-image';
import { imageRunner } from '../pool';
import { runImage } from '../run';
import { detectImage } from './detect';
import { exifFromFacts, jpegWithExif } from './previewJpeg';
import type { RawFacts, RawPreview } from './types';

/** The largest RAW file the reader opens, as it refuses larger ones. */
const MAX_RAW_BYTES = 1024 ** 3;
/** The largest preview read into memory: far more than any camera saves. */
const MAX_PREVIEW_BYTES = 128 * 1024 ** 2;
/** Under this many pixels, a preview is said to be small. */
const SMALL_PREVIEW = 2_000_000;

export const NO_PREVIEW_NOTE =
  'This file has no camera preview, so the full picture was made.';

/** The note for a preview of `width` × `height` as saved, or null if it
 *  isn't small. Said the way up it is shown. */
export function smallPreviewNote(preview: RawPreview): string | null {
  if (preview.width * preview.height >= SMALL_PREVIEW) return null;
  const turned = preview.orientation >= 5;
  const [w, h] = turned
    ? [preview.height, preview.width]
    : [preview.width, preview.height];
  return `The camera saved only a small preview: ${w} × ${h}.`;
}

/** Whether `facts` list a JPEG preview the reader could take out. */
export const hasJpegPreview = (facts: RawFacts) =>
  facts.previews.some((preview) => preview.format === 'jpeg');

/** What may run the work: the job, with the reader and the image worker
 *  given rather than found, for tests. */
export type PreviewDeps = {
  reader: RawReader;
  convert?: (
    input: string,
    dir: string,
    format: ImageFormat,
    context: HandlerContext<unknown>,
  ) => Promise<{ file: string; ext: string } | null>;
  /** The usual way, by macOS: runImage. */
  full?: (
    context: HandlerContext<unknown>,
    format: ImageFormat,
  ) => Promise<void>;
};

const convertInWorker: NonNullable<PreviewDeps['convert']> = async (
  input,
  dir,
  format,
  context,
) => {
  const result = await imageRunner().run(
    {
      input: path.resolve(input),
      dir: path.resolve(dir),
      op: { kind: 'convert', format },
    },
    { signal: context.signal, onProgress: context.progress },
  );
  if (result.note) context.note(result.note);
  return result.file ? { file: result.file, ext: result.ext } : null;
};

const fullPicture: NonNullable<PreviewDeps['full']> = (context, format) =>
  runImage(context, { op: { kind: 'convert', format }, suffix: '' });

/** The reader for the job, through the queue, which checked it was there
 *  when the run was added; null if it isn't installed now. */
export function jobRawReader(
  context: HandlerContext<unknown>,
): RawReader | null {
  let program: string;
  try {
    if (!context.program) return null;
    program = context.program('media', RAW_PROGRAM);
  } catch {
    return null;
  }
  return new RawReader({ program: () => program, run: context.run });
}

/** Copies the job's input into `dir`, as a file of its own, and checks the
 *  copy is a RAW file no larger than the reader opens. The input is opened
 *  once, without waiting, and copied from what was opened: a file swapped
 *  for a pipe meanwhile is refused, never waited on. */
async function copyOfInput(
  input: string,
  dir: string,
  signal: AbortSignal,
): Promise<string> {
  const kind = (await imageKindOf(input)).rawExtension ?? 'raw';
  const copy = path.join(dir, `source.${kind}`);
  const handle = await open(input, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('This isn’t a file.');
    if (info.size > MAX_RAW_BYTES) {
      throw new Error('This RAW file is too large to open.');
    }
    await pipeline(
      handle.createReadStream({
        start: 0,
        end: MAX_RAW_BYTES,
        autoClose: false,
      }),
      createWriteStream(copy, { flags: 'wx' }),
      { signal },
    );
  } finally {
    await handle.close().catch(() => {});
  }
  // The copy is what is read from now on: checked again, as the file may
  // have changed since it was first looked at.
  const copied = await stat(copy);
  const again = await withFileSource(copy, (source) =>
    detectImage(source, path.basename(input)),
  ).catch(() => null);
  if (copied.size > MAX_RAW_BYTES || !again?.rawExtension) {
    throw new Error('The file changed while it was being read.');
  }
  return copy;
}

/** Reads a file of ours, made by the reader, no larger than it said. */
async function readOurs(file: string, bytes: number): Promise<Uint8Array> {
  if (bytes > MAX_PREVIEW_BYTES) {
    throw new RawError('failed', 'The camera’s preview is too large.');
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const data = await readFile(handle);
    if (data.length !== bytes) {
      throw new RawError('failed', 'The camera’s preview changed.');
    }
    return data;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Said when the reader couldn't give a preview it found, or one it gave
 *  wasn't the JPEG it said. */
export const UNREAD_PREVIEW_NOTE =
  'The camera’s preview couldn’t be read, so the full picture was made.';

/**
 * Saves the camera's preview from the job's RAW file in `format`. A RAW
 * file with no JPEG preview the reader can use, or one the reader can't
 * open, is made the usual way, with a note. The job's notes are joined, as
 * only its last one is kept.
 */
export async function cameraPreview(
  context: HandlerContext<unknown>,
  format: ImageFormat,
  deps: PreviewDeps,
): Promise<void> {
  const notes: string[] = [];
  const job: HandlerContext<unknown> = {
    ...context,
    note: (text) => notes.push(text),
  };
  const convert = deps.convert ?? convertInWorker;
  let fallBack: string | null = null;
  const make = async (dir: string) => {
    const copy = await copyOfInput(
      path.resolve(context.input),
      dir,
      context.signal,
    );
    const facts = await deps.reader.identify(copy, context.signal);
    if (!hasJpegPreview(facts)) {
      fallBack = NO_PREVIEW_NOTE;
      return null;
    }
    const taken = path.join(dir, 'preview.jpg');
    const preview = await deps.reader.preview(copy, taken, context.signal);
    await rm(copy, { force: true });
    const jpeg = jpegWithExif(
      await readOurs(taken, preview.bytes),
      exifFromFacts(facts, preview.orientation),
      preview,
    );
    await rm(taken, { force: true });
    // A preview that isn't the JPEG it said it was isn't one to use.
    if (!jpeg) {
      fallBack = UNREAD_PREVIEW_NOTE;
      return null;
    }
    const small = smallPreviewNote(preview);
    if (small) job.note(small);
    const picture = path.join(dir, 'picture.jpg');
    await writeFile(picture, jpeg, { flag: 'wx' });
    if (format === 'jpeg') return { file: picture, ext: 'jpg' };
    // The worker makes its file in a folder of its own, moved up after,
    // as writeOutput takes only a file in the folder it gave.
    const own = path.join(dir, 'converted');
    await mkdir(own);
    const made = await convert(picture, own, format, job);
    if (!made) return null;
    const placed = path.join(dir, `out.${made.ext}`);
    await rename(made.file, placed);
    return { file: placed, ext: made.ext };
  };
  try {
    await writeOutput(job, '', extensionOf[format], async (dir) => {
      try {
        return await make(dir);
      } catch (error) {
        if (context.signal.aborted) throw new Error('Cancelled');
        if (error instanceof RawError) {
          if (error.code === 'cancelled') throw new Error('Cancelled');
          // What the reader can't do, macOS may: a camera newer than
          // LibRaw, or a preview it can't give.
          fallBack =
            error.code === 'no-preview' ? NO_PREVIEW_NOTE : UNREAD_PREVIEW_NOTE;
          return null;
        }
        throw plainError(error);
      }
    });
    if (fallBack) {
      if (context.signal.aborted) throw new Error('Cancelled');
      job.note(fallBack);
      await (deps.full ?? fullPicture)(job, format);
    }
  } finally {
    if (notes.length > 0) context.note(notes.join(' '));
  }
}

/** A file error in words, without the path Node puts in its own; a full
 *  disk is left for writeOutput to say. Other errors are already words. */
function plainError(error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code !== 'string' || code === 'ENOSPC') return error;
  if (code === 'ABORT_ERR') return new Error('Cancelled');
  return new Error('Offlane couldn’t read this file.');
}

/** What Convert Images says when macOS can't open a RAW file that has a
 *  JPEG preview the reader can take out. */
export const CHOOSE_PREVIEW = `${RAW_UNREADABLE} Choose Camera’s Preview to get the picture the camera saved.`;

/**
 * `error`, or, if it is macOS saying it can't open the job's RAW file and
 * the reader finds a JPEG preview in it, the same words with the way to
 * get that picture. Never throws for the asking.
 */
export async function withPreviewOffer(
  context: HandlerContext<unknown>,
  error: unknown,
  reader: RawReader | null,
): Promise<unknown> {
  if (
    !reader ||
    context.signal.aborted ||
    !(error instanceof Error) ||
    error.message !== RAW_UNREADABLE
  ) {
    return error;
  }
  try {
    const facts = await reader.identify(
      path.resolve(context.input),
      context.signal,
    );
    return hasJpegPreview(facts) ? new Error(CHOOSE_PREVIEW) : error;
  } catch {
    return error;
  }
}
