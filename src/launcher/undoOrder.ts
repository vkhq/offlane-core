// SPDX-License-Identifier: GPL-3.0-or-later
// What ⌘Z with nothing typed undoes, decided in one place: the steps are
// asked in order, and the first with something to take back takes it. The
// same steps say what ⌘Z would undo now and until when, without doing it,
// so `launcher.undo` and `launcher.undoNext` can't disagree. UndoWatch tells
// a face each time that answer changes, also when a window of ten seconds
// runs out. Each ⌘Z leaves one line in the log: what was asked, and how it
// was answered, in counts and ids only. No Electron import: the steps and
// the clock are passed in, so tests run it with the real parts and fakes.
import {
  sameUndoNext,
  undoNote,
  type UndoNext,
} from '../../shared/launcher/undo';
import type { Pins } from './features/pins';
import type { QuickAddView } from './features/quickAdd';
import type { QuickRuns } from './features/quickrun';

/** What a step would take back now; never "nothing", which is null. */
export type UndoFound = Exclude<UndoNext, { what: null }>;

/** One thing ⌘Z may take back. */
export interface UndoStep {
  /** What it would take back now, and until when; null for nothing. Never
   *  changes anything. */
  next(): UndoFound | null;
  /** Takes it back, and says what was done; null if by now there is
   *  nothing, so the next step is tried, as before. */
  undo(): Promise<UndoDone | null> | UndoDone | null;
}

/** What a step did: what the person is told, and for the log whether
 *  anything was taken back and why or how much, never with a file's name. */
export interface UndoDone {
  said: string;
  undone: boolean;
  why?: string;
}

/** A step's words to the person as what it did, where saying anything at
 *  all means it was taken back. */
const taken = (said: string | null): UndoDone | null =>
  said === null ? null : { said, undone: true };

/**
 * The launcher's steps, in the order ⌘Z tries them. A hide first, while
 * the panel shows: taking it back loses nothing, and it is kept across
 * shows for its ten seconds. Then what Quick Add just added, from
 * anywhere, panel or not. Then the newest run, if it has just ended,
 * while the panel shows.
 */
export function launcherUndoSteps(parts: {
  /** Whether the panel shows now. */
  visible: () => boolean;
  pins: Pick<Pins, 'undoableHide' | 'undoHide'>;
  /** Quick Add's view; none where there is no Quick Add. */
  quickAdd?: Pick<QuickAddView, 'undoable' | 'undoLatest'>;
  runs: Pick<QuickRuns, 'undoable' | 'undoNewest'>;
}): readonly UndoStep[] {
  const { visible, pins, quickAdd, runs } = parts;
  return [
    {
      next: () => {
        const found = visible() ? pins.undoableHide() : null;
        return found && { what: 'hide', until: found.until };
      },
      undo: () => taken(visible() ? pins.undoHide() : null),
    },
    {
      next: () => {
        const found = quickAdd?.undoable() ?? null;
        return found && { what: 'quickAdd', until: found.until };
      },
      undo: async () => taken((await quickAdd?.undoLatest()) ?? null),
    },
    {
      next: () => {
        const found = runs.undoable();
        return found && { what: 'run', ...found };
      },
      undo: async () => {
        const { said, moved, left, theirs } = await runs.undoNewest();
        const files = (count: number) =>
          count === 1 ? '1 file' : `${count} files`;
        if (moved > 0) {
          return {
            said,
            undone: true,
            why: `${files(moved)} moved to the Trash, ${left} left`,
          };
        }
        // One left as another run's too hasn't changed, and isn't said
        // to have.
        const changed = left - theirs;
        const why = [
          changed > 0 ? `${files(changed)} changed since the run` : null,
          theirs > 0 ? `${files(theirs)} also another run’s` : null,
        ].filter(Boolean);
        return {
          said,
          undone: false,
          why: why.length > 0 ? why.join(', ') : 'nothing of it to undo',
        };
      },
    },
  ];
}

const NOTHING: UndoNext = { what: null, until: null };

/** What ⌘Z would undo now: the first step with something. */
export function undoNext(steps: readonly UndoStep[]): UndoNext {
  for (const step of steps) {
    const found = step.next();
    if (found) return found;
  }
  return NOTHING;
}

/** What was asked of ⌘Z, for the log: a run by its id, as its card has. */
const askedOf = (found: UndoFound | null): string =>
  found === null
    ? 'nothing'
    : found.what === 'run'
      ? `run ${found.runId}`
      : found.what === 'hide'
        ? 'a hide'
        : 'a Quick Add';

/** The log's line for one ⌘Z: what was asked, and how it was answered. */
export const undoLine = (found: UndoFound | null, done: UndoDone | null) => {
  const answered = done?.undone ? 'undone' : 'refused';
  const why = done ? done.why : 'nothing to undo';
  return `Undo asked: ${askedOf(found)}. Answered: ${answered}${why ? ` (${why})` : ''}.`;
};

/**
 * ⌘Z: the first step with something takes it back, and what was done is
 * said; "Nothing to undo" where none had anything. `info` is given one
 * line each time, of what was asked and how it was answered; a step that
 * throws is noted as refused, and still throws.
 */
export async function undoFirst(
  steps: readonly UndoStep[],
  info?: (line: string) => void,
): Promise<string> {
  const note = (found: UndoFound | null, done: UndoDone | null) => {
    try {
      info?.(undoLine(found, done));
    } catch {
      // A log that fails tells no one less.
    }
  };
  /** The first thing a step said it would take back, though none did. */
  let asked: UndoFound | null = null;
  for (const step of steps) {
    const found = step.next();
    if (!found) continue;
    asked ??= found;
    let done: UndoDone | null;
    try {
      done = await step.undo();
    } catch (error) {
      note(found, { said: '', undone: false, why: 'it failed' });
      throw error;
    }
    if (done !== null) {
      note(found, done);
      return done.said;
    }
  }
  note(asked, null);
  return undoNote(0, 0);
}

export interface UndoWatchDeps {
  /** What ⌘Z would undo now. */
  next: () => UndoNext;
  /** Tells the face. */
  tell: (next: UndoNext) => void;
  now?: () => number;
  /** Waits; what it gives back stops the wait. */
  later?: (fn: () => void, ms: number) => () => void;
  log?: (message: string, error: unknown) => void;
}

/** A wait that doesn't keep the process alive by itself. */
const wait = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/**
 * Says what ⌘Z would undo each time it changes. Poked whenever something
 * it hangs on may have changed (a Quick Add, a hide, a run ending, the
 * panel showing or hiding), it asks again and tells only a different
 * answer. While something can be undone it waits for that window's end,
 * then asks again: what comes after it, or nothing, is told then.
 */
export class UndoWatch {
  /** What was told last; null before anything was, or since `reset`. */
  private told: UndoNext | null = null;
  /** The end the wait is for, and what stops it. */
  private waiting: { until: number; stop: () => void } | null = null;

  constructor(private readonly deps: UndoWatchDeps) {}

  /** Asks again, and tells the answer if it differs from the last told. */
  poke(): void {
    let next: UndoNext;
    try {
      next = this.deps.next();
    } catch (error) {
      this.deps.log?.('[launcher] What ⌘Z would undo couldn’t be told:', error);
      return;
    }
    this.waitFor(next.until);
    if (this.told && sameUndoNext(this.told, next)) return;
    this.told = next;
    try {
      this.deps.tell(next);
    } catch (error) {
      this.deps.log?.('[launcher] What ⌘Z would undo couldn’t be told:', error);
    }
  }

  /** Forgets what was told, and stops waiting: the next poke tells
   *  whatever it finds, as for a face that has just come. */
  reset(): void {
    this.waiting?.stop();
    this.waiting = null;
    this.told = null;
  }

  /** Waits until just after `until`, when the window has run out; not
   *  again for the same end, as pokes come often while runs go on. */
  private waitFor(until: number | null): void {
    if (this.waiting?.until === until) return;
    this.waiting?.stop();
    this.waiting = null;
    if (until === null) return;
    const now = (this.deps.now ?? Date.now)();
    // The window still holds at `until` itself, so a millisecond after.
    const ms = Math.max(0, until - now) + 1;
    const stop = (this.deps.later ?? wait)(() => {
      this.waiting = null;
      this.poke();
    }, ms);
    this.waiting = { until, stop };
  }
}
