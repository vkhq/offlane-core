// The messages between the main process and the image worker, and their
// checks. Each side checks what it gets: the worker takes only a job it can
// run safely, and main only an answer to the job it sent, naming a file in
// that job's own folder.
//
// No Electron or sharp import: tests and both processes load it.
import path from 'node:path';

import {
  CUTOUT_EXTENSIONS,
  type CutoutFormat,
  type CutoutOp,
  MAX_SIDE,
  type Rgb,
} from '../../shared/images/cutout';
import { type BackdropOp, readBackdrop } from '../../shared/images/backdrop';
import { type MarkupOp, readMarkUp } from '../../shared/images/markup';
import type { ExifDrop } from './exif';
import type { RawAccess } from './raw/access';
import { type ImageFormat, convertFormats } from './formats';
import type { ImageOp } from './plan';

/** One picture's work: the file, the folder to write in, what to do; and,
 *  added by the pool as it starts, LibRaw for a RAW file macOS can't open
 *  (see raw/access.ts). */
export type ImageJob = {
  input: string;
  dir: string;
  op: ImageOp | CutoutOp | MarkupOp | BackdropOp;
  raw?: RawAccess;
};

/** What came of it: the file made (in the job's folder) and its extension,
 *  or no file when there was nothing worth keeping, with what to tell the
 *  person. */
export type ImageResult = { file: string | null; ext: string; note?: string };

/** Main to the worker: run this job. */
export type ToWorker = { type: 'run'; id: string; job: ImageJob };

/** The worker to main, about the job it is running. */
export type FromWorker =
  | { type: 'progress'; id: string; percent: number }
  | { type: 'done'; id: string; result: ImageResult }
  | { type: 'failed'; id: string; message: string };

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** A job's id: short, plain characters. */
const isId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value);

/** An absolute path of reasonable length, with nothing a program could
 *  misread in it. */
const isPath = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 1 &&
  value.length <= 4096 &&
  !value.includes('\0') &&
  path.isAbsolute(value) &&
  path.normalize(value) === value;

const formats: readonly string[] = Object.values(convertFormats);
const turns = [0, 90, 180, 270];

/** A colour as red, green and blue from untrusted data, or null. */
const isRgb = (value: unknown): value is Rgb =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every((part) => Number.isInteger(part) && part >= 0 && part <= 255);

/** An operation from untrusted data, or null. */
export function checkOp(
  raw: unknown,
): ImageOp | CutoutOp | MarkupOp | BackdropOp | null {
  const op = record(raw);
  switch (op?.kind) {
    case 'backdrop': {
      const backdrop = readBackdrop(op.backdrop);
      return backdrop ? { kind: 'backdrop', backdrop } : null;
    }
    case 'markup': {
      // Checked whole again here, as anything a worker is sent is.
      const work = readMarkUp(op.work);
      return work ? { kind: 'markup', work } : null;
    }
    case 'cutout-source':
      return op.longest === null ||
        (Number.isInteger(op.longest) &&
          (op.longest as number) >= 16 &&
          (op.longest as number) <= MAX_SIDE)
        ? { kind: 'cutout-source', longest: op.longest as number | null }
        : null;
    case 'cutout': {
      const { background, format, crop, before } = op;
      if (background !== null && !isRgb(background)) return null;
      if (
        typeof format !== 'string' ||
        !Object.hasOwn(CUTOUT_EXTENSIONS, format) ||
        typeof crop !== 'boolean' ||
        (before !== null && !isPath(before))
      ) {
        return null;
      }
      return {
        kind: 'cutout',
        background: background === null ? null : [...background],
        format: format as CutoutFormat,
        crop,
        before,
      };
    }
    case 'convert':
      return typeof op.format === 'string' && formats.includes(op.format)
        ? { kind: 'convert', format: op.format as ImageFormat }
        : null;
    case 'resize':
      return Number.isInteger(op.width) &&
        (op.width as number) >= 16 &&
        (op.width as number) <= 16_384
        ? { kind: 'resize', width: op.width as number }
        : null;
    case 'compress': {
      if (
        typeof op.quality !== 'number' ||
        !(op.quality >= 0 && op.quality <= 100)
      ) {
        return null;
      }
      if (op.scale === undefined) {
        return { kind: 'compress', quality: op.quality };
      }
      // A share of the width, more than nothing and never wider.
      return typeof op.scale === 'number' && op.scale > 0 && op.scale <= 1
        ? { kind: 'compress', quality: op.quality, scale: op.scale }
        : null;
    }
    case 'rotate':
      return turns.includes(op.turn as number) && typeof op.flip === 'boolean'
        ? {
            kind: 'rotate',
            turn: op.turn as 0 | 90 | 180 | 270,
            flip: op.flip,
          }
        : null;
    case 'flatten':
      return Object.keys(op).length === 1 ? { kind: 'flatten' } : null;
    case 'strip': {
      const drop = record(op.drop);
      if (!drop) return null;
      const { location, camera, dateTime } = drop;
      return typeof location === 'boolean' &&
        typeof camera === 'boolean' &&
        typeof dateTime === 'boolean'
        ? { kind: 'strip', drop: { location, camera, dateTime } as ExifDrop }
        : null;
    }
    default:
      return null;
  }
}

/** LibRaw as main said it for a job, from untrusted data; undefined if it
 *  isn't one of the shapes it can be. */
export function checkRawAccess(value: unknown): RawAccess | undefined {
  if (value === null || value === undefined) return null;
  const access = record(value);
  if (!access) return undefined;
  const keys = Object.keys(access);
  if (keys.length !== 1) return undefined;
  if (isPath(access.program)) return { program: access.program };
  if (access.offer === 'install' || access.offer === 'update') {
    return { offer: access.offer };
  }
  return undefined;
}

/** What main sent, as the worker checks it, or null. */
export function checkToWorker(raw: unknown): ToWorker | null {
  const message = record(raw);
  const job = record(message?.job);
  if (message?.type !== 'run' || !isId(message.id) || !job) return null;
  const op = checkOp(job.op);
  const access = checkRawAccess(job.raw);
  if (!op || !isPath(job.input) || !isPath(job.dir) || access === undefined) {
    return null;
  }
  return {
    type: 'run',
    id: message.id,
    job: { input: job.input, dir: job.dir, op, raw: access },
  };
}

/** What the worker sent about the job `id` writing in `dir`, as main
 *  checks it, or null. */
export function checkFromWorker(
  raw: unknown,
  id: string,
  dir: string,
): FromWorker | null {
  const message = record(raw);
  if (!message || message.id !== id) return null;
  switch (message.type) {
    case 'progress':
      return typeof message.percent === 'number' &&
        message.percent >= 0 &&
        message.percent <= 100
        ? { type: 'progress', id, percent: message.percent }
        : null;
    case 'failed':
      return typeof message.message === 'string' &&
        message.message.length > 0 &&
        message.message.length <= 500
        ? { type: 'failed', id, message: message.message }
        : null;
    case 'done': {
      const result = record(message.result);
      if (!result) return null;
      const { file, ext, note } = result;
      if (typeof ext !== 'string' || !/^[a-z]{3,4}$/.test(ext)) return null;
      // Only a file of its own, in the job's own folder.
      if (
        file !== null &&
        (!isPath(file) ||
          path.dirname(file) !== dir ||
          path.extname(file) !== `.${ext}`)
      ) {
        return null;
      }
      if (
        note !== undefined &&
        (typeof note !== 'string' || note.length > 1000)
      ) {
        return null;
      }
      return {
        type: 'done',
        id,
        result: { file, ext, ...(note !== undefined && { note }) },
      };
    }
    default:
      return null;
  }
}
