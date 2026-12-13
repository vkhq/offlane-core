// SPDX-License-Identifier: GPL-3.0-or-later
// Who is on the other end of a connection, and whether the core will talk to
// it at all. Finding out is passed in: on a Mac a native addon reads the
// peer's user and code signature from the socket; tests pass a fake. What is
// decided here is only the first gate, before any byte is read: the same
// user as the core, and, in a packaged core, code it recognises. Which
// principal a peer may become is the handshake's decision, not this one's.

import type { Socket } from 'node:net';

/**
 * What a peer's code was found to be. `own` is Offlane's own signed binary,
 * which may become the app; `bridge` is Offlane's signed bridge or command
 * line tool, which may become a grant and nothing more; `launcher` is
 * Offlane's signed launcher, which may become the launcher and nothing more;
 * `shortcuts` is Offlane's signed extension for Shortcuts, likewise.
 * Anything else is `unknown`.
 */
export type PeerCode = 'own' | 'bridge' | 'launcher' | 'shortcuts' | 'unknown';

const PEER_CODES: ReadonlySet<string> = new Set<PeerCode>([
  'own',
  'bridge',
  'launcher',
  'shortcuts',
  'unknown',
]);

/** A peer, as the check passed in found it when the connection was accepted.
 *  `note`, for code that is `unknown`, says why for the log. */
export type PeerInfo = {
  uid: number;
  pid: number;
  code: PeerCode;
  note?: string;
};

/**
 * Finds out who a freshly accepted socket belongs to. It runs at once, before
 * the peer can do anything else, so what it reads is the connecting process,
 * not one that took the socket over later. Null, a throw or a rejection means
 * it couldn't tell, and the connection is closed.
 */
export type VerifyPeer = (
  socket: Socket,
) => PeerInfo | null | Promise<PeerInfo | null>;

/** Why a peer was turned away before anything it sent was read. */
export type PeerRefusal = 'unreadable' | 'other-user' | 'unknown-code';

export type PeerVerdict =
  | { admitted: true; peer: PeerInfo }
  | { admitted: false; why: PeerRefusal; note?: string };

/** A note fit for the log: short, on one line, and only of the characters a
 *  status, a signing identifier or a team id is written with. */
const isNote = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 200 &&
  /^[A-Za-z0-9 .,;:()'’-]+$/.test(value);

const isId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Decides whether the core will read anything from this peer. The answer
 * from the check is itself looked at as untrusted, so a check that returns
 * something malformed refuses rather than admits.
 *
 * A peer must run as the core's own user: another account on the Mac never
 * gets in. A packaged core also turns away code it doesn't recognise. An
 * unpackaged core can't check signatures, since nothing it runs with is
 * signed, so it lets such a peer on to the handshake, which then asks for
 * the development secret instead.
 */
export function admitPeer(
  found: unknown,
  core: { uid: number; packaged: boolean },
): PeerVerdict {
  if (typeof found !== 'object' || found === null) {
    return { admitted: false, why: 'unreadable' };
  }
  const { uid, pid, code, note } = found as Record<string, unknown>;
  if (
    !isId(uid) ||
    !isId(pid) ||
    typeof code !== 'string' ||
    !PEER_CODES.has(code)
  ) {
    return { admitted: false, why: 'unreadable' };
  }
  if (uid !== core.uid) return { admitted: false, why: 'other-user' };
  if (core.packaged && code === 'unknown') {
    return isNote(note)
      ? { admitted: false, why: 'unknown-code', note }
      : { admitted: false, why: 'unknown-code' };
  }
  return { admitted: true, peer: { uid, pid, code: code as PeerCode } };
}
