// SPDX-License-Identifier: GPL-3.0-or-later
// Devices Nearby: the devices this Mac has lately spoken to on its own
// network, from its address table (`arp -a`): each one's name where the
// network gives it one, and its address. Addresses for everyone at once
// (broadcast, multicast), ones not yet answered, and this Mac's own are
// left out. No Electron, Node or React imports.
import { isIpv4 } from './lookUp';

export const ARP_FILE = '/usr/sbin/arp';
export const ARP_ARGS = ['-a'] as const;
/** Names are looked up as it goes, which can take a while. */
export const NEARBY_LIMIT_MS = 20_000;
export const NEARBY_MAX_BYTES = 1024 * 1024;

export interface NearbyDevice {
  /** Its name on the network, or null where it has none. */
  name: string | null;
  address: string;
  /** Its network interface: "en0". */
  via: string;
}

const LINE =
  /^(\S+) \(([0-9.]+)\) at (\S+|\(incomplete\)) on (\w+)(?: ifscope)?( permanent)?/;

/** Whether an address is one for many devices at once, or none. */
function isShared(address: string): boolean {
  const [first, , , last] = address.split('.').map(Number);
  return (
    (first >= 224 && first <= 239) ||
    last === 255 ||
    last === 0 ||
    first === 169 ||
    address === '255.255.255.255'
  );
}

/** The devices in what `arp -a` printed, by their addresses, each once;
 *  `own` are this Mac's own addresses. */
export function readNearby(
  text: string,
  own: readonly string[],
): NearbyDevice[] {
  const found = new Map<string, NearbyDevice>();
  for (const line of text.split('\n')) {
    const match = LINE.exec(line.trim());
    if (!match) continue;
    const [, name, address, hardware, via, permanent] = match;
    if (!isIpv4(address) || isShared(address) || own.includes(address))
      continue;
    // This Mac's own entries are permanent; one not answered has no
    // hardware address, and one for everyone has all ones.
    if (permanent || hardware === '(incomplete)') continue;
    if (/^ff(?::ff){5}$/i.test(hardware)) continue;
    if (found.has(address)) continue;
    const named = name === '?' ? null : name.replace(/\.$/, '');
    found.set(address, {
      name: named && /^[\w.-]{1,253}$/.test(named) ? named : null,
      address,
      via,
    });
  }
  const order = (address: string) =>
    address.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
  return [...found.values()].sort(
    (a, b) => order(a.address) - order(b.address),
  );
}

/** A device's name as its row shows it: "Office-Printer.local" as
 *  "Office-Printer"; one with none is said to be unknown. */
export function deviceTitle(device: NearbyDevice): string {
  if (!device.name) return 'Unknown Device';
  return device.name.replace(/\.(?:local|lan|home|localdomain)$/i, '');
}
