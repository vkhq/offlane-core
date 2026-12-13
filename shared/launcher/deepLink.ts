// SPDX-License-Identifier: GPL-3.0-or-later
// Links that run one of the launcher's items from outside it:
// "offlane://run/<id>". A link names an item by its id and nothing more, so
// what it runs is decided where every run is; this only writes one and
// reads one back. Anything may open a link, so what is read is untrusted.
// No Electron, Node or React imports.

const START = 'offlane://run/';

/** The longest link read: an item's id is far shorter. */
const MAX_LINK = 1024;

/** The kinds of item a link can be made to: those found again by the same
 *  id on any day, and run with nothing else said. */
export const DEEP_LINK_KINDS: readonly string[] = [
  'tool',
  'command',
  'app',
  'setting',
  'quicklink',
  'script',
  'translate-pair',
  'window-layout',
  'folder',
  'recipe',
  'project',
];

/** The link that runs an item. Its id is written as it is where a link
 *  allows, so "command:system-sleep" reads as itself. */
export const deepLinkFor = (itemId: string): string =>
  START + encodeURIComponent(itemId).replace(/%3A/g, ':');

/**
 * The item a link names, or null for anything that isn't one of these
 * links: another address, more than one part after "run/", a question
 * mark or a hash, or an id that can't be read. Whether there is such an
 * item, and whether it may run, is not decided here.
 */
export function parseDeepLink(link: unknown): string | null {
  if (typeof link !== 'string' || link.length > MAX_LINK) return null;
  if (link.slice(0, START.length).toLowerCase() !== START) return null;
  const written = link.slice(START.length);
  if (written === '' || /[/?#\s]/.test(written)) return null;
  let itemId: string;
  try {
    itemId = decodeURIComponent(written);
  } catch {
    return null;
  }
  // Nothing unseen, and no path: an id never holds either.
  return /[\p{C}/\\]/u.test(itemId) ? null : itemId;
}
