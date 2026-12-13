// SPDX-License-Identifier: GPL-3.0-or-later
// What is listening for connections on this Mac, as `lsof` and `netstat`
// print it. `lsof` sees only the person's own processes, and says which
// process each port is; `netstat` sees every port, the printer's and
// macOS's too, and on recent macOS which process too, so it fills in the
// rest. One process listening on a port at several addresses, IPv4 and
// IPv6, is one entry. Pure: what they printed is passed in, so it is read
// in tests from fixed texts.

import type { ProcessInfo } from './processes';

/** How `lsof` is asked for what listens: numbers only, no names looked
 *  up, each process and the address it listens at. */
export const LSOF_LISTEN_ARGS: readonly string[] = [
  '-nP',
  '-iTCP',
  '-sTCP:LISTEN',
  '-F',
  'pn',
];

/** How `lsof` is asked what listens on one port. */
export function lsofPortArgs(port: number): string[] {
  if (!isPort(port)) throw new Error('That isn’t a port');
  return ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'p'];
}

/** Where `netstat` is, and how it is asked: every TCP socket, by number,
 *  with the process each belongs to. */
export const NETSTAT_FILE = '/usr/sbin/netstat';
export const NETSTAT_ARGS: readonly string[] = ['-anv', '-p', 'tcp'];

/** A port being listened on, by one process or by one not known. */
export interface Listening {
  port: number;
  /** Null where `netstat` didn't say whose it is. */
  pid: number | null;
  /** The addresses it listens at, each once: "127.0.0.1", "::1", "*". */
  hosts: string[];
  /** Seen by `lsof`, so the person's own; else only by `netstat`. */
  seenBy: 'lsof' | 'netstat';
}

/** Who can reach a port: this Mac only, or other devices too. */
export type Reach = 'local' | 'network';

export const isPort = (n: number) => Number.isInteger(n) && n > 0 && n < 65536;

const isPid = (n: number) => Number.isInteger(n) && n > 0 && n < 2 ** 31;

/** An address and port as `lsof` writes them: "*:3000", "127.0.0.1:5432",
 *  "[::1]:3000". */
export function lsofAddress(
  text: string,
): { host: string; port: number } | null {
  const at = text.lastIndexOf(':');
  if (at <= 0) return null;
  const port = Number(text.slice(at + 1));
  let host = text.slice(0, at);
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!isPort(port) || host.length === 0) return null;
  return { host, port };
}

/** An address and port as `netstat -n` writes them: "*.631",
 *  "127.0.0.1.5432", "::1.3000", "fe80::1%lo0.631". */
export function netstatAddress(
  text: string,
): { host: string; port: number } | null {
  const at = text.lastIndexOf('.');
  if (at <= 0) return null;
  const port = Number(text.slice(at + 1));
  const host = text.slice(0, at);
  if (!isPort(port) || host.length === 0) return null;
  return { host, port };
}

/** Adds a host to one listening, in the order they were seen. */
function joined(
  found: Map<string, Listening>,
  pid: number | null,
  port: number,
  host: string,
  seenBy: Listening['seenBy'],
): void {
  const key = `${pid ?? ''}:${port}`;
  const one = found.get(key) ?? { port, pid, hosts: [], seenBy };
  if (!one.hosts.includes(host)) one.hosts.push(host);
  found.set(key, one);
}

/**
 * What `lsof -nP -iTCP -sTCP:LISTEN -F pn` printed: a "p" line for each
 * process, then an "f" line and an "n" line for each socket. A process on
 * one port at several addresses is one entry. `lsof` prints nothing, and
 * ends with an error, when nothing listens: that is read as none.
 */
export function readLsofListening(text: string): Listening[] {
  const found = new Map<string, Listening>();
  let pid: number | null = null;
  for (const line of text.split('\n')) {
    const field = line[0];
    const value = line.slice(1).trim();
    if (field === 'p') {
      const n = Number(value);
      pid = isPid(n) ? n : null;
    } else if (field === 'n' && pid !== null) {
      // Only what listens: a connection reads "a->b".
      if (value.includes('->')) continue;
      const address = lsofAddress(value);
      if (address) joined(found, pid, address.port, address.host, 'lsof');
    }
  }
  return [...found.values()];
}

/** The processes listening on one port, from `lsof -iTCP:N -F p`. */
export function readLsofPids(text: string): number[] {
  const pids: number[] = [];
  for (const line of text.split('\n')) {
    if (line[0] !== 'p') continue;
    const n = Number(line.slice(1).trim());
    if (isPid(n) && !pids.includes(n)) pids.push(n);
  }
  return pids;
}

/**
 * What `netstat -anv -p tcp` printed: a header, then a line for each
 * socket. Only the ones listening are read. Where the header names a
 * "pid" column, after "(state)", each one's process is read from it; where
 * it has "process:pid", from that. Without either, whose it is isn't
 * known.
 */
export function readNetstatListening(text: string): Listening[] {
  const lines = text.split('\n');
  const headerAt = lines.findIndex((line) => /^Proto\s/.test(line.trim()));
  if (headerAt < 0) return [];
  const header = lines[headerAt].trim().split(/\s+/);
  const stateAt = header.indexOf('(state)');
  // A line's words: proto, recv-q, send-q, local, foreign, state, and then
  // the same as the header's after "(state)".
  const column = (name: string) => {
    const at = header.indexOf(name);
    return stateAt >= 0 && at > stateAt ? 5 + (at - stateAt) : -1;
  };
  const pidAt = column('pid');
  const processAt = column('process:pid');
  const found = new Map<string, Listening>();
  for (const line of lines.slice(headerAt + 1)) {
    const words = line.trim().split(/\s+/);
    if (!/^tcp(4|6|46)?$/.test(words[0] ?? '') || words[5] !== 'LISTEN') {
      continue;
    }
    const address = netstatAddress(words[3] ?? '');
    if (!address) continue;
    let pid: number | null = null;
    if (pidAt >= 0) {
      const n = Number(words[pidAt]);
      if (isPid(n)) pid = n;
    } else if (processAt >= 0) {
      const n = Number((words[processAt] ?? '').split(':').at(-1));
      if (isPid(n)) pid = n;
    }
    joined(found, pid, address.port, address.host, 'netstat');
  }
  return [...found.values()];
}

/**
 * What `lsof` saw, then what only `netstat` saw: a port and process it
 * names that `lsof` had, or a port `lsof` had with no process said, adds
 * nothing.
 */
export function joinListening(
  lsof: readonly Listening[],
  netstat: readonly Listening[],
): Listening[] {
  const all = lsof.map((one) => ({ ...one, hosts: [...one.hosts] }));
  const seen = new Set(all.map((one) => `${one.pid}:${one.port}`));
  const ports = new Set(all.map((one) => one.port));
  for (const one of netstat) {
    if (
      one.pid === null
        ? ports.has(one.port)
        : seen.has(`${one.pid}:${one.port}`)
    ) {
      continue;
    }
    all.push({ ...one, hosts: [...one.hosts] });
  }
  return all;
}

/** Whether an address is this Mac's own, which nothing else can reach. */
export function isLoopback(host: string): boolean {
  const bare = host.toLowerCase().replace(/%.*$/, '');
  if (bare === '::1' || bare === 'localhost') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare)) return true;
  if (bare === '::ffff:127.0.0.1') return true;
  // The loopback interface's own link address.
  return /%lo\d+$/i.test(host) && bare.startsWith('fe80:');
}

/** Who can reach a port listened on at these addresses. */
export const reachOf = (hosts: readonly string[]): Reach =>
  hosts.length > 0 && hosts.every(isLoopback) ? 'local' : 'network';

/** What a reach is called in a row. */
export const REACH_TEXT: Record<Reach, string> = {
  local: 'This Mac only',
  network: 'Open to your network',
};

/** Which part of the list a port is in: the person's own servers, apps,
 *  or macOS and other users. */
export type PortGroup = 'servers' | 'apps' | 'macos';

export const PORT_GROUP_TITLES: Record<PortGroup, string> = {
  servers: 'Your Servers',
  apps: 'Apps',
  macos: 'macOS',
};

/**
 * The part of the list a port is in, by the process listening: the
 * person's own that isn't part of an app is one of their servers; one in
 * an app is an app's; macOS's own, another user's and one not known are
 * macOS's.
 */
export function groupOf(process: ProcessInfo | null, uid: number): PortGroup {
  if (!process || process.system || process.uid !== uid) return 'macos';
  return process.app ? 'apps' : 'servers';
}

/** The ports AirPlay Receiver takes, under Control Center. Ending it
 *  doesn't free them, as macOS starts it again: its setting does. */
export const AIRPLAY_PORTS: readonly number[] = [5000, 7000];

/** Whether a port is AirPlay Receiver's. */
export const isAirPlay = (port: number, process: ProcessInfo | null) =>
  AIRPLAY_PORTS.includes(port) &&
  process !== null &&
  (process.name === 'ControlCenter' || process.app === 'ControlCenter');

/** The address a server on a port is opened at in the browser. */
export const localAddress = (port: number) => `http://localhost:${port}`;
