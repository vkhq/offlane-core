// SPDX-License-Identifier: GPL-3.0-or-later
// VPN: the VPNs set up on this Mac, as `scutil --nc list` prints them, with
// whether each is connected; and the arguments that connect or disconnect
// one, by the id macOS gave it, never by its name. Pure: what was printed
// is passed in, so every rule is tested from fixed texts. No Electron,
// Node or React imports.

/** The program, and how its list is asked for. */
export const SCUTIL_FILE = '/usr/sbin/scutil';
export const VPN_LIST_ARGS: readonly string[] = ['--nc', 'list'];

/** How long `scutil` may take, and the most it may print. */
export const VPN_LIMIT_MS = 5000;
export const VPN_MAX_BYTES = 256 * 1024;

/** How long a connection is watched for after it is asked for, and how
 *  often it is read meanwhile. */
export const VPN_WATCH_MS = 20_000;
export const VPN_POLL_MS = 1000;

/** How long a VPN that reads as not yet changed is still watched. */
export const VPN_GRACE_MS = 4000;

/** The System Settings pane VPNs are set up in. */
export const VPN_SETTING =
  'x-apple.systempreferences:com.apple.NetworkExtensionSettingsUI.NESettingsUIExtension';

/** The most VPNs listed. */
const MOST_VPNS = 50;

/** How a VPN is now. */
export type VpnState =
  | 'connected'
  | 'connecting'
  | 'disconnected'
  | 'disconnecting'
  | 'other';

/** One VPN as `scutil` listed it. */
export interface Vpn {
  /** The id macOS gave it: a UUID, which is all it is ever asked by. */
  id: string;
  name: string;
  state: VpnState;
  /** What kind it is, in words: "IPSec", "L2TP", "App". */
  kind: string;
  /** Whether it is turned on in the network settings. */
  enabled: boolean;
}

const UUID = '[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}';

/** Whether an id is one macOS would give: a UUID, safe as an argument. */
export const isVpnId = (id: unknown): id is string =>
  typeof id === 'string' && new RegExp(`^${UUID}$`).test(id);

const STATES: Record<string, VpnState> = {
  connected: 'connected',
  connecting: 'connecting',
  disconnected: 'disconnected',
  disconnecting: 'disconnecting',
};

/** The kind, from the part in brackets at a line's end: "IPSec",
 *  "PPP/L2TP", "VPN:com.example.app". */
function kindOf(bracket: string): string {
  const [first, second] = bracket.split(/[/:]/);
  if (first === 'VPN' && second) return 'App';
  return second || first || 'VPN';
}

/**
 * What `scutil --nc list` printed: a header, then a line for each
 * service, such as
 * `* (Disconnected)   <UUID> IPSec   "Office"   [IPSec]`, where `*` marks
 * one turned on. Anything else is left out.
 */
export function readVpnList(text: string): Vpn[] {
  const line = new RegExp(
    `^([* ]?)\\s*\\(([^)]*)\\)\\s+(${UUID})\\s+.*?"(.*)"\\s+\\[([^\\]]*)\\]\\s*$`,
  );
  const found: Vpn[] = [];
  for (const one of text.split('\n')) {
    const parts = line.exec(one.trimEnd());
    if (!parts) continue;
    const name = parts[4].trim();
    if (name === '' || found.some(({ id }) => id === parts[3])) continue;
    found.push({
      id: parts[3],
      name,
      state: STATES[parts[2].trim().toLowerCase()] ?? 'other',
      kind: kindOf(parts[5]),
      enabled: parts[1] === '*',
    });
    if (found.length >= MOST_VPNS) break;
  }
  return found;
}

/** What ↵ does: connect one that isn't, disconnect one that is or is on
 *  its way. */
export const vpnMoveOf = (state: VpnState): 'connect' | 'disconnect' =>
  state === 'connected' || state === 'connecting' ? 'disconnect' : 'connect';

/** The arguments `scutil` is given for a move; null for an id that isn't
 *  a UUID. */
export function vpnArgs(
  move: 'connect' | 'disconnect',
  id: string,
): string[] | null {
  if (!isVpnId(id)) return null;
  return ['--nc', move === 'connect' ? 'start' : 'stop', id];
}

const STATE_TEXT: Record<VpnState, string> = {
  connected: 'Connected',
  connecting: 'Connecting…',
  disconnected: 'Not connected',
  disconnecting: 'Disconnecting…',
  other: 'Not ready',
};

/** What a row says under its name. Two of the same name are told apart by
 *  the start of their ids. */
export function vpnText(vpn: Vpn, all: readonly Vpn[]): string {
  const twin = all.some((one) => one !== vpn && one.name === vpn.name);
  return [
    STATE_TEXT[vpn.state],
    vpn.kind,
    ...(vpn.enabled ? [] : ['Turned off in Settings']),
    ...(twin ? [vpn.id.slice(0, 8)] : []),
  ].join(' · ');
}

/** Whether a move has gone as asked: none while it is still on its way. */
export function vpnSettled(
  move: 'connect' | 'disconnect',
  state: VpnState,
): boolean | null {
  if (state === 'connecting' || state === 'disconnecting') return null;
  return move === 'connect' ? state === 'connected' : state !== 'connected';
}

/** The terminal command a row stands for. */
export const vpnCommand = (vpn: Pick<Vpn, 'name'>) =>
  `scutil --nc status "${vpn.name.replace(/"/g, '')}"`;
