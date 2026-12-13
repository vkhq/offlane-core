// SPDX-License-Identifier: GPL-3.0-or-later
// Look Up: "ping example.com", "dig example.com", "whois example.com". What
// is typed after the command is only ever a host's name or an address,
// checked here, never starting with "-", and passed to the program as one
// argument of its own, with no shell. Its answer is the program's own text,
// shown as it is: for a network lookup the text is the answer. No Electron,
// Node or React imports, so the core, the launcher page and the unit tests
// load it.

/** The three lookups. */
export type LookUpKind = 'ping' | 'dig' | 'whois';

/** How long one may take, and the most it may print. */
export const LOOK_UP_LIMIT_MS = 15_000;
export const LOOK_UP_MAX_BYTES = 256 * 1024;
/** The most of its text that is shown. */
export const LOOK_UP_SHOWN = 20_000;

const IPV4 =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/** Whether text is an IPv4 address. */
export const isIpv4 = (text: string): boolean => IPV4.test(text);

/** Whether text is an IPv6 address, written out or shortened with "::". */
export function isIpv6(text: string): boolean {
  if (text.length > 39 || !/^[0-9a-f:]+$/i.test(text)) return false;
  const halves = text.split('::');
  if (halves.length > 2) return false;
  const groups = halves.flatMap((half) => (half === '' ? [] : half.split(':')));
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return false;
  return halves.length === 2 ? groups.length <= 7 : groups.length === 8;
}

/** A label of a host's name: letters, digits and dashes, not at its ends. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A host to look up, as it is passed on: a name with at least one dot
 * ("example.com", "mail.example.co.uk"), "localhost", or an address. Null
 * for anything else, so a word typed after "look up" is left alone, and
 * nothing that could be read as an option gets through.
 */
export function readHost(text: string): string | null {
  const host = text.trim().toLowerCase().replace(/\.$/, '');
  if (host.length === 0 || host.length > 253 || host.startsWith('-')) {
    return null;
  }
  if (isIpv4(host) || isIpv6(host)) return host;
  if (host === 'localhost') return host;
  const labels = host.split('.');
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) {
    return null;
  }
  // The last part names no country or kind of site when it is a number.
  return /^\d+$/.test(labels.at(-1) ?? '') ? null : host;
}

/** The program a lookup runs, by its full path, and its arguments: the
 *  host is one of them, and last. */
export function lookUpProgram(
  kind: LookUpKind,
  host: string,
): { file: string; args: string[] } {
  switch (kind) {
    case 'ping':
      return isIpv6(host)
        ? { file: '/sbin/ping6', args: ['-c', '4', host] }
        : { file: '/sbin/ping', args: ['-c', '4', '-t', '10', host] };
    case 'dig':
      return {
        file: '/usr/bin/dig',
        args: [
          '+time=3',
          '+tries=2',
          ...(isIpv4(host) || isIpv6(host) ? ['-x'] : []),
          host,
        ],
      };
    case 'whois':
      return { file: '/usr/bin/whois', args: [host] };
  }
}

/** The terminal command a lookup stands for, as the footer shows it. */
export function lookUpCommand(kind: LookUpKind, host: string): string {
  const { file, args } = lookUpProgram(kind, host);
  return [file.split('/').at(-1), ...args].join(' ');
}

/** A lookup's text as it is shown: only printable characters, lines and
 *  tabs, and no more than LOOK_UP_SHOWN of it. */
export function lookUpText(text: string): string {
  const clean = text
    .replace(/\r\n?/g, '\n')
    // A terminal's colours and moves, whole.
    // oxlint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // oxlint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    .trim();
  return clean.length > LOOK_UP_SHOWN
    ? `${clean.slice(0, LOOK_UP_SHOWN)}\n…`
    : clean;
}
