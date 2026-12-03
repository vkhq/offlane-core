// How big a save would be, worked out before it is made, so a job that
// would run the engine out of memory is turned away in plain words at once,
// rather than after it has filled the worker's memory and been ended.
//
// The engine's memory stops at 2 GB, and a save holds the file being made
// in it whole, with room to grow while it is written: a file of about
// 400 MB was seen to need all of it. So a save is kept to MAX_SAVE_BYTES,
// the same limit the screens show.
//
// A page's share of its file is taken to be an even share: rough, but it
// is how the screens guess too, so what they say and what a job does
// agree. A page used twice in one part is counted once, as a copy shares
// everything it shows with its first use.
//
// No Electron, Node, React or engine imports, so the page and the unit
// tests load it.

import { MAX_SAVE_BYTES } from './desk';
import type { PagePlan } from './plan';

/** What a save needs to know of each file it reads from. */
export interface FileSize {
  bytes: number;
  pages: number;
}

/** What a blank page takes in a file: a few small objects. */
export const BLANK_PAGE_BYTES = 200;

/** A size that makes sense, or 0. */
const sane = (value: number) =>
  Number.isFinite(value) && value > 0 ? value : 0;

/**
 * About how big each part of `plan` would be, in bytes, made from `files`
 * by their place in the job's inputs. A part that uses a file not given
 * can't be known, and is endless, so a mistake turns a save away rather
 * than letting it run out.
 */
export function partBytes(
  plan: PagePlan,
  files: readonly FileSize[],
): number[] {
  return plan.parts.map((part) => {
    const used = new Map<number, Set<number>>();
    let blanks = 0;
    for (const page of part.pages) {
      if (page[0] === 'b') {
        blanks++;
        continue;
      }
      const [, file, index] = page;
      const seen = used.get(file) ?? new Set<number>();
      seen.add(index);
      used.set(file, seen);
    }
    let bytes = blanks * BLANK_PAGE_BYTES;
    for (const [file, pages] of used) {
      const size = files[file];
      if (!size) return Infinity;
      const whole = sane(size.bytes);
      const count = Math.floor(sane(size.pages));
      // A file that says it has no pages is counted whole.
      bytes +=
        count > 0 ? (whole * Math.min(pages.size, count)) / count : whole;
    }
    return bytes;
  });
}

/** Whether any part of `plan`, made from `files`, would be too big to
 *  save in one go. */
export function planTooBig(plan: PagePlan, files: readonly FileSize[]) {
  return partBytes(plan, files).some((bytes) => !(bytes <= MAX_SAVE_BYTES));
}
