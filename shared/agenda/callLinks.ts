// SPDX-License-Identifier: GPL-3.0-or-later
// Finding the video call an event is joined by. An event's link, place and
// notes are written by whoever sent the invitation, so a link is taken only
// where its host is one in the table below and its path has the shape that
// service's meeting links have. Anything else, a lookalike host, a link
// with a name and password before its host, another port, or anything but
// https, is never offered to be opened. The link given is rebuilt from the
// parsed one, so what a face opens is exactly what was checked, and a face
// checks it again with `checkCallLink` before it opens it.
//
// Kept as data, so a service is added with one line and a test.
//
// Pure: no Electron, Node or React here.
import { AGENDA_LIMITS, type CallLink } from './types';

/** A service's meeting links: the hosts they are on, and their paths. */
export interface CallHost {
  service: string;
  /** Hosts, each matched exactly, or with any name before it too where
   *  `subdomains` is set (a company's own `acme.zoom.us`). */
  hosts: readonly string[];
  subdomains: boolean;
  /** What the path of a meeting link looks like. */
  path: RegExp;
}

export const CALL_HOSTS: readonly CallHost[] = [
  {
    service: 'Zoom',
    hosts: ['zoom.us', 'zoomgov.com'],
    subdomains: true,
    path: /^\/(?:j|w|s|my|wc\/join)\/[A-Za-z0-9._-]+\/?$/,
  },
  {
    service: 'Google Meet',
    hosts: ['meet.google.com'],
    subdomains: false,
    path: /^\/(?:[a-z]{3}-[a-z]{4}-[a-z]{3}|lookup\/[A-Za-z0-9_-]+)\/?$/,
  },
  {
    service: 'Microsoft Teams',
    hosts: ['teams.microsoft.com', 'teams.live.com', 'teams.microsoft.us'],
    subdomains: false,
    path: /^\/(?:l\/meetup-join|meet|v2\/meet|dl\/launcher)\//,
  },
  {
    service: 'Webex',
    hosts: ['webex.com'],
    subdomains: true,
    path: /^\/(?:meet\/|join\/|[A-Za-z0-9_-]+\/j\.php$|[A-Za-z0-9_-]+\/[em]\.php$|wbxmjs\/joinservice\/)/,
  },
  {
    service: 'Whereby',
    hosts: ['whereby.com'],
    subdomains: false,
    path: /^\/[A-Za-z0-9_-]+\/?$/,
  },
  {
    service: 'Jitsi Meet',
    hosts: ['meet.jit.si'],
    subdomains: false,
    path: /^\/[A-Za-z0-9_-]+\/?$/,
  },
  {
    service: 'GoTo Meeting',
    hosts: ['meet.goto.com', 'global.gotomeeting.com', 'app.gotomeeting.com'],
    subdomains: false,
    path: /^\/(?:join\/)?\d{6,12}\/?$/,
  },
  {
    service: 'FaceTime',
    hosts: ['facetime.apple.com'],
    subdomains: false,
    path: /^\/join$/,
  },
  {
    service: 'Amazon Chime',
    hosts: ['chime.aws'],
    subdomains: false,
    path: /^\/\d{6,13}\/?$/,
  },
  {
    service: 'Slack',
    hosts: ['app.slack.com'],
    subdomains: false,
    path: /^\/huddle\/[A-Z0-9]+\/[A-Z0-9]+\/?$/,
  },
];

/** The service a parsed link's host and path belong to, if any. */
function serviceOf(url: URL): CallHost | null {
  const host = url.hostname;
  for (const entry of CALL_HOSTS) {
    const known = entry.hosts.some(
      (name) =>
        host === name || (entry.subdomains && host.endsWith(`.${name}`)),
    );
    if (known && entry.path.test(url.pathname)) return entry;
  }
  return null;
}

/**
 * A call link, if `text` is exactly one, checked and rebuilt; null for
 * anything else. Only https, on its own port, with no name or password
 * before the host, to a host and path in the table.
 */
export function checkCallLink(text: unknown): CallLink | null {
  if (typeof text !== 'string' || text.length > AGENDA_LIMITS.link) {
    return null;
  }
  // A link has no spaces, controls or backslashes, which some parsers
  // would read as part of the host.
  // oxlint-disable-next-line no-control-regex
  if (!/^https:\/\/[^\s\\\u0000-\u001f\u007f]+$/i.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (url.port !== '') return null;
  const entry = serviceOf(url);
  if (!entry) return null;
  const href = url.href;
  return href.length <= AGENDA_LIMITS.link
    ? { url: href, service: entry.service }
    : null;
}

/** Where a link written in text ends: at a space, a quote or a bracket,
 *  and without the punctuation that ends a sentence. */
const LINK_IN_TEXT = /https:\/\/[^\s<>"'`{}|\\^[\]]+/gi;
const TRAILING = /[.,;:!?)\]}'"]+$/;

/** The https links written in some text, in order, at most `most`. */
export function linksIn(text: string, most = AGENDA_LIMITS.links): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(LINK_IN_TEXT)) {
    const link = match[0].replace(TRAILING, '');
    if (link.length <= AGENDA_LIMITS.link && !found.includes(link)) {
      found.push(link);
    }
    if (found.length >= most) break;
  }
  return found;
}

/**
 * The call an event is joined by: the first known call link in its own
 * link, then in its place, then in the links of its notes.
 */
export function findCallLink(event: {
  url: string;
  location: string;
  links: readonly string[];
}): CallLink | null {
  const candidates = [
    ...linksIn(event.url),
    ...linksIn(event.location),
    ...event.links.flatMap((link) => linksIn(link)),
  ];
  for (const candidate of candidates) {
    const call = checkCallLink(candidate);
    if (call) return call;
  }
  return null;
}
