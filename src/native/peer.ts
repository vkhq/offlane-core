// SPDX-License-Identifier: GPL-3.0-or-later
// Loads the peer identity addon and turns what it finds into the first gate's
// answer: whose code is on the other end of a connection. The core's own
// signature names the programs it trusts, Offlane's own binary, its bridge,
// its launcher and its extension for Shortcuts, so their requirements are made from it at run time and
// never go stale when the team or the bundle changes. Where the addon doesn't load
// (anywhere but a Mac) or the core isn't signed by a team, there is no
// native check at all, and the caller is told so with null.
//
// What this can't see: the kernel gives a peer's audit token as the process
// is now, not as it was when it connected, so a program that connects and
// then becomes Offlane's signed binary passes as it. Grants are bound to
// their keys anyway; the app's own handshake has to prove more than this.

import { createRequire } from 'node:module';
import type { Socket } from 'node:net';
import path from 'node:path';

import type { PeerCode, PeerInfo, VerifyPeer } from '../transport/peer';

/** The addon's file name, in `native/` beside the bundled core. */
export const PEER_ADDON_FILE = 'peer_identity.node';

/** Where the addon is, given the folder the bundled core runs from. */
export const peerAddonPath = (coreDir: string): string =>
  path.join(coreDir, 'native', PEER_ADDON_FILE);

/**
 * The addon's functions. Each answers with a promise, as looking up a
 * signature can take a quarter of a second and must not hold up the core;
 * the peer's token itself is read during the call. What they resolve with
 * is checked here before it is used, so it is typed as unknown.
 */
export type PeerAddon = {
  /** The peer's ids, its signer and, for each requirement, whether it passes. */
  peerOf(fd: number, requirements?: readonly string[]): Promise<unknown>;
  /** Whether the peer's code passes one requirement. */
  check(fd: number, requirement: string): Promise<unknown>;
  /** The core's own signer, or null for code with no signature. */
  self(): Promise<unknown>;
  /** Whether the core's own code passes a requirement. */
  checkSelf(requirement: string): Promise<unknown>;
};

const ADDON_FUNCTIONS = ['peerOf', 'check', 'self', 'checkSelf'] as const;

export type LoadOptions = {
  /** For tests: the platform to act as, and how a file is loaded. */
  platform?: NodeJS.Platform;
  load?: (file: string) => unknown;
};

/**
 * Loads the addon, or gives null where it doesn't load: on any system but
 * macOS, when the file is missing or built for another machine, or when
 * what loads isn't the addon. Null is never a reason to let a peer in.
 */
export function loadPeerAddon(
  file: string,
  options: LoadOptions = {},
): PeerAddon | null {
  if ((options.platform ?? process.platform) !== 'darwin') return null;
  let loaded: unknown;
  try {
    const load = options.load ?? createRequire(__filename);
    loaded = load(file);
  } catch {
    return null;
  }
  if (typeof loaded !== 'object' || loaded === null) return null;
  const found = loaded as Record<string, unknown>;
  for (const name of ADDON_FUNCTIONS) {
    if (typeof found[name] !== 'function') return null;
  }
  // Each is called at once, never queued behind an await: the peer's token
  // must be read while the descriptor is still the socket asked about.
  return {
    peerOf: (fd, requirements) =>
      callNow(found.peerOf, [fd, requirements && [...requirements]]),
    check: (fd, requirement) => callNow(found.check, [fd, requirement]),
    self: () => callNow(found.self, []),
    checkSelf: (requirement) => callNow(found.checkSelf, [requirement]),
  };
}

/** Calls a function now, turning a throw into a rejected promise. */
const callNow = (fn: unknown, args: unknown[]): Promise<unknown> => {
  try {
    return Promise.resolve((fn as (...args: unknown[]) => unknown)(...args));
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error('failed'));
  }
};

/** Who signed a piece of code: an Apple team and the code's identifier. */
export type Signer = { team: string; id: string };

// A team id is ten capitals and digits. An identifier is a reverse-DNS name,
// or a single word, as a tool signed on its own may have.
// Both end up inside a requirement's text, so nothing else may get in: a
// quote there could change what the requirement asks for.
const TEAM = /^[A-Z0-9]{10}$/;
const IDENTIFIER = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/;
const MAX_IDENTIFIER = 200;

/**
 * The core's own signer, from what the addon's `self` found, or null when the
 * core isn't validly signed by a team: run unsigned or ad hoc, as in
 * development, or with a signature that doesn't hold.
 */
export function signerFrom(found: unknown): Signer | null {
  if (typeof found !== 'object' || found === null) return null;
  const { valid, team, id } = found as Record<string, unknown>;
  if (valid !== true) return null;
  if (typeof team !== 'string' || !TEAM.test(team)) return null;
  if (
    typeof id !== 'string' ||
    id.length > MAX_IDENTIFIER ||
    !IDENTIFIER.test(id)
  ) {
    return null;
  }
  return { team, id };
}

/** The code requirement for each program the core trusts. */
export type Requirements = {
  own: string;
  bridge: string;
  launcher: string;
  shortcuts: string;
};

/** The bridge's identifier is the app's with this after it. */
export const BRIDGE_SUFFIX = '.mcp';

/** The extension for Shortcuts, inside the app, is named as the bridge is:
 *  the app's identifier with this after it. */
export const SHORTCUTS_SUFFIX = '.shortcuts';

/**
 * The launcher's own identifier. It is an app of its own, not a part of the
 * desktop app's bundle, so it isn't named after the core's identifier; only
 * its team is taken from the core's signer.
 */
export const LAUNCHER_ID = 'app.offlane.launcher';

const requirementOf = (team: string, id: string) =>
  `anchor apple generic and certificate leaf[subject.OU] = "${team}" and identifier "${id}"`;

/**
 * The requirements, made from the core's own signer. Each names one program
 * exactly and they are never joined with `or`: a check that passes "one of
 * ours" couldn't tell the bridge from the app.
 */
export function requirementsFor(signer: Signer): Requirements {
  if (signerFrom({ valid: true, ...signer }) === null) {
    throw new Error('Not a signer a requirement can be made from.');
  }
  return {
    own: requirementOf(signer.team, signer.id),
    bridge: requirementOf(signer.team, signer.id + BRIDGE_SUFFIX),
    launcher: requirementOf(signer.team, LAUNCHER_ID),
    shortcuts: requirementOf(signer.team, signer.id + SHORTCUTS_SUFFIX),
  };
}

const isId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** The programs a peer is checked against, in the order the addon is asked. */
const ASKED: readonly Exclude<PeerCode, 'unknown'>[] = [
  'own',
  'bridge',
  'launcher',
  'shortcuts',
];

/**
 * The peer as the first gate sees it, from what the addon's `peerOf` found
 * when asked with `[own, bridge, launcher, shortcuts]`. Its code names a program only
 * when its signature holds and it passes exactly that one requirement;
 * anything else, two or more included, is `unknown`, with a note of why for
 * the log. Null when the answer can't be read.
 */
export function peerFrom(found: unknown): PeerInfo | null {
  if (typeof found !== 'object' || found === null) return null;
  const { uid, pid, valid, passes, status, team, id } = found as Record<
    string,
    unknown
  >;
  if (!isId(uid) || !isId(pid)) return null;
  if (
    !Array.isArray(passes) ||
    passes.length !== ASKED.length ||
    !passes.every((pass) => typeof pass === 'boolean')
  ) {
    return null;
  }
  const passed = ASKED.filter((_, i) => passes[i] === true);
  if (valid === true && passed.length === 1) {
    return { uid, pid, code: passed[0] };
  }
  return {
    uid,
    pid,
    code: 'unknown',
    note: unknownNote({ valid, passed: passed.length, status, team, id }),
  };
}

/**
 * Why a peer's code wasn't recognised, for the log: its signature doesn't
 * hold (with the status macOS gave), or it meets none or more than one of
 * the requirements. Who signed it is said only as far as it reads as a team
 * and an identifier.
 */
function unknownNote(found: {
  valid: unknown;
  passed: number;
  status: unknown;
  team: unknown;
  id: unknown;
}): string {
  const signed =
    typeof found.team === 'string' &&
    TEAM.test(found.team) &&
    typeof found.id === 'string' &&
    found.id.length <= MAX_IDENTIFIER &&
    IDENTIFIER.test(found.id)
      ? `signed as ${found.id} by ${found.team}`
      : 'signer not known';
  if (found.valid !== true) {
    const status =
      typeof found.status === 'number' && Number.isSafeInteger(found.status)
        ? `, status ${found.status}`
        : '';
    return `its signature doesn’t hold${status}; ${signed}`;
  }
  return found.passed === 0
    ? `it meets none of the requirements; ${signed}`
    : `it meets more than one requirement; ${signed}`;
}

/**
 * The descriptor behind an accepted socket, or null when it has none (it is
 * closed, or isn't a socket the kernel gave). Node doesn't publish it, so it
 * is read from the handle, and checked.
 */
export function fdOf(socket: Socket): number | null {
  const handle = (socket as unknown as { _handle?: { fd?: unknown } | null })
    ._handle;
  const fd = handle?.fd;
  return typeof fd === 'number' && Number.isSafeInteger(fd) && fd >= 0
    ? fd
    : null;
}

/**
 * The first gate's check, made from the addon and the requirements. The
 * peer's token is read in the same tick as the call, while the descriptor is
 * certainly still the accepted socket; only the signature check is waited on.
 */
export function verifyPeerWith(
  addon: PeerAddon,
  requirements: Requirements,
): VerifyPeer {
  const list = ASKED.map((program) => requirements[program]);
  return (socket) => {
    const fd = fdOf(socket);
    if (fd === null) return null;
    return addon.peerOf(fd, list).then(peerFrom);
  };
}

/**
 * The native check for a core that is signed by a team, or null for one that
 * isn't, or whose addon can't vouch for itself: its own code must pass the
 * requirement it would hold the app to, or the requirements are wrong and
 * would let no one in, or the wrong one.
 *
 * Null means no peer can be recognised by its code. In a packaged core that
 * must turn every peer away; only an unpackaged core may fall back to the
 * development secret.
 */
export async function nativeVerifyPeer(
  addon: PeerAddon | null,
): Promise<VerifyPeer | null> {
  if (!addon) return null;
  try {
    const signer = signerFrom(await addon.self());
    if (!signer) return null;
    const requirements = requirementsFor(signer);
    if ((await addon.checkSelf(requirements.own)) !== true) return null;
    return verifyPeerWith(addon, requirements);
  } catch {
    return null;
  }
}
