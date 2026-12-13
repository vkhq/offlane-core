// SPDX-License-Identifier: GPL-3.0-or-later
// Security Check: whether FileVault, the firewall, Gatekeeper and System
// Integrity Protection are on, each read from the program macOS has for
// it, as the person's own user; nothing is ever changed. What each program
// printed is read here, and what is said of it, naming only what was read.
// Pure: what was printed is passed in, so each is tested from fixed texts.
// No Electron, Node or React imports.

/** How long each program may take, and the most it may print. */
export const SECURITY_LIMIT_MS = 5000;
export const SECURITY_MAX_BYTES = 64 * 1024;

/** Whether a protection is on, off, or couldn't be told. */
export type Guard = 'on' | 'off' | 'unknown';

/** One protection: the program that tells it, how its answer is read,
 *  and the setting it is changed in, where there is one. */
export interface SecurityCheck {
  id: 'filevault' | 'firewall' | 'gatekeeper' | 'sip';
  title: string;
  file: string;
  args: readonly string[];
  read: (text: string) => Guard;
  /** What it does, in words, as it is when on. */
  what: string;
  /** Its pane in System Settings; none for one changed only from
   *  macOS Recovery. */
  setting?: string;
}

const SECURITY_PANE = 'x-apple.systempreferences:com.apple.preference.security';

/** `fdesetup status`: "FileVault is On." or "FileVault is Off.", with a
 *  line after while it encrypts or decrypts. */
export function readFileVault(text: string): Guard {
  if (/Decryption in progress/i.test(text)) return 'off';
  const found = /FileVault is (On|Off)\b/i.exec(text);
  if (!found) return 'unknown';
  return found[1].toLowerCase() === 'on' ? 'on' : 'off';
}

/** `socketfilterfw --getglobalstate`: "Firewall is enabled. (State = 1)",
 *  2 being on and blocking everything, and 0 off. */
export function readFirewall(text: string): Guard {
  const state = /\(State = (\d)\)/.exec(text)?.[1];
  if (state !== undefined) return state === '0' ? 'off' : 'on';
  if (/Firewall is enabled/i.test(text)) return 'on';
  if (/Firewall is disabled/i.test(text)) return 'off';
  return 'unknown';
}

/** `spctl --status`: "assessments enabled" or "assessments disabled". */
export function readGatekeeper(text: string): Guard {
  if (/assessments enabled/i.test(text)) return 'on';
  if (/assessments disabled/i.test(text)) return 'off';
  return 'unknown';
}

/** `csrutil status`: "System Integrity Protection status: enabled." A
 *  custom configuration has some of it off. */
export function readSip(text: string): Guard {
  const found = /status:\s*(enabled|disabled)/i.exec(text);
  if (!found) return 'unknown';
  if (/Custom Configuration/i.test(text)) return 'off';
  return found[1].toLowerCase() === 'enabled' ? 'on' : 'off';
}

/** Every protection, in the order the list shows them. */
export const SECURITY_CHECKS: readonly SecurityCheck[] = [
  {
    id: 'filevault',
    title: 'FileVault',
    file: '/usr/bin/fdesetup',
    args: ['status'],
    read: readFileVault,
    what: 'Your disk is encrypted',
    setting: `${SECURITY_PANE}?FileVault`,
  },
  {
    id: 'firewall',
    title: 'Firewall',
    file: '/usr/libexec/ApplicationFirewall/socketfilterfw',
    args: ['--getglobalstate'],
    read: readFirewall,
    what: 'Apps are asked before others can reach them',
    setting: `${SECURITY_PANE}?Firewall`,
  },
  {
    id: 'gatekeeper',
    title: 'Gatekeeper',
    file: '/usr/sbin/spctl',
    args: ['--status'],
    read: readGatekeeper,
    what: 'Apps are checked before they first open',
    setting: `${SECURITY_PANE}?General`,
  },
  {
    id: 'sip',
    title: 'System Integrity Protection',
    file: '/usr/bin/csrutil',
    args: ['status'],
    read: readSip,
    what: 'macOS’s own files can’t be changed',
  },
];

/** What a protection's row says under its name. */
export function guardText(check: SecurityCheck, guard: Guard): string {
  switch (guard) {
    case 'on':
      return `On · ${check.what}`;
    case 'off':
      return check.setting
        ? 'Off · ↵ opens its setting'
        : 'Off · It is turned on from macOS Recovery';
    case 'unknown':
      return 'Couldn’t be read';
  }
}

/** The sentence above the rows: only what was read. */
export function securitySaid(
  read: readonly { check: SecurityCheck; guard: Guard }[],
): string {
  const off = read.filter(({ guard }) => guard === 'off');
  const known = read.filter(({ guard }) => guard !== 'unknown');
  if (known.length === 0) return 'Your Mac’s protections couldn’t be read';
  if (off.length === 0) {
    return known.length === read.length
      ? 'Every protection is on'
      : 'Every protection that could be read is on';
  }
  const names = off.map(({ check }) => check.title);
  const listed =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return `${listed} ${names.length === 1 ? 'is' : 'are'} off`;
}

/** The terminal command a row stands for. */
export const securityCommand = (check: SecurityCheck) =>
  [check.file.split('/').at(-1), ...check.args].join(' ');
