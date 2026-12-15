// SPDX-License-Identifier: GPL-3.0-or-later
// What the core and the spreadsheet worker say to each other, and the checks
// each side makes of what it is told. Neither trusts the other: the worker
// works only on the file and in the folder a job names, both absolute and
// plain, and the core takes back only files inside that folder.
//
// No Electron import, and nothing of the converter itself, which only the
// worker loads.
import path from 'node:path';

import {
  MAX_SHEETS,
  type SheetFormat,
  isSheetFormat,
} from '../../shared/sheets/formats';

/** One conversion: the file to read, the folder to write in (empty, the
 *  job's own), and the format to write. */
export type SheetJob = { input: string; dir: string; to: SheetFormat };

/** One file the worker made, and the sheet it holds; a workbook holds
 *  every sheet, and names none. */
export type SheetFile = { file: string; sheet: string | null };

/** What a conversion made, and the line said with it. */
export type SheetResult = { files: SheetFile[]; note: string | null };

export type ToSheetWorker = { type: 'run'; id: string; job: SheetJob };

export type FromSheetWorker =
  | { type: 'done'; id: string; result: SheetResult }
  | { type: 'failed'; id: string; message: string };

/** The longest note or message taken from the worker. */
const MAX_WORDS = 1000;

/** The longest sheet name taken back: Excel's are at most 31 characters,
 *  OpenDocument's can be longer. */
const MAX_SHEET_NAME = 256;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const ID = /^[A-Za-z0-9-]{1,64}$/;

/** An absolute path with no `.`, `..` or empty part, and no NUL. */
export function isPlainPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 1 &&
    value.length < 4096 &&
    path.isAbsolute(value) &&
    !value.includes('\0') &&
    path.normalize(value) === value &&
    !value.endsWith(path.sep)
  );
}

/** The job main sent, or null if it isn't one the worker runs. */
export function checkToWorker(raw: unknown): ToSheetWorker | null {
  if (!isObject(raw) || raw.type !== 'run') return null;
  if (typeof raw.id !== 'string' || !ID.test(raw.id)) return null;
  const { job } = raw;
  if (!isObject(job)) return null;
  if (!isPlainPath(job.input) || !isPlainPath(job.dir)) return null;
  if (!isSheetFormat(job.to)) return null;
  return {
    type: 'run',
    id: raw.id,
    job: { input: job.input, dir: job.dir, to: job.to },
  };
}

/**
 * What the worker said of the job `id`, working in `dir`, or null if it
 * isn't something it could say: another job's answer, a file outside the
 * folder, or too many of them.
 */
export function checkFromWorker(
  raw: unknown,
  id: string,
  dir: string,
): FromSheetWorker | null {
  if (!isObject(raw) || raw.id !== id) return null;
  if (raw.type === 'failed') {
    return typeof raw.message === 'string' &&
      raw.message.length > 0 &&
      raw.message.length <= MAX_WORDS
      ? { type: 'failed', id, message: raw.message }
      : null;
  }
  if (raw.type !== 'done' || !isObject(raw.result)) return null;
  const { files, note } = raw.result;
  if (note !== null && (typeof note !== 'string' || note.length > MAX_WORDS)) {
    return null;
  }
  if (!Array.isArray(files) || files.length === 0) return null;
  if (files.length > MAX_SHEETS) return null;
  const checked: SheetFile[] = [];
  for (const made of files as unknown[]) {
    if (!isObject(made)) return null;
    const { file, sheet } = made;
    if (!isPlainPath(file) || path.dirname(file) !== dir) return null;
    if (
      sheet !== null &&
      (typeof sheet !== 'string' || sheet.length > MAX_SHEET_NAME)
    ) {
      return null;
    }
    checked.push({ file, sheet });
  }
  return { type: 'done', id, result: { files: checked, note } };
}
