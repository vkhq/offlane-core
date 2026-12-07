// SPDX-License-Identifier: GPL-3.0-or-later
// A site's own icon for a quicklink that goes to it: where it is asked for,
// as Settings › Launcher says, and what is taken for one. Nothing is asked
// for until the person chooses a source, since asking tells someone which
// sites are saved. No Electron, Node or React imports, so the launcher page,
// the core and the unit tests all load it.

/** Where a site's icon comes from: nowhere, the site itself, or a proxy
 *  that asks the site in the person's place, so the site never sees them. */
export const FAVICON_SOURCES = ['none', 'site', 'proxy'] as const;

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

/** Names that are only ever a machine on the person's own network. */
const PRIVATE_NAME =
  /(^|\.)(localhost|local|lan|home|internal|intranet|corp|test|invalid|example|home\.arpa)$/;

/**
 * Whether a host is a site anyone can reach by name: with a dot in it, not
 * an address in numbers, not a name kept for private networks, and on the
 * usual port. Only such a host is ever named to the proxy: anything else
 * would tell it of a machine on the person's own network.
 */
export function isPublicHost(host: string): boolean {
  if (host.includes(':')) return false;
  if (!host.includes('.') || host.startsWith('.') || host.endsWith('.')) {
    return false;
  }
  // An address in numbers, in any of the ways one is written.
  if (/^[0-9.]+$/.test(host) || /^0x/i.test(host)) return false;
  return !PRIVATE_NAME.test(host);
}

/** The proxy: it answers with a site's icon for the site's name alone,
 *  needs no key, and is sent nothing else. */
const PROXY = 'https://icons.duckduckgo.com/ip3/';

/** The address an icon is asked for at; null where none is asked for. */
export function faviconUrl(source: FaviconSource, host: string): string | null {
  if (source === 'site') return `https://${host}/favicon.ico`;
  if (source === 'proxy' && isPublicHost(host)) return `${PROXY}${host}.ico`;
  return null;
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
