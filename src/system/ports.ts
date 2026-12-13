// SPDX-License-Identifier: GPL-3.0-or-later
// What is listening for connections on this Mac, and whose it is: `lsof`
// for the person's own processes, `netstat` for every other, and `ps` for
// what each process is, with the folders of the person's own by name. Read
// only when asked: nothing runs while the person types, and nothing is
// kept here. Which part of the list each is in, and how far it can be
// reached, is decided in shared/system/ports.ts.
import {
  groupOf,
  isAirPlay,
  joinListening,
  LSOF_LISTEN_ARGS,
  lsofPortArgs,
  NETSTAT_ARGS,
  NETSTAT_FILE,
  type PortGroup,
  type Reach,
  reachOf,
  readLsofListening,
  readLsofPids,
  readNetstatListening,
} from '../../shared/system/ports';
import { LSOF_FILE, type ProcessInfo } from '../../shared/system/processes';
import {
  type Processes,
  READ_LIMIT_MS,
  READ_MAX_BYTES,
  type RunProgram,
  runProgram,
} from './processes';

/** A port being listened on, and what by. */
export interface PortEntry {
  port: number;
  hosts: string[];
  reach: Reach;
  /** The process listening, where it is known. */
  process: ProcessInfo | null;
  /** Seen by `lsof`, so the person's own. One seen only by `netstat` is
   *  never offered to be ended. */
  seenBy: 'lsof' | 'netstat';
  group: PortGroup;
  /** AirPlay Receiver's, which its setting frees, not ending it. */
  airPlay: boolean;
}

export interface PortsDeps {
  processes: Pick<Processes, 'withFolders' | 'list'>;
  /** The person's user number. */
  uid: number;
  run?: RunProgram;
  log?: (message: string, error: unknown) => void;
}

const GROUP_ORDER: readonly PortGroup[] = ['servers', 'apps', 'macos'];

export class Ports {
  readonly #deps: PortsDeps;

  constructor(deps: PortsDeps) {
    this.#deps = deps;
  }

  #run(file: string, args: readonly string[]) {
    return (this.#deps.run ?? runProgram)(file, args, {
      timeoutMs: READ_LIMIT_MS,
      maxBytes: READ_MAX_BYTES,
    });
  }

  #log(message: string, error: unknown): void {
    (this.#deps.log ?? console.error)(`[system] ${message}`, error);
  }

  /** What `lsof` sees listening; none where nothing does, which it says by
   *  printing nothing and ending with 1. */
  async #lsof(args: readonly string[]): Promise<string> {
    const out = await this.#run(LSOF_FILE, args);
    if (out.code === 0 || (out.code === 1 && out.stdout.trim() === '')) {
      return out.stdout;
    }
    throw new Error(`lsof ended with ${out.code}`);
  }

  /**
   * Every port listened on now: the person's servers first, then apps',
   * then macOS's, each by port. It rejects only where neither `lsof` nor
   * `netstat` could be read.
   */
  async list(): Promise<PortEntry[]> {
    return (await this.read()).entries;
  }

  /**
   * The same, with the processes read to name them, for what needs to
   * know their families too: none where nothing listens.
   */
  async read(): Promise<{ entries: PortEntry[]; processes: ProcessInfo[] }> {
    const [lsof, netstat] = await Promise.all([
      this.#lsof(LSOF_LISTEN_ARGS).then(readLsofListening, (error) => {
        this.#log('What listens couldn’t be read:', error);
        return null;
      }),
      this.#run(NETSTAT_FILE, NETSTAT_ARGS).then(
        (out) => (out.code === 0 ? readNetstatListening(out.stdout) : []),
        (error) => {
          this.#log('The other ports couldn’t be read:', error);
          return [];
        },
      ),
    ]);
    if (lsof === null && netstat.length === 0) {
      throw new Error('The ports couldn’t be read');
    }
    const listening = joinListening(lsof ?? [], netstat);
    if (listening.length === 0) return { entries: [], processes: [] };
    // Only the folders of the person's own, which lsof saw.
    const mine = new Set(
      listening.filter((one) => one.seenBy === 'lsof').map((one) => one.pid),
    );
    const processes = await this.#deps.processes
      .withFolders((one) => mine.has(one.pid))
      .catch((error) => {
        this.#log('The processes couldn’t be read:', error);
        return [] as ProcessInfo[];
      });
    const byPid = new Map(processes.map((one) => [one.pid, one]));
    const entries = listening.map((one): PortEntry => {
      const process = one.pid === null ? null : (byPid.get(one.pid) ?? null);
      return {
        port: one.port,
        hosts: one.hosts,
        reach: reachOf(one.hosts),
        process,
        seenBy: one.seenBy,
        group: groupOf(process, this.#deps.uid),
        airPlay: isAirPlay(one.port, process),
      };
    });
    entries.sort(
      (a, b) =>
        GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) ||
        a.port - b.port ||
        (a.process?.pid ?? 0) - (b.process?.pid ?? 0),
    );
    return { entries, processes };
  }

  /** The person's processes listening on one port now; none where it is
   *  free, or can't be read. */
  async listeners(port: number): Promise<number[]> {
    try {
      return readLsofPids(await this.#lsof(lsofPortArgs(port)));
    } catch (error) {
      this.#log('A port couldn’t be read:', error);
      return [];
    }
  }
}
