// SPDX-License-Identifier: GPL-3.0-or-later
// Top's readings: what each process uses of the processor, memory and
// energy, and the apps they make up, an app and its helpers as one. The
// person's own processes come from the Activity Board's reading, which
// macOS gives only for them; `ps` adds the rest, macOS's own among them,
// with the processor and memory it says. Only a process's program name
// and its app are kept: no command line is read. Pure: the readings are
// passed in, so it is tested on fixed ones.
import { appIn, isAppProgram, isSystemProgram, programName } from './processes';
import type { ProcessUsage } from './readings';

/** How `ps` is asked for every process's use: its number, its owner, its
 *  share of a core (as a percentage), its resident memory (in KB) and its
 *  program, last, as a path can hold spaces. */
export const PS_FILE = '/bin/ps';
export const PS_USAGE_ARGS: readonly string[] = [
  '-axww',
  '-o',
  'pid=,uid=,pcpu=,rss=,comm=',
];

/** One line of `ps`'s use. */
export interface PsUsage {
  pid: number;
  uid: number;
  /** A share of one core: 1.5 is a core and a half. */
  cpu: number;
  /** Bytes. */
  memory: number;
  program: string;
}

const isPid = (n: number) => Number.isInteger(n) && n > 0 && n < 2 ** 31;

/** What `ps -axww -o pid=,uid=,pcpu=,rss=,comm=` printed, a row for each
 *  line it could read. */
export function readPsUsage(text: string): PsUsage[] {
  const rows: PsUsage[] = [];
  for (const line of text.split('\n')) {
    const found = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S.*?)\s*$/.exec(
      line,
    );
    if (!found) continue;
    const [pid, uid, cpu, rss] = found.slice(1, 5).map(Number);
    if (!isPid(pid) || !Number.isFinite(cpu) || !Number.isFinite(rss)) {
      continue;
    }
    rows.push({
      pid,
      uid,
      cpu: Math.max(0, cpu / 100),
      memory: Math.max(0, rss * 1024),
      program: found[5],
    });
  }
  return rows;
}

/** One process, with what it used. */
export interface TopProcess {
  pid: number;
  name: string;
  /** The app it is part of, by name; null for none. */
  app: string | null;
  /** That app's bundle, to bring it to the front. */
  appPath: string | null;
  /** It is that app's own program, not a helper. */
  isApp: boolean;
  /** A share of one core. */
  cpu: number;
  /** Bytes. */
  memory: number;
  /** Watts; null where macOS keeps none for it. */
  energy: number | null;
  /** The person's own. */
  mine: boolean;
  /** Run from one of macOS's own folders. */
  system: boolean;
  /** One of Offlane's own. */
  own: boolean;
}

/** The bundle a program is in: the outermost app. */
function appPathIn(program: string): string | null {
  const parts = program.split('/');
  const at = parts.findIndex(
    (part) => part.endsWith('.app') && part.length > 4,
  );
  if (at < 1 || parts[0] !== '') return null;
  return parts.slice(0, at + 1).join('/');
}

/** A process's program by its full path: `ps`'s, or macOS's where `ps`
 *  gives only a name. */
const programOf = (said: string | undefined, path: string) =>
  said?.startsWith('/') ? said : path;

/** What Top is read from. */
export interface TopReading {
  /** The person's processes as the board read them before, and now; null
   *  where the native part couldn't. */
  before: readonly ProcessUsage[] | null;
  after: readonly ProcessUsage[] | null;
  /** How far apart the two were, in ms. */
  span: number;
  /** What `ps` said of every process; empty where it couldn't be read. */
  ps: readonly PsUsage[];
  uid: number;
  /** Offlane's own bundles. */
  ownApps: readonly string[];
}

/**
 * Every process, with what it used: the person's own from the board's
 * reading, the processor and energy over its span (one new since the
 * reading before, or whose number another program had, counts from
 * nothing), and the rest from `ps`.
 */
export function topProcesses(reading: TopReading): TopProcess[] {
  const own = reading.ownApps
    .filter((app) => app.startsWith('/') && app.length > 1)
    .map((app) => `${app.replace(/\/+$/, '')}/`);
  const made = (
    pid: number,
    program: string,
    fallback: string,
    use: Pick<TopProcess, 'cpu' | 'memory' | 'energy' | 'mine'>,
  ): TopProcess => {
    const path = program || fallback;
    const app = program ? appIn(program) : null;
    return {
      pid,
      name: fallback || programName(path),
      app,
      appPath: app ? appPathIn(program) : null,
      isApp: program ? isAppProgram(program) : false,
      system: isSystemProgram(program),
      own: own.some((bundle) => program.startsWith(bundle)),
      ...use,
    };
  };
  const found: TopProcess[] = [];
  const read = new Set<number>();
  const said = new Map(reading.ps.map((one) => [one.pid, one.program]));
  const nameOf = ({ pid, name }: ProcessUsage) => {
    const program = said.get(pid);
    return program ? programName(program) : name;
  };
  if (reading.after) {
    const was = new Map((reading.before ?? []).map((one) => [one.pid, one]));
    const spanNs = reading.span * 1e6;
    for (const one of reading.after) {
      const old = was.get(one.pid);
      const same = old !== undefined && old.path === one.path;
      const cpuNs = Math.max(0, one.cpuNs - (same ? old.cpuNs : 0));
      const energyNj =
        one.energyNj === null
          ? null
          : Math.max(0, one.energyNj - (same ? (old.energyNj ?? 0) : 0));
      read.add(one.pid);
      found.push(
        // As `ps` says it, where it does: an app may run from a hidden copy
        // of itself, which is in no app's folder, and a program's file may
        // be named after its version.
        made(one.pid, programOf(said.get(one.pid), one.path), nameOf(one), {
          cpu: spanNs > 0 ? cpuNs / spanNs : 0,
          memory: Math.max(0, one.memory),
          energy: energyNj === null || !(spanNs > 0) ? null : energyNj / spanNs,
          mine: true,
        }),
      );
    }
  }
  for (const one of reading.ps) {
    if (read.has(one.pid)) continue;
    found.push(
      made(
        one.pid,
        one.program.startsWith('/') ? one.program : '',
        programName(one.program),
        {
          cpu: one.cpu,
          memory: one.memory,
          energy: null,
          mine: one.uid === reading.uid,
        },
      ),
    );
  }
  return found;
}

/** An app and its helpers, or a process in none, as one row. */
export interface TopGroup {
  /** "app:<name>", or "pid:<number>" for a process in no app. */
  key: string;
  name: string;
  appPath: string | null;
  cpu: number;
  memory: number;
  /** Watts; null where none of its processes has any. */
  energy: number | null;
  /** How many processes it is. */
  count: number;
  /** Every one of them is macOS's own. */
  system: boolean;
  /** Every one of them is the person's own, and none Offlane's. */
  mine: boolean;
  /** The process ending it ends: an app's own program, or the process;
   *  null for an app whose own program isn't among them. */
  mainPid: number | null;
}

/** The processes, an app and its helpers as one, each process in no app
 *  apart. With `apart`, every process is its own row. */
export function groupTop(
  processes: readonly TopProcess[],
  apart = false,
): TopGroup[] {
  const groups = new Map<string, TopGroup>();
  for (const one of processes) {
    const inApp = !apart && one.app !== null;
    const key = inApp ? `app:${one.app}` : `pid:${one.pid}`;
    const group = groups.get(key) ?? {
      key,
      name: inApp ? (one.app as string) : one.name,
      appPath: inApp ? one.appPath : one.isApp ? one.appPath : null,
      cpu: 0,
      memory: 0,
      energy: null,
      count: 0,
      system: true,
      mine: true,
      mainPid: inApp ? null : one.pid,
    };
    group.cpu += one.cpu;
    group.memory += one.memory;
    if (one.energy !== null) group.energy = (group.energy ?? 0) + one.energy;
    group.count += 1;
    group.system &&= one.system;
    group.mine &&= one.mine && !one.own;
    if (inApp && one.isApp) group.mainPid = one.pid;
    groups.set(key, group);
  }
  return [...groups.values()];
}
