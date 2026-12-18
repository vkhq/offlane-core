// SPDX-License-Identifier: GPL-3.0-or-later
// A search that gives way to the next. The launcher sends a new query for
// each key, and the core answers on one thread: a search that ran from end
// to end would keep the next key's request unread until it was done, only
// for its own answer to be thrown away. So a search is written as steps,
// with a stop between its sources, and run in turns: at each stop the
// process reads what has come in, and a search that a later one has taken
// the place of ends there, having done nothing more. Run straight through,
// the same steps give the same answer, at the same cost as before.
// No Electron import, so unit tests load it.

import type { SearchTrace } from './trace';

/** A piece of work in steps: each `yield` is a place it may stop. */
export type Steps<T> = Generator<void, T, void>;

/** Every step, one after another, with no stop: the answer at once. */
export function runThrough<T>(steps: Steps<T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Gives the process one turn: what has come in on a socket is read, and
 *  the requests in it are started, before this resolves. */
export function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Runs `steps` a step a turn: before each one (the first too, so a request
 * read with a later one in the same piece stops before doing anything),
 * the process reads what has come in, and once `stale()` says a later
 * request has taken this one's place, it ends with null and its steps are
 * closed. Nothing of it is left waiting: no timer, no turn.
 */
export async function runInTurns<T>(
  steps: Steps<T>,
  stale: () => boolean,
): Promise<T | null> {
  try {
    for (;;) {
      await nextTurn();
      if (stale()) return null;
      const step = steps.next();
      if (step.done) return step.value;
    }
  } finally {
    // Ends the steps where they stopped, running their own `finally`s.
    steps.return(undefined as never);
  }
}

/** `steps`, each timed by `trace` as `name`: the part's time is the sum of
 *  its steps', without the stops between them. */
export function* timedSteps<T>(
  trace: SearchTrace,
  name: string,
  steps: Steps<T>,
): Steps<T> {
  for (;;) {
    const step = trace.time(name, () => steps.next());
    if (step.done) return step.value;
    yield;
  }
}
