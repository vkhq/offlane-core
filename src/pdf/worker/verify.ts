// Checks a PDF a job has just written, before it is given its name: that it
// opens, that its password (if it has one) still works, and that it has the
// pages it should, each the size it should be as seen. A file that fails is
// never kept, so what the person gets is always what they were shown.
//
// No Electron import, so tests load it under plain Node.
import { readFile } from 'node:fs/promises';

import { WorkFailure } from './context';
import { openPdf } from './engine';
import { NOT_SAVED, isOutOfMemory } from './write';

/** A page's width and height as seen, in points. */
export type Size = readonly [width: number, height: number];

/** What a saved PDF must be. */
export interface Expected {
  /** Each page's size as seen, in order. */
  sizes: readonly Size[];
  /** The password that opened the PDF it was made from, which opens this
   *  one too if it is locked; empty if there was none. */
  password: string;
}

/** How far apart two sides may be and still be the same, in points: the
 *  engine keeps sizes as single-precision numbers. */
const SLACK = 0.5;

/** Whether two sizes are the same, as near as a PDF keeps them. */
export function sameSize(a: Size, b: Size): boolean {
  return (
    Number.isFinite(a[0]) &&
    Number.isFinite(a[1]) &&
    Math.abs(a[0] - b[0]) <= SLACK + Math.abs(b[0]) * 1e-6 &&
    Math.abs(a[1] - b[1]) <= SLACK + Math.abs(b[1]) * 1e-6
  );
}

/** The width and height of a rectangle the engine gives. */
export function sizeOf(bounds: readonly number[]): Size {
  const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = bounds;
  return [x1 - x0, y1 - y0];
}

/**
 * Opens `file` afresh and throws, with words for the person, unless it is
 * what `expected` says. Running out of memory while checking is passed on
 * as it is, so it can be told as a file too big to save.
 */
export async function verifySaved(
  file: string,
  expected: Expected,
): Promise<void> {
  let document;
  try {
    document = await openPdf(await readFile(file));
  } catch (error) {
    if (isOutOfMemory(error)) throw error;
    throw new WorkFailure(NOT_SAVED);
  }
  try {
    if (
      document.needsPassword() &&
      document.authenticatePassword(expected.password) === 0
    ) {
      throw new WorkFailure(NOT_SAVED);
    }
    if (!document.isPDF() || document.countPages() !== expected.sizes.length) {
      throw new WorkFailure(NOT_SAVED);
    }
    expected.sizes.forEach((size, index) => {
      const page = document.loadPage(index);
      try {
        if (!sameSize(sizeOf(page.getBounds()), size)) {
          throw new WorkFailure(NOT_SAVED);
        }
      } finally {
        page.destroy();
      }
    });
  } catch (error) {
    if (error instanceof WorkFailure || isOutOfMemory(error)) throw error;
    throw new WorkFailure(NOT_SAVED);
  } finally {
    document.destroy();
  }
}
