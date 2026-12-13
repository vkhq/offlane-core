// SPDX-License-Identifier: GPL-3.0-or-later
// The core, served on its socket: the listening socket, the check of who is
// on the other end, the handshake, each connection's calls to the method
// table and the events each may follow, joined to the core that was put
// together. Nothing here decides what a client may do; that is the method
// table's, the handshake's and the event router's. What is decided here is
// only which parts are used: the native check of a peer's code in a packaged
// core, the development secret in a core run from a checkout, and nothing
// else. There is never a network port: the socket is a file in a folder only
// the person can open.
//
// Closing a connection cancels its calls under way and lets go of what it
// held. The jobs and downloads it started are the person's, and go on.

import { randomBytes } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Principal, PrincipalKind } from '../shared/core/principal';
import type { Topic } from '../shared/core/topics';
import type { Core } from './compose';
import type { CoreKeychain } from './electron/types';
import { mcpEndpoint, type McpEndpointOptions } from './mcp/endpoint';
import { mcpTools } from './mcp/tools';
import {
  fdOf,
  loadPeerAddon,
  nativeVerifyPeer,
  type PeerAddon,
  peerAddonPath,
} from './native/peer';
import { EventRouter, type FollowListener } from './transport/events';
import { failureNote } from './transport/failure';
import { excludeFromTimeMachine, socketPath } from './transport/folder';
import {
  APP_SECRET_FILE,
  appSecretStore,
  devSecretFrom,
  SECRET_BYTES,
} from './transport/handshake';
import { Limits } from './transport/limits';
import type { PeerInfo, PeerRefusal, VerifyPeer } from './transport/peer';
import { type CoreServer, listen } from './transport/server';
import { Sessions } from './transport/session';

/** The development secret's file, beside the socket. */
export const DEV_SECRET_FILE = 'dev-secret';

/**
 * How long a packaged core holds its socket back while the app's secret is
 * made. Sealing it takes a few milliseconds, but the Keychain can be slow
 * or wait on the system, and the core must answer whatever it does. Well
 * under the time another core waits for one that is starting to answer.
 */
export const APP_SECRET_WAIT_MS = 1_000;

/** What of the core is served. */
export type ServedCore = Pick<
  Core,
  'registry' | 'hub' | 'grants' | 'audit' | 'forgetConnection'
> & {
  local: {
    tools: Pick<Core['local']['tools'], 'ownerOf' | 'optionsOf' | 'takes'>;
  };
};

export type ServeOptions = {
  core: ServedCore;
  /** The person's data folder, where the socket's folder and the app's
   *  secret are. */
  userData: string;
  /** A packaged, signed build: only signed programs are let in. */
  packaged: boolean;
  /** The core's own version, told to every client. */
  version: string;
  /** Seals the app's secret with a key the Keychain keeps. */
  keychain: Pick<CoreKeychain, 'encrypt' | 'decrypt'>;
  /** For the core's log. Never told a key, a proof or a secret. */
  log: (line: string) => void;
  /** Another core now answers where clients look; this one should stop. */
  onLost: () => void;
  /** Told each time a peer is turned away before anything it sent is read. */
  onTurnedAway?: (why: PeerRefusal) => void;
  /** The folder the built core runs from, where its native parts are. */
  coreDir?: string;
  /** The MCP tools each AI app's grant may see and call. None if not given. */
  mcpTools?: McpEndpointOptions['tools'];
  /** The environment the core was started with. A development core takes
   *  its development secret from it when one is given there (see
   *  DEV_SECRET_ENV); a packaged core never looks. */
  env?: Readonly<Record<string, string | undefined>>;
  /** For tests, and the launcher's test server: the check of each peer, in
   *  place of the native one or the development one. */
  verifyPeer?: VerifyPeer;
  /** For tests: the app's secret, in place of the one the Keychain seals. */
  appSecret?: () => Promise<Uint8Array>;
  /** The launcher's own secret, from its Keychain item (see
   *  lifecycle/launcherSecret.ts). Asked only by a packaged core, when a
   *  client says it is the launcher; without it the launcher is turned
   *  away. */
  launcherSecret?: () => Promise<Uint8Array>;
  /** The secret of Offlane's extension for Shortcuts, from its Keychain
   *  item (see lifecycle/shortcutsSecret.ts), asked as the launcher's is. */
  shortcutsSecret?: () => Promise<Uint8Array>;
  /** For tests: the temporary folder, the person's id and the system. */
  tmpdir?: string;
  uid?: number;
  platform?: NodeJS.Platform;
  /** For tests: how long the socket is held back for the app's secret. */
  appSecretWaitMs?: number;
  /** For tests: how often the socket is checked. */
  watchEveryMs?: number;
  /** For tests: how much a connection may leave unread before it is closed. */
  maxUnsentBytes?: number;
};

/** The core, being served. */
export interface Serving {
  /** Where the socket is. */
  readonly file: string;
  /** The connections being served, for status and for cutting a grant. */
  readonly sessions: Sessions;
  readonly router: EventRouter;
  readonly server: CoreServer;
  /** Who is connected now, each connection let in once. */
  clients(): readonly Principal[];
  /** Calls `listener` as each client is let in. */
  onJoin(listener: (principal: Principal) => void): void;
  /** Whether a client of `kind` follows `topic` now. */
  follows(topic: Topic, kind: PrincipalKind): boolean;
  /** Calls `listener` as a client starts following a topic. */
  onFollow(listener: FollowListener): void;
  /** Closes every connection and the socket. The core's work goes on. */
  close(): Promise<void>;
}

/** The peer's ids as the addon read them, with its code left unknown. */
export function peerIdsFrom(found: unknown): PeerInfo | null {
  if (typeof found !== 'object' || found === null) return null;
  const { uid, pid } = found as Record<string, unknown>;
  const isId = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  return isId(uid) && isId(pid) ? { uid, pid, code: 'unknown' } : null;
}

/**
 * The check of a peer in a core run from a checkout, which nothing it runs
 * with is signed for: the peer's code is always `unknown`, so only the
 * development secret can let it in. Its user and process are read from the
 * socket when the addon is built here. Without the addon (it is built only
 * on a Mac, and a checkout may not have built it) they can't be read, and
 * the person's own id stands in: the socket's folder is theirs alone, mode
 * 0700, so no other account's process can reach the socket to be asked.
 */
export function developmentVerifyPeer(
  addon: PeerAddon | null,
  uid: number,
): VerifyPeer {
  return (socket) => {
    if (!addon) return { uid, pid: 0, code: 'unknown' };
    const fd = fdOf(socket);
    if (fd === null) return null;
    return addon.peerOf(fd).then(peerIdsFrom);
  };
}

/**
 * Which check lets peers in. A packaged core must have the native check of
 * a peer's code: without it the app couldn't be told from any program of the
 * person's, so it doesn't serve at all, rather than serve everyone or no one
 * without saying. A core from a checkout uses the native check when it has
 * one, and otherwise the development one.
 */
export function chooseVerifyPeer(found: {
  packaged: boolean;
  native: VerifyPeer | null;
  addon: PeerAddon | null;
  uid: number;
}): VerifyPeer {
  if (found.native) return found.native;
  if (found.packaged) {
    throw new Error(
      "Offlane's background process can't check which programs connect to it.",
    );
  }
  return developmentVerifyPeer(found.addon, found.uid);
}

/**
 * Writes the development secret into the socket's folder, for clients run
 * from a checkout to read: the one given (from the environment), or 32 new
 * random bytes, readable by the person alone. It is written whole beside it,
 * then renamed over the last one, so a client never reads half of it; a
 * rename replaces a link rather than following it.
 */
export async function writeDevSecret(
  dir: string,
  random: (size: number) => Buffer = randomBytes,
  given: Buffer | null = null,
): Promise<Buffer> {
  const secret = given ?? random(SECRET_BYTES);
  const file = path.join(dir, DEV_SECRET_FILE);
  const temporary = path.join(
    dir,
    `.${DEV_SECRET_FILE}-${random(6).toString('hex')}`,
  );
  try {
    await writeFile(temporary, secret, { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return secret;
}

/**
 * Serves the core on its socket. Resolves once it listens; rejects when it
 * can't (another core is running, the folder isn't the person's own, or a
 * packaged core can't check its peers), with nothing left listening.
 */
export async function serveCore(options: ServeOptions): Promise<Serving> {
  const { core, packaged, log } = options;
  // Read before anything listens, so a secret that can't be used stops the
  // core before it takes the socket. A packaged core never looks.
  const givenDevSecret = packaged ? null : devSecretFrom(options.env ?? {});
  const uid = options.uid ?? process.getuid?.() ?? 0;
  const platform = options.platform ?? process.platform;
  const file = socketPath(options.userData, options.tmpdir ?? os.tmpdir(), uid);

  let verifyPeer = options.verifyPeer;
  if (!verifyPeer) {
    const addon = loadPeerAddon(peerAddonPath(options.coreDir ?? __dirname), {
      platform,
    });
    verifyPeer = chooseVerifyPeer({
      packaged,
      native: await nativeVerifyPeer(addon),
      addon,
      uid,
    });
  }

  // Asked only by a packaged core: as it starts, and when a client says it
  // is the app. Once this core is closing, has lost its socket to another or
  // couldn't take it, a secret still being sealed is dropped rather than
  // written: the Keychain can take long enough that another core has started
  // by then, and a secret written over the one its app uses would shut that
  // app out.
  let closed = false;
  const appSecret =
    options.appSecret ??
    appSecretStore(
      path.join(options.userData, 'core', APP_SECRET_FILE),
      {
        decrypt: (data) => options.keychain.decrypt(data),
        encrypt: async (text) => {
          const sealed = await options.keychain.encrypt(text);
          if (closed) throw new Error('The core is closing.');
          return sealed;
        },
      },
      log,
    );

  // A packaged core makes the app's secret before it listens, so an app
  // that starts the core and connects the moment the socket answers finds
  // the secret there and is let in the first time. Only once this core holds
  // the socket's lock, so one that finds another running never replaces the
  // secret that one's clients use. The socket isn't held back for long, and
  // not at all by a failure: the secret is then made, as it always was, when
  // a client's proof is first checked, and that client gets in on its next
  // try. A development core has no such secret.
  const waitMs = options.appSecretWaitMs ?? APP_SECRET_WAIT_MS;
  const appSecretFirst = async () => {
    // Never rejects: a failure, however late it comes, is only written down.
    const made = Promise.resolve()
      .then(appSecret)
      .then(
        () => false,
        (error: unknown) => {
          // Nothing to say of one dropped because the core is closing.
          if (!closed) {
            log(
              `The app's secret couldn't be made at start${failureNote(error)}; it is made when the app next connects.`,
            );
          }
          return false;
        },
      );
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), waitMs);
    });
    const gaveUp = await Promise.race([made, late]);
    clearTimeout(timer);
    if (gaveUp) {
      log("The app's secret is taking a while to make; not waiting for it.");
    }
  };

  // Made once the socket is this core's, so a core that finds another
  // running never replaces the secret that one's clients use.
  let devSecret: Buffer | null = null;

  const router = new EventRouter({
    jobOwner: (jobs, id) =>
      // Downloads have no owner the router can check: a grant follows only
      // its own through the downloads methods, never through events.
      jobs === 'tools' ? core.local.tools.ownerOf(id) : undefined,
    log,
  });
  const joined = new Set<(principal: Principal) => void>();
  const sessions = new Sessions({
    call: (name, ctx, params) => core.registry.call(name, ctx, params),
    handshake: {
      packaged,
      version: options.version,
      appSecret,
      // Only a packaged core asks a launcher for its own secret's answer; a
      // development launcher proves itself with the development secret.
      launcherSecret: packaged ? options.launcherSecret : undefined,
      shortcutsSecret: packaged ? options.shortcutsSecret : undefined,
      // A packaged core never reads or takes the development secret.
      devSecret: packaged ? undefined : () => devSecret,
      grants: (key) => core.grants.verifyKey(key),
    },
    forgetConnection: (connection) => core.forgetConnection(connection),
    events: router.attach,
    audit: (principal, entry) => core.audit.record(principal, entry),
    limits: new Limits(),
    log,
    // An AI app speaks MCP once it is let in, and is shown the tools its
    // grant allows, as the grant is at each request.
    takeover: (client) =>
      client === 'mcp'
        ? mcpEndpoint({
            version: options.version,
            tools:
              options.mcpTools ??
              mcpTools({
                grantOf: (grant) => core.grants.active(grant),
                optionsOf: (toolId) => core.local.tools.optionsOf(toolId),
                takes: (toolId) => core.local.tools.takes(toolId),
              }),
          })
        : null,
    onJoin: (info) => {
      for (const listener of joined) {
        try {
          listener(info.principal);
        } catch (error) {
          log(`Telling of a client let in failed: ${String(error)}`);
        }
      }
    },
  });

  // Both are joined before the first connection can be let in, so none is
  // ever served without its events, or without its grant's revocation
  // reaching it. What the core says goes to whoever follows it, as each may
  // hear it.
  const unhear = core.hub.on((event) => router.publish(event));
  // A grant revoked, given a new key, changed or run out is cut off at once:
  // its connections close, and its calls under way are cancelled.
  const uncut = core.grants.onCut((cut) => {
    const closed = sessions.closeGrant(cut.grant);
    if (closed > 0)
      log(`Closed ${closed} connection(s) of a grant: ${cut.why}.`);
  });

  const unhook = () => {
    unhear();
    uncut();
  };

  let lost = false;
  let server: CoreServer;
  try {
    server = await listen(file, {
      uid,
      packaged,
      verifyPeer,
      onConnection: sessions.serve,
      onTurnedAway: options.onTurnedAway,
      onLost: () => {
        lost = true;
        closed = true;
        log('Another core is answering at the socket, so this one stops.');
        options.onLost();
      },
      ...(packaged && { beforeListening: appSecretFirst }),
      onMade:
        platform === 'darwin'
          ? (dir) =>
              excludeFromTimeMachine(dir).catch(() =>
                log(
                  "The socket's folder couldn't be kept out of Time Machine.",
                ),
              )
          : undefined,
      log,
      ...(options.watchEveryMs !== undefined && {
        watchEveryMs: options.watchEveryMs,
      }),
      ...(options.maxUnsentBytes !== undefined && {
        maxUnsentBytes: options.maxUnsentBytes,
      }),
    });
  } catch (error) {
    closed = true;
    unhook();
    throw error;
  }

  const dir = path.dirname(file);
  if (!packaged) {
    try {
      devSecret = await writeDevSecret(dir, randomBytes, givenDevSecret);
    } catch (error) {
      unhook();
      await server.close().catch(() => {});
      throw error;
    }
  }

  let closing: Promise<void> | null = null;
  const close = async () => {
    closed = true;
    unhook();
    sessions.closeAll();
    // Taken away before the socket, so a core started straight after this
    // one never has its own secret removed; one that took the socket over
    // already wrote its own there.
    if (devSecret && !lost) {
      await rm(path.join(dir, DEV_SECRET_FILE), { force: true }).catch(() =>
        log("The development secret couldn't be removed."),
      );
    }
    await server.close();
  };

  return {
    file,
    sessions,
    router,
    server,
    clients: () => sessions.list().map((info) => info.principal),
    onJoin: (listener) => void joined.add(listener),
    follows: (topic, kind) => router.follows(topic, kind),
    onFollow: (listener) => void router.onFollow(listener),
    close: () => (closing ??= close()),
  };
}

/** What the core's process gives `serveSocket`. */
export type ServeContext = {
  userData: string;
  packaged: boolean;
  version: string;
  keychain: Pick<CoreKeychain, 'encrypt' | 'decrypt'>;
  log: (line: string) => void;
  /** Stops the core: another took its socket. */
  lost: () => void;
  /** Told each time a peer is turned away. */
  turnedAway?: (why: PeerRefusal) => void;
  /** The environment the core was started with. */
  env?: Readonly<Record<string, string | undefined>>;
  /** The launcher's own secret, in a packaged core that has one. */
  launcherSecret?: () => Promise<Uint8Array>;
  /** The extension for Shortcuts' secret, likewise. */
  shortcutsSecret?: () => Promise<Uint8Array>;
};

/** Serves the core from its own process, as main.ts runs it. */
export const serveSocket = (
  core: ServedCore,
  context: ServeContext,
): Promise<Serving> =>
  serveCore({
    core,
    userData: context.userData,
    packaged: context.packaged,
    version: context.version,
    keychain: context.keychain,
    log: context.log,
    onLost: context.lost,
    onTurnedAway: context.turnedAway,
    env: context.env,
    launcherSecret: context.launcherSecret,
    shortcutsSecret: context.shortcutsSecret,
  });
