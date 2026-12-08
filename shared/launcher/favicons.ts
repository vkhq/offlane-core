// SPDX-License-Identifier: GPL-3.0-or-later
// A site's own icon for a quicklink that goes to it: where it is asked for,
// as Settings › Launcher says, and what is taken for one. Nothing is asked
// for until the person chooses a source, since asking tells someone which
// sites are saved. No Electron, Node or React imports, so the launcher page,
// the core and the unit tests all load it.

/** Where a site's icon comes from: nowhere, or the site itself. Nobody else
 *  is ever asked, so only the site learns that its icon was wanted. */
export const FAVICON_SOURCES = ['none', 'site'] as const;

export type FaviconSource = (typeof FAVICON_SOURCES)[number];

export const isFaviconSource = (value: unknown): value is FaviconSource =>
  (FAVICON_SOURCES as readonly unknown[]).includes(value);

/** The longest host an icon is asked for: a name's own limit. */
const MAX_HOST = 253;

/**
 * The host a quicklink's icon would be for, with its port where that isn't
 * the usual one ("example.com", "example.com:8443"); null where it has no
 * site to ask. Only an https link has one: over plain http anyone on the
 * way could read which site is saved. A link with a name and password in
 * it, or whose host is something to fill in, has none either.
 */
export function faviconHost(template: string): string | null {
  let url: URL;
  try {
    url = new URL(template.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const host = url.host.toLowerCase();
  // A placeholder in the host is percent-encoded by now, or was refused.
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(host) || host.length > MAX_HOST) {
    return null;
  }
  return host;
}

/** The address an icon is asked for at; null where none is asked for. */
export function faviconUrl(source: FaviconSource, host: string): string | null {
  return source === 'site' ? `https://${host}/favicon.ico` : null;
}

/** The key a site's icon is asked for by, among the launcher's icons. */
const KEY = 'favicon:';

export const faviconKey = (host: string) => `${KEY}${host}`;

/** The host a key names, or null for any other icon's key. */
export const faviconKeyHost = (key: unknown): string | null =>
  typeof key === 'string' && key.startsWith(KEY) ? key.slice(KEY.length) : null;

/** The largest icon kept: more than that isn't an icon. */
export const MAX_FAVICON_BYTES = 256 * 1024;

const starts = (bytes: Uint8Array, magic: readonly number[]) =>
  magic.every((byte, at) => bytes[at] === byte);

/**
 * What kind of picture some bytes are, by how they start: an icon file, a
 * PNG, a GIF or a JPEG; null for anything else, a page saying "not found"
 * and an SVG among them, which are never shown. What the answer called
 * itself isn't trusted.
 */
export function faviconType(bytes: Uint8Array): string | null {
  if (bytes.length < 16 || bytes.length > MAX_FAVICON_BYTES) return null;
  if (starts(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png';
  }
  if (starts(bytes, [0x00, 0x00, 0x01, 0x00])) return 'image/x-icon';
  if (starts(bytes, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (starts(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  return null;
}
