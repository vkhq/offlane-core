// SPDX-License-Identifier: GPL-3.0-or-later
// Slow Down and Pause, in Top's ⌘K: an app, or a process, given only the
// processor time nothing else wants (macOS's background policy, through
// `taskpolicy`), or frozen until it is resumed (a stop signal, then a
// continue). Which processes a row's holds reach, what is kept of each so
// that a later process given the same number is never touched, and the
// arguments `taskpolicy` is given are decided here. Only what may be ended
// may be held: never macOS's own, another user's or Offlane's. Pure. No
// Electron, Node or React imports.
import { type EndContext, protectionOf, sameProcess } from './endProcess';
import type { ProcessInfo } from './processes';

/** The program behind Slow Down. */
export const TASKPOLICY_FILE = '/usr/sbin/taskpolicy';

/** How long `taskpolicy` may take, and the most it may print. */
export const TASKPOLICY_LIMIT_MS = 5000;
export const TASKPOLICY_MAX_BYTES = 64 * 1024;

/** The most processes held at once. */
export const MOST_HELD = 500;

/** A process held, as it is kept on disk until it is let go. */
export interface HeldProcess {
  pid: number;
  /** When it started, so a later process with its number is never
   *  touched. */
  started: string;
  name: string;
  /** The app it belongs to, whose processes are woken together. */
  app?: string;
  paused?: true;
  slowed?: true;
}

/** How a process is held now. */
export interface HoldState {
  paused: boolean;
  slowed: boolean;
}

/** What can be done to a process's hold. */
export type HoldMove = 'pause' | 'resume' | 'slow' | 'full-speed';

/** The arguments `taskpolicy` is given to slow a process down (-b) or let
 *  it run at full speed again (-B). */
export function slowArgs(pid: number, on: boolean): string[] | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  return [on ? '-b' : '-B', '-p', String(pid)];
}

/** The entry kept for a process, if it is the same one. */
export function heldOf(
  held: readonly HeldProcess[],
  process: Pick<ProcessInfo, 'pid' | 'started' | 'name'>,
): HeldProcess | null {
  return held.find((one) => sameProcess(one, process)) ?? null;
}

/** How a process is held, as kept. */
export function holdStateOf(
  held: readonly HeldProcess[],
  process: Pick<ProcessInfo, 'pid' | 'started' | 'name'>,
): HoldState {
  const found = heldOf(held, process);
  return { paused: found?.paused === true, slowed: found?.slowed === true };
}

/** What is kept once a move has been made to some processes: an entry
 *  with neither hold is let go. */
export function afterMove(
  held: readonly HeldProcess[],
  processes: readonly (Pick<ProcessInfo, 'pid' | 'started' | 'name'> &
    Partial<Pick<ProcessInfo, 'app'>>)[],
  move: HoldMove,
): HeldProcess[] {
  const next = held.filter(
    (one) => !processes.some((process) => sameProcess(one, process)),
  );
  for (const process of processes) {
    const was = heldOf(held, process);
    const paused =
      move === 'pause'
        ? true
        : move === 'resume'
          ? false
          : was?.paused === true;
    const slowed =
      move === 'slow'
        ? true
        : move === 'full-speed'
          ? false
          : was?.slowed === true;
    if (!paused && !slowed) continue;
    next.push({
      pid: process.pid,
      started: process.started,
      name: process.name,
      ...(process.app && { app: process.app }),
      ...(paused && { paused: true as const }),
      ...(slowed && { slowed: true as const }),
    });
  }
  return next.slice(-MOST_HELD);
}

/**
 * The processes a row of Top stands for that may be held: an app's own
 * program and its helpers (`app:<name>`), or one process (`pid:<number>`);
 * only those that may be ended.
 */
export function holdTargets(
  key: string,
  all: readonly ProcessInfo[],
  context: EndContext,
): ProcessInfo[] {
  const app = /^app:(.+)$/.exec(key)?.[1];
  const pid = /^pid:(\d+)$/.exec(key)?.[1];
  const named = all.filter((one) =>
    app !== undefined
      ? one.app === app
      : pid !== undefined && one.pid === Number(pid),
  );
  return named.filter((one) => protectionOf(one, all, context) === null);
}

/**
 * What is paused along with a process: itself, and the rest of its app, as
 * an app can't quit while its helpers are frozen. None where it isn't
 * paused.
 */
export function pausedWith(
  held: readonly HeldProcess[],
  pid: number,
): HeldProcess[] {
  const one = held.find((each) => each.pid === pid && each.paused);
  if (!one) return [];
  return held.filter(
    (each) =>
      each.paused &&
      (each === one || (one.app !== undefined && each.app === one.app)),
  );
}

/** What a group's held processes come to, for its row: paused if any is,
 *  slowed if any is. */
export function groupHold(
  held: readonly HeldProcess[],
  processes: readonly Pick<ProcessInfo, 'pid' | 'started' | 'name'>[],
): HoldState {
  const states = processes.map((one) => holdStateOf(held, one));
  return {
    paused: states.some(({ paused }) => paused),
    slowed: states.some(({ slowed }) => slowed),
  };
}

/** What a held row says in place of its count. */
export const holdText = (state: HoldState): string | null =>
  state.paused ? 'Paused' : state.slowed ? 'Slowed down' : null;

/** What was kept, read back from disk; anything unsound is left out. */
export function readHeld(read: unknown): HeldProcess[] {
  if (!Array.isArray(read)) return [];
  const kept: HeldProcess[] = [];
  for (const one of read as unknown[]) {
    if (!one || typeof one !== 'object') continue;
    const { pid, started, name, app, paused, slowed } = one as Record<
      string,
      unknown
    >;
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1) {
      continue;
    }
    if (typeof started !== 'string' || started.length > 64) continue;
    if (typeof name !== 'string' || name.length > 1024) continue;
    if (paused !== true && slowed !== true) continue;
    if (kept.some((done) => sameProcess(done, { pid, started, name }))) {
      continue;
    }
    kept.push({
      pid,
      started,
      name,
      ...(typeof app === 'string' &&
        app !== '' &&
        app.length <= 1024 && { app }),
      ...(paused === true && { paused: true as const }),
      ...(slowed === true && { slowed: true as const }),
    });
    if (kept.length >= MOST_HELD) break;
  }
  return kept;
}
