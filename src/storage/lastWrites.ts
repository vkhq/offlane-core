// SPDX-License-Identifier: GPL-3.0-or-later
// The last writes of what the core keeps, as it quits. A file is written
// beside its place and then moved into it, so a process that ends between the
// two leaves the old file, and the last change is lost. Each store says when
// it has nothing left to write, and the core's shutdown waits for them all
// together, but never for long: a disk that doesn't answer mustn't keep
// Offlane from quitting.

/** Waits for each store's last write, by the name the log gives it. */
export type LastWrites = Readonly<Record<string, () => Promise<unknown>>>;

/** Resolves once `turn`, a queue of writes read afresh each time, has nothing
 *  more in it. Never rejects: whoever asked for a write hears if it failed. */
export async function lastWrite(turn: () => Promise<unknown>): Promise<void> {
  for (;;) {
    const last = turn();
    await last.catch(() => {});
    if (turn() === last) return;
  }
}

/** Waits for all of `writes`, for `ms` at most. Gives the names of those
 *  that were still under way then; one that fails is logged and is over. */
export async function finishWrites(
  writes: LastWrites,
  ms: number,
): Promise<string[]> {
  const waiting = new Set(Object.keys(writes));
  const all = Object.entries(writes).map(async ([name, written]) => {
    try {
      await written();
    } catch (error) {
      console.error(`[quit] ${name} failed:`, error);
    }
    waiting.delete(name);
  });
  let late: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(all),
    new Promise<void>((resolve) => {
      late = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(late);
  return [...waiting];
}
