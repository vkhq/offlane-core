// SPDX-License-Identifier: GPL-3.0-or-later
// The rules for ending a process from the launcher, wherever it is listed:
// which may be ended at all, how it is asked, how the same process is told
// from a later one given its number, and which process up its family ends
// it for good when something keeps starting it again. Pure: the processes
// are passed in, so each rule is tested without a real one.

import { type ProcessInfo, shownName } from './processes';

/** How long a process asked to end has before Force End is offered. */
export const END_WAIT_MS = 3000;
/** How often it is looked for meanwhile. */
export const END_POLL_MS = 250;
/** How long after it ended its port is looked at again, to see whether
 *  something started it again. */
export const CAME_BACK_MS = 2000;

/** Where a request to end a process came from. Only the panel, where the
 *  person pressed the keys, may end one: never a link, a hotkey, a script
 *  or an AI app. */
export type EndFrom = 'panel' | 'link' | 'hotkey' | 'script' | 'ai';

export const mayEndFrom = (from: unknown): boolean => from === 'panel';

/** Why a process may not be ended. */
export type Protection = 'macos' | 'other-user' | 'offlane';

/** What each is said as. */
export const PROTECTION_TEXT: Record<Protection, string> = {
  macos: 'macOS’s own processes can’t be ended here',
  'other-user': 'Another user’s process can’t be ended here',
  offlane: 'Offlane can’t end itself',
};

/** What the person is told when a request can't be taken. */
export const NOT_BY_HAND = 'Processes can only be ended from the launcher';
export const ENDED_ALREADY = 'That process has ended already';
export const COULDNT_END = 'That process couldn’t be ended';

/** What Offlane is, for the rules: its own processes by number, and the
 *  person's user number. */
export interface EndContext {
  uid: number;
  /** Offlane's own processes: the app's and the core's. What they start
   *  is theirs too. */
  ownPids: ReadonlySet<number>;
}

/** Whether `pid` is one of Offlane's, or was started by one of them. */
function startedByOwn(
  pid: number,
  byPid: ReadonlyMap<number, ProcessInfo>,
  own: ReadonlySet<number>,
): boolean {
  const seen = new Set<number>();
  let at: number | undefined = pid;
  while (at !== undefined && at > 1 && !seen.has(at)) {
    if (own.has(at)) return true;
    seen.add(at);
    at = byPid.get(at)?.ppid;
  }
  return false;
}

/**
 * Why a process may not be ended, or null if it may: macOS's own
 * (anything run from its folders, and the first process), another user's,
 * and Offlane, its core and what they started.
 */
export function protectionOf(
  process: ProcessInfo,
  all: readonly ProcessInfo[],
  context: EndContext,
): Protection | null {
  const byPid = new Map(all.map((one) => [one.pid, one]));
  if (process.own || startedByOwn(process.pid, byPid, context.ownPids)) {
    return 'offlane';
  }
  if (process.pid <= 1 || process.system) return 'macos';
  if (process.uid !== context.uid) return 'other-user';
  return null;
}

/** Whether a process read now is the one read before, and not a later one
 *  macOS gave the same number. */
export const sameProcess = (
  before: Pick<ProcessInfo, 'pid' | 'started' | 'name'>,
  now: Pick<ProcessInfo, 'pid' | 'started' | 'name'>,
) =>
  before.pid === now.pid &&
  before.started === now.started &&
  before.name === now.name;

/** Docker's own processes, which every container's ports belong to. */
export const isDocker = (process: Pick<ProcessInfo, 'name' | 'app'>) =>
  process.app === 'Docker' ||
  /^(com\.docker\.[\w.-]+|vpnkit[\w-]*|docker-proxy)$/.test(process.name);

/** Said of Docker, before it is ended. */
export const DOCKER_NOTE = 'This stops every container.';

/** What a process is called in what is asked: "node on port 3000". */
export function endLabel(process: ProcessInfo, port?: number): string {
  const name = shownName(process);
  return port === undefined ? name : `${name} on port ${port}`;
}

/** What the second press is asked with, naming what it ends. */
export function endQuestion(
  process: ProcessInfo,
  port?: number,
  force = false,
): string {
  const label = endLabel(process, port);
  const asked = force
    ? `Press again to force ${label} to end`
    : `Press again to end ${label}`;
  return isDocker(process) ? `${asked}. ${DOCKER_NOTE}` : asked;
}

/** Programs that hold a terminal's work, not one piece of it: ending one
 *  would close the terminal's tab, so ending stops below them. */
const HOLDERS =
  /^(zsh|bash|sh|fish|dash|tcsh|csh|ksh|nu|login|tmux|screen|sshd|ssh|su|sudo|launchd)$/;

/** Whether a process holds others' work, and isn't ended for them. */
const isHolder = (process: ProcessInfo) =>
  // An app's helpers too: an editor's runs every extension, so ending it for
  // a server one of them started would take the rest with it.
  process.app !== null || HOLDERS.test(process.name);

/**
 * The process that, ended, ends `pid` for good: the highest of its
 * parents that may be ended and isn't a shell, a terminal or part of an app. A
 * watcher such as nodemon, or npm, starts what it runs again; ending it
 * ends both. Null if `pid` isn't among `all`.
 */
export function endsForGood(
  pid: number,
  all: readonly ProcessInfo[],
  context: EndContext,
): ProcessInfo | null {
  const byPid = new Map(all.map((one) => [one.pid, one]));
  let found = byPid.get(pid);
  if (!found) return null;
  const seen = new Set<number>([pid]);
  for (;;) {
    const parent = byPid.get(found.ppid);
    if (!parent || seen.has(parent.pid) || isHolder(parent)) return found;
    if (protectionOf(parent, all, context) !== null) return found;
    seen.add(parent.pid);
    found = parent;
  }
}

/** One step of a family: what it is called, and whether ending it ends
 *  the process for good. */
export interface FamilyStep {
  name: string;
  end?: true;
}

/** The most steps a family shows. */
export const FAMILY_STEPS = 6;

/**
 * A process and those that started it, the oldest first, as "Terminal →
 * zsh → npm → next": from the app it was started in, or the first below
 * macOS's own, to it. The step whose ending ends it for good is marked.
 */
export function familyOf(
  pid: number,
  all: readonly ProcessInfo[],
  context: EndContext,
): FamilyStep[] {
  const byPid = new Map(all.map((one) => [one.pid, one]));
  const chain: ProcessInfo[] = [];
  const seen = new Set<number>();
  let at = byPid.get(pid);
  while (at && !seen.has(at.pid) && at.pid > 1 && chain.length < FAMILY_STEPS) {
    chain.unshift(at);
    seen.add(at.pid);
    if (at.isApp || at.system) break;
    at = byPid.get(at.ppid);
  }
  const found = endsForGood(pid, all, context);
  // Nothing is marked where nothing here may be ended.
  const forGood =
    found && protectionOf(found, all, context) === null ? found : null;
  return chain.map((one) => ({
    name: shownName(one),
    ...(forGood !== null && one.pid === forGood.pid ? { end: true } : {}),
  }));
}
