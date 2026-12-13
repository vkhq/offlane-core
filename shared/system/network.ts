// SPDX-License-Identifier: GPL-3.0-or-later
// The network gauge's menu: the Mac's own addresses, the apps moving the
// most, and Test Connection, read from what macOS's own `nettop` and
// `networkQuality` print. Pure: what they printed is passed in, so the
// parsing is tested on fixtures.

/** How the public address is asked for: one request, only as the network
 *  menu opens, to an echo that keeps no log of who asked. */
export const PUBLIC_ADDRESS_URL = 'https://api.ipify.org';
/** How long the menu waits for it before saying it isn't known. */
export const PUBLIC_ADDRESS_WAIT_MS = 3000;
/** An answer as long as this or longer is no address. */
const MAX_ADDRESS = 45;

/** What `networkQuality -c` found, in bits a second. */
export interface ConnectionTest {
  down: number;
  up: number;
}

/** The longest a connection test may run before it is stopped. */
export const TEST_LIMIT_MS = 90_000;

/**
 * What `networkQuality -c` printed, as JSON: its download and upload
 * speeds. Null if it isn't that, or says nothing of either speed.
 */
export function readConnectionTest(text: string): ConnectionTest | null {
  let read: unknown;
  try {
    read = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof read !== 'object' || read === null) return null;
  const { dl_throughput: down, ul_throughput: up } = read as Record<
    string,
    unknown
  >;
  const speed = (n: unknown) =>
    typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
  const downSpeed = speed(down);
  const upSpeed = speed(up);
  if (downSpeed === null && upSpeed === null) return null;
  return { down: downSpeed ?? 0, up: upSpeed ?? 0 };
}

/** A speed in bits a second, as connections are sold: "245 Mbps". */
export function bitRate(bitsPerSecond: number): string {
  const mbps = Math.max(0, bitsPerSecond) / 1e6;
  if (mbps >= 1000) return `${(mbps / 1000).toFixed(1)} Gbps`;
  if (mbps < 10) return `${mbps.toFixed(1)} Mbps`;
  return `${Math.round(mbps)} Mbps`;
}

/** How a test went, in a line: "245 Mbps down, 22 Mbps up". */
export function testLine(test: ConnectionTest): string {
  return `${bitRate(test.down)} down, ${bitRate(test.up)} up`;
}

/** One process's traffic, as `nettop` printed it. */
export interface ProcessTraffic {
  pid: number;
  name: string;
  received: number;
  sent: number;
}

/**
 * What `nettop -P -L 2 -d -x -J bytes_in,bytes_out` printed: CSV, a
 * header then a row for each process, twice. In delta mode the second
 * block holds what each process moved since the first, which is what is
 * read here. Each row's process is "name.pid". Rows that can't be read are
 * left out.
 */
export function readNettop(text: string): ProcessTraffic[] {
  const lines = text.split(/\r?\n/);
  let header = -1;
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    if (/^(?:time)?,(?:.*,)?bytes_in,/.test(lines[at])) {
      header = at;
      break;
    }
  }
  if (header < 0) return [];
  const columns = lines[header].split(',');
  // The process's column has no name. macOS 27 leaves out the time before it.
  const processAt = columns.indexOf('');
  const inAt = columns.indexOf('bytes_in');
  const outAt = columns.indexOf('bytes_out');
  if (processAt < 0 || inAt < 0 || outAt < 0) return [];
  const rows: ProcessTraffic[] = [];
  for (const line of lines.slice(header + 1)) {
    const cells = line.split(',');
    const process = cells[processAt] ?? '';
    const dot = process.lastIndexOf('.');
    if (dot <= 0) continue;
    const pid = Number(process.slice(dot + 1));
    const received = Number(cells[inAt]);
    const sent = Number(cells[outAt]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (!Number.isFinite(received) || !Number.isFinite(sent)) continue;
    rows.push({
      pid,
      name: process.slice(0, dot),
      received: Math.max(0, received),
      sent: Math.max(0, sent),
    });
  }
  return rows;
}

/** An address of one of the Mac's interfaces, as Node lists them. */
export interface InterfaceAddress {
  address: string;
  family: string | number;
  internal: boolean;
}

/**
 * The Mac's own addresses on its local networks, as the menu lists them:
 * IPv4 only, of interfaces that aren't internal or tunnels, without
 * self-assigned ones (169.254.x.x), each once.
 */
export function localAddresses(
  interfaces: Record<string, readonly InterfaceAddress[] | undefined>,
): string[] {
  const found = new Set<string>();
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (/^(lo|utun|ipsec|gif|stf|bridge|anpi|awdl|llw)\d*$/.test(name)) {
      continue;
    }
    for (const one of addresses ?? []) {
      const v4 = one.family === 'IPv4' || one.family === 4;
      if (!v4 || one.internal || one.address.startsWith('169.254.')) continue;
      found.add(one.address);
    }
  }
  return [...found];
}

/** The echo's answer, trimmed, if it could be an address; the core checks
 *  it fully before it is shown. */
export function addressText(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length >= MAX_ADDRESS) return null;
  return /^[0-9a-fA-F:.]+$/.test(trimmed) ? trimmed : null;
}
