// SPDX-License-Identifier: GPL-3.0-or-later
// Who a connection is, decided once, from its `hello`. The peer check has
// already said which program is on the other end; here that is joined with
// what the client claims, the proof it carries and the principal table, so a
// new kind of client is a row in that table rather than a change here. Every
// field of `hello` is untrusted. Nothing secret (a key, a proof, the app's
// secret) ever reaches a message or a log line from this file.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import {
  clientRule,
  scopesFor,
  type PeerRequirement,
  type Principal,
} from '../../shared/core/principal';
import { scopes as allScopes, type Scope } from '../../shared/core/scopes';
import { failureNote } from './failure';
import type { PeerCode, PeerInfo } from './peer';

/** The wire versions this core speaks, lowest and highest. */
export const PROTOCOL = { lowest: 1, highest: 1 } as const;

/** How long a new connection has to say `hello` and be let in. */
export const HELLO_WITHIN_MS = 5_000;

/** Bytes in the challenge's nonce, the app's secret and the dev secret. */
export const SECRET_BYTES = 32;

/**
 * Where a development core may be given its development secret, and where a
 * development client run beside it (a launcher, a test) finds the same: 64
 * hex digits. Without it, a development core makes one and writes it beside
 * its socket. A packaged core never reads it.
 */
export const DEV_SECRET_ENV = 'OFFLANE_DEV_SECRET';

/** The longest version text, key or name a client may send. */
const MAX_TEXT = 256;

/** The names the core gives its own programs, by the principal each is. */
const FIRST_PARTY_NAMES = {
  app: 'Offlane',
  launcher: 'Offlane Launcher',
  shortcuts: 'Offlane for Shortcuts',
} as const;

/** Whether a build of Offlane is a signed, packaged one or a developer's. */
export type BuildKind = 'packaged' | 'development';

/** `hello`, once its shape has been checked. */
export type Hello = {
  protocol: readonly [number, number];
  client: string;
  version: string;
  build: BuildKind;
  /** An access key, for kinds that need one. */
  key?: string;
  /** The answer to the challenge, as hex. */
  proof?: string;
  /** The development secret, as hex, from a development client. */
  dev?: string;
  /** What the bridge saw of its parent. Read for its shape only, for now. */
  host?: { team?: string; id?: string; name: string };
};

/** The first message the core sends on a connection: the challenge. */
export type Challenge = {
  /** 32 random bytes, as hex. */
  nonce: string;
  /** This connection's id, which the proof covers too. */
  connection: string;
};

/** A grant as the key check gives it back. Read as untrusted. */
export type FoundGrant = {
  id: string;
  name: string;
  scopes: readonly unknown[];
  revokedAt?: unknown;
  expiresAt?: unknown;
};

/** What the handshake needs from the rest of the core. */
export type HandshakeEnv = {
  /** Whether this core is a packaged, signed build. */
  packaged: boolean;
  /** The core's own version, told to every client. */
  version: string;
  /**
   * The 32-byte secret only Offlane's own signed binary can read. Asked only
   * by a packaged core, and only when a client claims a kind with no key.
   */
  appSecret: () => Promise<Uint8Array>;
  /**
   * The launcher's own 32-byte secret, which the core keeps in a Keychain
   * item only Offlane's signed programs can read. Asked only by a packaged
   * core, and only when a client says it is the launcher. Absent where the
   * core has none, and then the launcher is turned away.
   */
  launcherSecret?: () => Promise<Uint8Array>;
  /**
   * The secret of Offlane's extension for Shortcuts, kept in a Keychain
   * group the sandboxed extension can read. Asked only by a packaged core,
   * and only when a client says it is that extension; absent, it is turned
   * away.
   */
  shortcutsSecret?: () => Promise<Uint8Array>;
  /**
   * The development secret beside the socket. Asked only by a development
   * core; a packaged core never reads it. Null when there is none.
   */
  devSecret?: () => Promise<Uint8Array | null> | Uint8Array | null;
  /** Finds the grant an access key belongs to, or null. */
  grants: (key: string) => Promise<FoundGrant | null> | FoundGrant | null;
  /** For tests: the time now, in milliseconds. */
  now?: () => number;
};

/** Why a `hello` was refused. Logged, never shown with anything secret. */
export type Refusal =
  | 'bad-hello'
  | 'protocol'
  | 'unknown-client'
  | 'build'
  | 'dev-secret'
  | 'peer'
  | 'proof'
  | 'key';

const REFUSAL_WORDS: Readonly<Record<Refusal, string>> = {
  'bad-hello': "Offlane couldn't read this client's introduction.",
  protocol:
    "This client and Offlane's background process are different versions that can't talk to each other.",
  'unknown-client':
    "Offlane's background process doesn't take this kind of client.",
  build:
    "A development build and an installed build of Offlane can't talk to each other.",
  'dev-secret': "This development client didn't prove it may connect.",
  peer: "This program isn't allowed to connect as the client it named.",
  proof: "This client couldn't prove it is Offlane.",
  key: "This access key isn't valid. It may have been revoked or expired.",
};

/** A refused `hello`: why, for the log, and the words the client is sent. */
export class HandshakeRefused extends Error {
  readonly why: Refusal;
  constructor(why: Refusal) {
    super(REFUSAL_WORDS[why]);
    this.name = 'HandshakeRefused';
    this.why = why;
  }
}

/** The principal as `hello`'s answer names it. */
export type PrincipalInfo = {
  kind: Principal['kind'];
  grant?: string;
  name: string;
};

/** The answer to a `hello` that was let in. */
export type Welcome = {
  protocol: number;
  core: string;
  principal: PrincipalInfo;
  scopes: Scope[];
  connection: string;
};

/** A connection that was let in: who it is, what it may do, its answer. */
export type Admitted = {
  principal: Principal;
  scopes: ReadonlySet<Scope>;
  welcome: Welcome;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

/** Printable text, short: nothing that could break a log line. */
function isText(value: unknown, max = MAX_TEXT): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  return true;
}

const HEX_SECRET = /^[0-9a-f]{64}$/;

const isHexSecret = (value: unknown): value is string =>
  typeof value === 'string' && HEX_SECRET.test(value);

function refuse(why: Refusal): never {
  throw new HandshakeRefused(why);
}

/**
 * Checks `hello`'s params and gives them typed. Unknown fields are refused,
 * as everywhere on the wire, so nothing a client sends is quietly ignored.
 */
export function readHello(raw: unknown): Hello {
  if (!isRecord(raw)) refuse('bad-hello');
  const value = raw;
  if (
    !onlyKeys(value, [
      'protocol',
      'client',
      'version',
      'build',
      'key',
      'proof',
      'dev',
      'host',
    ])
  ) {
    refuse('bad-hello');
  }
  const { protocol, client, version, build, key, proof, dev, host } = value;
  if (
    !Array.isArray(protocol) ||
    protocol.length !== 2 ||
    !protocol.every((n) => Number.isSafeInteger(n) && n >= 1) ||
    protocol[0] > protocol[1]
  ) {
    refuse('bad-hello');
  }
  if (!isText(client, 32) || !isText(version, 64)) refuse('bad-hello');
  if (build !== 'packaged' && build !== 'development') refuse('bad-hello');
  if (key !== undefined && !isText(key)) refuse('bad-hello');
  if (proof !== undefined && !isHexSecret(proof)) refuse('bad-hello');
  if (dev !== undefined && !isHexSecret(dev)) refuse('bad-hello');
  if (host !== undefined) {
    if (!isRecord(host) || !onlyKeys(host, ['team', 'id', 'name'])) {
      refuse('bad-hello');
    }
    const { team, id, name } = host as Record<string, unknown>;
    if (
      !isText(name) ||
      (team !== undefined && !isText(team)) ||
      (id !== undefined && !isText(id))
    ) {
      refuse('bad-hello');
    }
  }
  return value as Hello;
}

/** The highest version both sides speak, or null when they share none. */
export function negotiate(
  theirs: readonly [number, number],
  ours: { lowest: number; highest: number } = PROTOCOL,
): number | null {
  const highest = Math.min(theirs[1], ours.highest);
  const lowest = Math.max(theirs[0], ours.lowest);
  return highest >= lowest ? highest : null;
}

/**
 * The development secret given in the environment, or null when none is.
 * One that is given but isn't 32 bytes as hex throws: a core started with a
 * secret its clients can't match would only turn them all away, and a short
 * one would be easy to guess.
 */
export function devSecretFrom(
  env: Readonly<Record<string, string | undefined>>,
): Buffer | null {
  const given = env[DEV_SECRET_ENV];
  if (given === undefined || given === '') return null;
  const hex = given.trim().toLowerCase();
  if (!isHexSecret(hex)) {
    throw new Error(
      `${DEV_SECRET_ENV} must be ${SECRET_BYTES * 2} hex digits.`,
    );
  }
  return Buffer.from(hex, 'hex');
}

/** Which program the peer check must have found, for each requirement. */
const PEER_FOR: Readonly<Record<PeerRequirement, PeerCode>> = {
  offlane: 'own',
  bridge: 'bridge',
  launcher: 'launcher',
  shortcuts: 'shortcuts',
};

/**
 * Whether the program the peer check found may claim a kind. A packaged
 * core must have found exactly the program the kind requires. A development
 * core can't read signatures (nothing it runs with is signed), so a peer it
 * couldn't place is let on to the development secret; one it did place must
 * still be the right program.
 */
export function peerMayClaim(
  code: PeerCode,
  needs: PeerRequirement,
  packaged: boolean,
): boolean {
  const wanted = PEER_FOR[needs];
  if (code === wanted) return true;
  return !packaged && code === 'unknown';
}

/** The bytes the challenge's proof covers: the nonce, then the connection. */
const challengeBytes = (nonce: Uint8Array, connection: string): Buffer =>
  Buffer.concat([Buffer.from(nonce), Buffer.from(connection, 'utf8')]);

/**
 * The answer to a challenge: HMAC-SHA256, under the secret of the program
 * answering (the app's or the launcher's), of the nonce's 32 bytes followed
 * by the connection id's UTF-8 bytes.
 */
export function proofFor(
  secret: Uint8Array,
  nonce: Uint8Array,
  connection: string,
): Buffer {
  return createHmac('sha256', secret)
    .update(challengeBytes(nonce, connection))
    .digest();
}

/** Two secrets of the same length compared in constant time. */
const sameSecret = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && timingSafeEqual(a, b);

/**
 * Whether `proof` (hex) answers this nonce on this connection. A secret of
 * the wrong length counts as no secret, so a broken store never lets
 * anything through.
 */
export function proofMatches(
  secret: Uint8Array,
  nonce: Uint8Array,
  connection: string,
  proof: string,
): boolean {
  if (secret.length !== SECRET_BYTES || !isHexSecret(proof)) return false;
  return sameSecret(
    proofFor(secret, nonce, connection),
    Buffer.from(proof, 'hex'),
  );
}

/**
 * A grant the key check found, read as untrusted: it must name itself and
 * not be revoked or past its date, whatever the check thought.
 */
function usableGrant(found: unknown, now: number): FoundGrant | null {
  if (!isRecord(found)) return null;
  const { id, name, scopes, revokedAt, expiresAt } = found;
  if (!isText(id, 128) || !isText(name) || !Array.isArray(scopes)) {
    return null;
  }
  if (revokedAt !== undefined && revokedAt !== null) return null;
  if (expiresAt !== undefined && expiresAt !== null) {
    const until =
      typeof expiresAt === 'number' ? expiresAt : Date.parse(String(expiresAt));
    if (!Number.isFinite(until) || until <= now) return null;
  }
  return { id, name, scopes };
}

const describePrincipal = (principal: Principal): PrincipalInfo => {
  if (principal.kind === 'grant') {
    return { kind: 'grant', grant: principal.grant, name: principal.name };
  }
  return { kind: principal.kind, name: FIRST_PARTY_NAMES[principal.kind] };
};

/** What the handshake knows of the connection besides `hello`. */
export type HandshakeContext = {
  peer: PeerInfo;
  /** The nonce this connection was sent. */
  nonce: Uint8Array;
  connection: string;
};

/**
 * Decides whether `hello` lets this connection in, and as whom. Checks run
 * from the cheapest and least secret to the most: the message's shape, the
 * version, the kind, the build, the program on the other end, then the
 * development secret, the app's proof or the access key. Throws
 * HandshakeRefused at the first that fails; anything else that throws (a
 * store that can't be read) is the caller's to refuse.
 */
export async function handshake(
  raw: unknown,
  context: HandshakeContext,
  env: HandshakeEnv,
): Promise<Admitted> {
  const hello = readHello(raw);
  const protocol = negotiate(hello.protocol);
  if (protocol === null) refuse('protocol');

  const kind = clientRule(hello.client);
  if (!kind) refuse('unknown-client');

  const ours: BuildKind = env.packaged ? 'packaged' : 'development';
  if (hello.build !== ours) refuse('build');

  if (!peerMayClaim(context.peer.code, kind.peer, env.packaged)) {
    refuse('peer');
  }

  if (env.packaged) {
    // A packaged core never reads or takes the development secret.
    if (hello.dev !== undefined) refuse('dev-secret');
  } else {
    const dev = hello.dev;
    const expected = dev === undefined ? null : await env.devSecret?.();
    if (
      dev === undefined ||
      !expected ||
      expected.length !== SECRET_BYTES ||
      !sameSecret(Buffer.from(dev, 'hex'), expected)
    ) {
      refuse('dev-secret');
    }
  }

  let principal: Principal;
  let granted: readonly unknown[] = [];
  if (kind.key) {
    if (hello.key === undefined) refuse('key');
    const found = usableGrant(
      await env.grants(hello.key),
      (env.now ?? Date.now)(),
    );
    if (!found) refuse('key');
    principal = { kind: 'grant', grant: found.id, name: found.name };
    granted = found.scopes;
  } else {
    // A kind with no key is one of Offlane's own programs: the app, the
    // launcher or the extension for Shortcuts. The signature check alone can be fooled by a program that
    // connects and then becomes one of them, so a packaged core also asks
    // for the answer to its challenge, which needs a secret only Offlane's
    // own signed programs can read from the Keychain. The launcher is held
    // to it as the app is: what it may reach (clipboard history, snippets,
    // scripts) is no less worth taking. Each answers with its own secret,
    // never another's, so a launcher or extension that was taken over can't
    // pass as the app. In a development core the development secret stands for both.
    if (hello.key !== undefined) refuse('bad-hello');
    if (env.packaged) {
      if (hello.proof === undefined) refuse('proof');
      const secret =
        kind.principal === 'launcher'
          ? await env.launcherSecret?.()
          : kind.principal === 'shortcuts'
            ? await env.shortcutsSecret?.()
            : await env.appSecret();
      if (
        !secret ||
        !proofMatches(secret, context.nonce, context.connection, hello.proof)
      ) {
        refuse('proof');
      }
    }
    principal =
      kind.principal === 'launcher' || kind.principal === 'shortcuts'
        ? { kind: kind.principal }
        : { kind: 'app' };
  }

  const held = scopesFor(principal, granted);
  return {
    principal,
    scopes: held,
    welcome: {
      protocol,
      core: env.version,
      principal: describePrincipal(principal),
      // In the table's own order, so the answer is the same every time.
      scopes: allScopes.filter((scope) => held.has(scope)),
      connection: context.connection,
    },
  };
}

/** Seals and opens text with a key the Keychain keeps. */
export type Sealer = {
  encrypt(text: string): Promise<Buffer>;
  decrypt(data: Buffer): Promise<string>;
};

/** The app secret's file, in `userData/core/`. */
export const APP_SECRET_FILE = 'app-secret';

/**
 * The app's secret, kept sealed in `file`: the file holds the sealed text of
 * the secret's 32 bytes in base64, which the app opens with the same
 * Keychain key. It is made the first time it is asked for, and made again
 * if the file can't be opened (the Keychain's key was reset), since a secret
 * no one can open protects nothing and would shut the app out for good. The
 * secret is read once and kept; a failure is not kept, so the next
 * connection tries again.
 */
export function appSecretStore(
  file: string,
  sealer: Sealer,
  log: (line: string) => void = () => {},
): () => Promise<Uint8Array> {
  let loading: Promise<Uint8Array> | null = null;

  const open = async (): Promise<Uint8Array | null> => {
    let sealed: Buffer;
    try {
      sealed = await readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    // Why it couldn't be opened, for the log: the error's code or name
    // only, never its words and never anything of what was read.
    let why = ' (wrong size)';
    try {
      const secret = Buffer.from(await sealer.decrypt(sealed), 'base64');
      if (secret.length === SECRET_BYTES) return secret;
    } catch (error) {
      // Made again below.
      why = failureNote(error);
    }
    log(`The app's secret couldn't be opened${why}, so a new one is made.`);
    return null;
  };

  const make = async (): Promise<Uint8Array> => {
    const secret = randomBytes(SECRET_BYTES);
    const sealed = await sealer.encrypt(secret.toString('base64'));
    const dir = path.dirname(file);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Written whole beside it, then renamed over, so the app never reads
    // half a file. One left by a core stopped while writing is cleared
    // first: only one core runs, so none is still being written.
    const prefix = `.${path.basename(file)}-`;
    for (const name of await readdir(dir)) {
      if (name.startsWith(prefix)) {
        await rm(path.join(dir, name), { force: true }).catch(() => {});
      }
    }
    const temporary = path.join(
      dir,
      `${prefix}${randomBytes(6).toString('hex')}`,
    );
    try {
      await writeFile(temporary, sealed, { mode: 0o600, flag: 'wx' });
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
    return secret;
  };

  return () => {
    loading ??= (async () => (await open()) ?? (await make()))().catch(
      (error: unknown) => {
        loading = null;
        throw error;
      },
    );
    return loading;
  };
}
