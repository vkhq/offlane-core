// Turns a job away before it starts when what it would save is too big for
// the engine's memory (see shared/pdf/room.ts). Without this, such a job
// fills the worker's memory until the engine gives up or the process is
// ended, which takes seconds and gigabytes and ends in vaguer words.
//
// Work that rewrites a whole file opens it with `openWhole`, which looks
// at the file's size first. Work that saves pages asks `refuseBigPlan`
// with its plan, which opens each file it reads from only to count its
// pages: opening reads little, even of a large file.
//
// No Electron import, so tests load it under plain Node.
import { statSync } from 'node:fs';

import { TOO_BIG_TO_SAVE, tooBigToSave } from '../../../shared/pdf/desk';
import type { PagePlan } from '../../../shared/pdf/plan';
import { type FileSize, planTooBig } from '../../../shared/pdf/room';
import { WorkFailure } from './context';
import { openSource } from './source';

/** How big the file at `input` is, or null if it can't be looked at now;
 *  opening it says why in words of its own. Looked at at once, as opening
 *  it is, so a file that isn't there is said as soon as it was before. */
function bytesOf(input: string): number | null {
  try {
    return statSync(input).size;
  } catch {
    return null;
  }
}

/**
 * The PDF at `input`, as `openSource` opens it, for work that saves all of
 * it again: turned away first if it is too big to save in one go.
 */
export async function openWhole(input: string, password: string) {
  const bytes = bytesOf(input);
  if (bytes !== null && tooBigToSave(bytes)) {
    throw new WorkFailure(TOO_BIG_TO_SAVE);
  }
  return openSource(input, password);
}

/**
 * Turns away a plan that would make any part too big to save in one go.
 * Each input the plan uses is opened, with its password, to count its
 * pages; one that can't be opened fails here, in the words the work itself
 * would have used.
 */
export async function refuseBigPlan(
  plan: PagePlan,
  inputs: readonly string[],
  passwords: readonly string[],
): Promise<void> {
  const used = new Set<number>();
  for (const part of plan.parts)
    for (const page of part.pages) if (page[0] === 'p') used.add(page[1]);
  const files: FileSize[] = [];
  for (const [at, input] of inputs.entries()) {
    if (!used.has(at)) {
      files.push({ bytes: 0, pages: 0 });
      continue;
    }
    const pdf = await openSource(input, passwords[at] ?? '');
    let pages: number;
    try {
      pages = pdf.countPages();
    } finally {
      pdf.destroy();
    }
    files.push({ bytes: bytesOf(input) ?? 0, pages });
  }
  if (planTooBig(plan, files)) throw new WorkFailure(TOO_BIG_TO_SAVE);
}
