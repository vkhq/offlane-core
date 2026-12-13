// SPDX-License-Identifier: GPL-3.0-or-later
// Where Did This Come From: the addresses macOS noted when a file was
// downloaded, read with `mdls` from its Spotlight data: first the file's
// own address, then the page it was on. The path is a file the person held
// or chose, absolute, passed as an argument of its own. Only web addresses
// are ever offered to open; anything else noted is only shown and copied.
// No Electron, Node or React imports.

export const MDLS_FILE = '/usr/bin/mdls';
export const CAME_FROM_LIMIT_MS = 5000;
export const CAME_FROM_MAX_BYTES = 64 * 1024;
/** The most addresses shown, and the longest one kept. */
export const MAX_ADDRESSES = 4;
export const MAX_ADDRESS = 4096;

/** mdls's arguments: the one attribute, as its value alone. */
export function cameFromArgs(path: string): string[] {
  if (!path.startsWith('/')) throw new Error('Only a full path is read');
  return ['-raw', '-name', 'kMDItemWhereFroms', path];
}

export const CAME_FROM_COMMAND = 'mdls -name kMDItemWhereFroms';

/**
 * The addresses in what mdls printed: a list in brackets, each address in
 * quotes, or "(null)" where none was noted. Each is taken as it is, its
 * escaped quotes undone, without lines or control characters; empty ones,
 * and any too long to be an address, are left out.
 */
export function readWhereFroms(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    const address = match[1]
      .replace(/\\(.)/g, '$1')
      // oxlint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
      .trim();
    if (address === '' || address.length > MAX_ADDRESS) continue;
    if (!found.includes(address)) found.push(address);
    if (found.length === MAX_ADDRESSES) break;
  }
  return found;
}

/** An address that may be opened in the browser: http or https only. */
export function webAddress(address: string): string | null {
  if (!/^https?:\/\//i.test(address)) return null;
  try {
    const url = new URL(address);
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/** What an address is called on its row: its site, or the start of it. */
export function addressTitle(address: string): string {
  const web = webAddress(address);
  if (web) return new URL(web).hostname;
  return address.length > 60 ? `${address.slice(0, 59)}…` : address;
}

/** An address as its row's second line shows it: its start, if long. */
export const shortAddress = (address: string): string =>
  address.length > 100 ? `${address.slice(0, 99)}…` : address;

/** What each address is, by its place: the file's own, then its page. */
export const addressRole = (at: number): string =>
  at === 0 ? 'Downloaded from' : at === 1 ? 'Found on this page' : 'Noted too';
