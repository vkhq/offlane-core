// SPDX-License-Identifier: GPL-3.0-or-later
// What I'm Sharing: the folders this Mac shares, and how many are connected
// to them. `sharing -l` lists each folder as "name:" and "path:" lines,
// then an "smb: {" block with "shared: 1", "guest access: 1" and
// "read-only: 0". It lists them while File Sharing is off too, so whether
// File Sharing is on is told only by something listening on port 445, and
// who is connected by the connections made to that port, as `netstat -an
// -p tcp` prints them. Read only. Pure: no Electron, Node or React, so the
// core and the unit tests load it.
import { netstatAddress, readNetstatListening } from './ports';

/** The programs, and what each is asked. */
export const SHARING_FILE = '/usr/sbin/sharing';
export const SHARING_ARGS: readonly string[] = ['-l'];
export const SHARING_NETSTAT_FILE = '/usr/sbin/netstat';
export const SHARING_NETSTAT_ARGS: readonly string[] = ['-an', '-p', 'tcp'];

/** How long each may take, and the most each may print. */
export const SHARING_LIMIT_MS = 10_000;
export const SHARING_MAX_BYTES = 4 * 1024 * 1024;

/** The port File Sharing listens on. */
export const FILE_SHARING_PORT = 445;

/** Where File Sharing is turned on, and folders are added. */
export const SHARING_SETTING =
  'x-apple.systempreferences:com.apple.Sharing-Settings.extension';

/** One folder, as `sharing -l` lists it. */
export interface SharePoint {
  name: string;
  path: string;
  /** Whether it is shared over the network, and how. */
  shared: boolean;
  guest: boolean;
  readOnly: boolean;
}

/** Reads `sharing -l`. A folder with no "smb" block isn't shared. */
export function readSharePoints(text: string): SharePoint[] {
  const found: SharePoint[] = [];
  let current: SharePoint | null = null;
  let block: string | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (block !== null) {
      if (line.startsWith('}')) {
        block = null;
        continue;
      }
      if (block !== 'smb' || !current) continue;
      const field = /^([a-z -]+):\s*(.*)$/i.exec(line);
      if (!field) continue;
      const on = field[2].trim() === '1';
      switch (field[1].trim().toLowerCase()) {
        case 'shared':
          current.shared = on;
          break;
        case 'guest access':
          current.guest = on;
          break;
        case 'read-only':
          current.readOnly = on;
          break;
      }
      continue;
    }
    const opened = /^([a-z]+):\s*\{$/i.exec(line);
    if (opened) {
      block = opened[1].toLowerCase();
      continue;
    }
    const field = /^(name|path):\s*(.*)$/.exec(line);
    if (!field) continue;
    if (field[1] === 'name') {
      current = {
        name: field[2].trim(),
        path: '',
        shared: false,
        guest: false,
        readOnly: false,
      };
      found.push(current);
    } else if (current) {
      current.path = field[2].trim();
    }
  }
  return found.filter((one) => one.name !== '' && one.path.startsWith('/'));
}

/** Whether something listens on File Sharing's port. */
export const fileSharingOn = (netstat: string): boolean =>
  readNetstatListening(netstat).some(({ port }) => port === FILE_SHARING_PORT);

/** The addresses connected to File Sharing's port now, each once. */
export function connectedTo(netstat: string): string[] {
  const found = new Set<string>();
  for (const line of netstat.split('\n')) {
    const words = line.trim().split(/\s+/);
    if (!/^tcp(4|6|46)?$/.test(words[0] ?? '')) continue;
    if (words[5] !== 'ESTABLISHED') continue;
    const local = netstatAddress(words[3] ?? '');
    const remote = netstatAddress(words[4] ?? '');
    if (local?.port !== FILE_SHARING_PORT || !remote) continue;
    found.add(remote.host);
  }
  return [...found];
}

/** What a folder's row says of how it is shared. */
export function shareText(one: SharePoint, on: boolean): string {
  if (!on) return 'Would be shared, if File Sharing were on';
  if (!one.shared) return 'Listed, but not shared';
  const how = one.readOnly ? 'Others can open it' : 'Others can change it';
  return one.guest ? `${how}, without a password` : `${how}, with a password`;
}

/** What is said first, of File Sharing as a whole. */
export function sharingHeadline(
  on: boolean,
  folders: number,
  connected: number,
): { title: string; subtitle: string } {
  if (!on) {
    return {
      title: 'File Sharing Is Off',
      subtitle: 'No folder of yours is shared now',
    };
  }
  const people =
    connected === 0
      ? 'Nobody is connected'
      : connected === 1
        ? '1 computer is connected'
        : `${connected} computers are connected`;
  const shared =
    folders === 1 ? '1 folder is shared' : `${folders} folders are shared`;
  return { title: 'File Sharing Is On', subtitle: `${shared}. ${people}` };
}
