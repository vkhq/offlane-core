// SPDX-License-Identifier: GPL-3.0-or-later
// Certificate: "certificate example.com" says who issued a site's
// certificate, who it is for, when it runs out and the other names it
// covers. A certificate that isn't trusted, or has run out, is still shown,
// with what is wrong said first. The host is read by the {host} blank's own
// reader, so it is only ever a host's name or an address. Pure: no
// Electron, Node or React, so the core and the unit tests load it.

/** The port asked where none is typed. */
export const CERTIFICATE_PORT = 443;

/** How long the handshake may take. */
export const CERTIFICATE_LIMIT_MS = 10_000;

/** The most other names shown. */
export const MAX_OTHER_NAMES = 20;

/** What is kept of a certificate, as the handshake gave it. */
export interface CertificateFacts {
  /** Who it is for, and who issued it: their common name, or else their
   *  organisation. */
  subject: string | null;
  issuer: string | null;
  /** When it starts and ends, in milliseconds. */
  from: number | null;
  until: number | null;
  /** The names in it, as given: "DNS:example.com, IP Address:1.2.3.4". */
  altNames: string | null;
  /** Whether this Mac trusts it for the host, and why not. */
  trusted: boolean;
  problem: string | null;
}

/** A name in a certificate's subject or issuer, which may be given more
 *  than once. */
type NameField = string | readonly string[] | undefined;

const firstOf = (field: NameField): string | null => {
  const value = typeof field === 'string' ? field : field?.[0];
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

/** The name a certificate's subject or issuer goes by. */
export const nameIn = (
  names: { CN?: NameField; O?: NameField } | null | undefined,
): string | null => firstOf(names?.CN) ?? firstOf(names?.O);

/** A date as a certificate gives it ("Mar 15 12:00:00 2027 GMT"), in
 *  milliseconds; null where it can't be read. */
export function dateIn(text: string | undefined): number | null {
  if (!text) return null;
  const at = Date.parse(text);
  return Number.isFinite(at) ? at : null;
}

/** The other names a certificate covers, the first 20, without the kind
 *  each is ("DNS:", "IP Address:"). */
export function otherNames(altNames: string | null): string[] {
  if (!altNames) return [];
  const names = altNames
    .split(/,\s*/)
    .map((one) => one.replace(/^[A-Za-z ]+:/, '').trim())
    .filter(Boolean);
  return [...new Set(names)].slice(0, MAX_OTHER_NAMES);
}

/** What is wrong, in plain words, by the reason the handshake gave. */
export function problemText(problem: string | null, host: string): string {
  switch (problem) {
    case 'CERT_HAS_EXPIRED':
      return 'It has run out';
    case 'CERT_NOT_YET_VALID':
      return 'It isn’t valid yet';
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
      return 'It is signed by itself, so nobody vouches for it';
    case 'UNABLE_TO_GET_ISSUER_CERT':
    case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
      return 'Its issuer isn’t one this Mac trusts';
    case 'CERT_REVOKED':
      return 'It has been withdrawn';
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
    case 'HOSTNAME_MISMATCH':
      return `It isn’t for ${host}`;
    default:
      return 'This Mac doesn’t trust it';
  }
}

const DAY_MS = 86_400_000;

/** Whole days from now until a moment: negative once it has passed. */
export const daysUntil = (until: number, now: number): number =>
  Math.floor((until - now) / DAY_MS);

/** Days left, in words. */
export function daysText(days: number): string {
  if (days < 0) {
    const ago = -days;
    return ago === 1 ? 'Ran out yesterday' : `Ran out ${ago} days ago`;
  }
  if (days === 0) return 'Runs out today';
  return days === 1 ? '1 day' : `${days} days`;
}

/** How long it is that soon to run out that it is said. */
export const SOON_DAYS = 14;

/** What the page says of a certificate. */
export interface CertificateSaid {
  title: string;
  /** What is wrong, first, then the rest, as sentences. */
  text: string;
  metadata: { label: string; value: string }[];
}

/**
 * The page for a certificate: what is wrong first, then who issued it,
 * who it is for, from and until, the days left and the other names.
 * `day` writes a moment as a date.
 */
export function certificateSaid(
  host: string,
  facts: CertificateFacts,
  now: number,
  day: (at: number) => string,
): CertificateSaid {
  const days = facts.until === null ? null : daysUntil(facts.until, now);
  const problems: string[] = [];
  if (!facts.trusted) problems.push(problemText(facts.problem, host));
  // Its having run out is said once, whichever way it was found.
  if (days !== null && days < 0 && facts.problem !== 'CERT_HAS_EXPIRED') {
    problems.push('It has run out');
  }
  const soon =
    problems.length === 0 && days !== null && days <= SOON_DAYS
      ? days === 0
        ? 'It runs out today.'
        : `It runs out in ${daysText(days)}.`
      : null;
  const issued = facts.issuer ? ` It was issued by ${facts.issuer}.` : '';
  const text =
    problems.length > 0
      ? `${problems.map((one) => `${one}.`).join(' ')}${issued}`
      : `This Mac trusts it.${issued}${soon ? ` ${soon}` : ''}`;
  const names = otherNames(facts.altNames);
  return {
    title:
      problems.length > 0
        ? `${host}’s Certificate Isn’t Trusted`
        : `${host}’s Certificate`,
    text,
    metadata: [
      ...(facts.issuer ? [{ label: 'Issued By', value: facts.issuer }] : []),
      ...(facts.subject ? [{ label: 'For', value: facts.subject }] : []),
      ...(facts.from !== null
        ? [{ label: 'From', value: day(facts.from) }]
        : []),
      ...(facts.until !== null
        ? [{ label: 'Until', value: day(facts.until) }]
        : []),
      ...(days !== null ? [{ label: 'Days Left', value: daysText(days) }] : []),
      ...(names.length > 0
        ? [{ label: 'Other Names', value: names.join(', ') }]
        : []),
    ],
  };
}

/** The terminal command it stands for, as the footer shows it. */
export const certificateCommand = (host: string, port: number): string =>
  `openssl s_client -connect ${host.includes(':') ? `[${host}]` : host}:${port}`;
