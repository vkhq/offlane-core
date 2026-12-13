// SPDX-License-Identifier: GPL-3.0-or-later
// What is keeping the Mac awake, read from what `pmset -g assertions`
// prints: each process that holds the Mac or its screen awake, what it
// holds and for how long. Only a process's number and name are kept: the
// name an app gives its hold can say anything, a file's name included, so
// it is never read. Holds that are the person themselves (using the Mac
// now) or macOS's own bookkeeping aren't listed. Pure, so tests read fixed
// text.

export const PMSET_FILE = '/usr/bin/pmset';
export const PMSET_ASSERTION_ARGS = ['-g', 'assertions'] as const;

/** What a hold keeps on: the whole Mac, the screen (and with it the Mac),
 *  or the Mac for a task macOS lets finish. */
export type HoldKind = 'mac' | 'screen' | 'task';

/** Each kind of hold a process can take, by the name pmset prints; any
 *  other isn't one that keeps the Mac from sleeping when left alone. */
const KINDS: Readonly<Record<string, HoldKind>> = {
  PreventUserIdleSystemSleep: 'mac',
  PreventSystemSleep: 'mac',
  NoIdleSleepAssertion: 'mac',
  PreventUserIdleDisplaySleep: 'screen',
  NoDisplaySleepAssertion: 'screen',
  BackgroundTask: 'task',
};

/** A process that holds the Mac awake. */
export interface SleepHolder {
  pid: number;
  /** The name pmset gives it, which it may cut short. */
  name: string;
  /** What it holds, the screen first. */
  kinds: HoldKind[];
  /** How long it has held the longest of them. */
  heldMs: number;
}

/** One hold: `pid 1234(name): [0x00a1] 01:02:03 Kind named: "…"`. The
 *  number in brackets is missing on older versions of macOS. */
const HOLD =
  /^\s*pid (\d+)\((.+?)\): (?:\[0x[0-9a-fA-F]+\] )?(\d+):(\d{2}):(\d{2}) (\w+)(?: |$)/;

const ORDER: readonly HoldKind[] = ['screen', 'mac', 'task'];

/** Reads the processes that hold the Mac awake, the longest-held first. */
export function readSleepHolders(text: string): SleepHolder[] {
  const byPid = new Map<number, SleepHolder>();
  let owners = false;
  for (const line of text.split('\n')) {
    // Only the part listed by process: the totals before it and the
    // kernel's own holds after it say nothing of who.
    if (/^\S/.test(line)) {
      owners = line.startsWith('Listed by owning process');
      continue;
    }
    if (!owners) continue;
    const found = HOLD.exec(line);
    if (!found) continue;
    const kind = Object.hasOwn(KINDS, found[6]) ? KINDS[found[6]] : null;
    const pid = Number(found[1]);
    if (kind === null || !Number.isSafeInteger(pid) || pid <= 0) continue;
    const heldMs =
      (Number(found[3]) * 3600 + Number(found[4]) * 60 + Number(found[5])) *
      1000;
    const was = byPid.get(pid);
    if (was) {
      if (!was.kinds.includes(kind)) was.kinds.push(kind);
      was.heldMs = Math.max(was.heldMs, heldMs);
    } else {
      byPid.set(pid, { pid, name: found[2], kinds: [kind], heldMs });
    }
  }
  return [...byPid.values()]
    .map((holder) => ({
      ...holder,
      kinds: ORDER.filter((kind) => holder.kinds.includes(kind)),
    }))
    .sort((a, b) => b.heldMs - a.heldMs || a.pid - b.pid);
}

/** What a holder holds, in words. */
export function holdText(kinds: readonly HoldKind[]): string {
  if (kinds.includes('screen')) return 'Keeps the screen on';
  if (kinds.includes('mac')) return 'Keeps the Mac awake';
  return 'Finishing a task';
}
