// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's own secret: 32 random bytes with which Offlane's launcher,
// a program of its own, answers the core's challenge when it connects. It is
// not the app's secret, so a launcher that was taken over can't pass as the
// app, and the app's secret is never shared with another program.
//
// A packaged core makes it once, the first time it runs, and keeps it in one
// Keychain item in the access group Offlane's signed programs share, where
// the launcher reads it with the same entitlement. It is never written
// anywhere else and never sent: the core only checks answers made with it.
// A core run from a checkout never makes or reads it; its clients prove
// themselves with the development secret instead.

import { randomBytes } from 'node:crypto';

import {
  keychainAddonPath,
  keychainItem,
  type KeychainItem,
  loadKeychainAddon,
  sharedGroupFor,
} from '../native/keychain';
import {
  loadPeerAddon,
  type LoadOptions,
  peerAddonPath,
  signerFrom,
} from '../native/peer';
import { SECRET_BYTES } from '../transport/handshake';

/**
 * The item's service and account, which the launcher reads by: part of the
 * contract with it, so they never change.
 */
export const LAUNCHER_SECRET_SERVICE = 'app.offlane.launcher-secret';
export const LAUNCHER_SECRET_ACCOUNT = 'launcher';

/** The launcher's secret, as the core keeps it. */
export interface LauncherSecret {
  /** The secret, made first if there is none yet. */
  get(): Promise<Uint8Array>;
  /** Makes the secret if there is none yet, as a packaged core does at
   *  each start, so the launcher finds it before it first connects. */
  ensure(): Promise<void>;
  /** Removes the item and makes a new secret in its place, as erasing
   *  Offlane's data does: nothing that read the old one can use it again,
   *  and the launcher can still connect. */
  replace(): Promise<void>;
}

/**
 * The secret kept in `item`. It is read once and kept; a failure is not
 * kept, so the next connection tries again. An item that holds anything but
 * 32 bytes is replaced, since a secret of the wrong length passes no proof
 * and would shut the launcher out for good. If the item is made elsewhere
 * between looking and making (only one core runs, but its item outlives
 * it), the one made first is kept and read.
 */
export function launcherSecretStore(
  item: KeychainItem,
  log: (line: string) => void = () => {},
  random: (size: number) => Buffer = randomBytes,
): LauncherSecret {
  let loading: Promise<Uint8Array> | null = null;

  const make = async (): Promise<Uint8Array> => {
    const secret = random(SECRET_BYTES);
    if (await item.add(secret)) return secret;
    const found = await item.read();
    if (found?.length === SECRET_BYTES) return found;
    throw new Error("The launcher's secret couldn't be made.");
  };

  const load = async (): Promise<Uint8Array> => {
    const found = await item.read();
    if (found?.length === SECRET_BYTES) return found;
    if (found) {
      log("The launcher's secret wasn't whole, so a new one is made.");
      await item.remove();
    }
    return make();
  };

  /** Keeps `next` as the secret, forgetting it if it fails. */
  const keep = (next: Promise<Uint8Array>): Promise<Uint8Array> => {
    const kept: Promise<Uint8Array> = next.catch((error: unknown) => {
      if (loading === kept) loading = null;
      throw error;
    });
    loading = kept;
    return kept;
  };

  return {
    get: () => loading ?? keep(load()),
    ensure: async () => {
      await (loading ?? keep(load()));
    },
    replace: async () => {
      // The old secret is forgotten before the item goes, so no connection
      // is let in by it while the new one is being made.
      await keep(
        (async () => {
          await item.remove();
          return make();
        })(),
      );
    },
  };
}

/** What `openLauncherSecret` needs to find the item. */
export type OpenOptions = LoadOptions & {
  /** Whether this core is a packaged, signed build. */
  packaged: boolean;
  /** The folder the built core runs from, where its native parts are. */
  coreDir: string;
  log?: (line: string) => void;
};

/**
 * The launcher's secret for this core, or null when it has none: a core
 * run from a checkout never looks, and a packaged one has none where the
 * Keychain addon doesn't load or the core isn't signed by a team, which
 * leaves the launcher unable to prove itself rather than let it in on less.
 */
export async function openLauncherSecret(
  options: OpenOptions,
): Promise<LauncherSecret | null> {
  if (!options.packaged) return null;
  const log = options.log ?? (() => {});
  const load = { platform: options.platform, load: options.load };
  const addon = loadKeychainAddon(keychainAddonPath(options.coreDir), load);
  if (!addon) {
    log("The Keychain addon didn't load, so the launcher can't connect.");
    return null;
  }
  const peer = loadPeerAddon(peerAddonPath(options.coreDir), load);
  let team: string | null = null;
  try {
    team = signerFrom(await peer?.self())?.team ?? null;
  } catch {
    team = null;
  }
  if (!team) {
    log("The core isn't signed by a team, so the launcher can't connect.");
    return null;
  }
  return launcherSecretStore(
    keychainItem(addon, {
      group: sharedGroupFor(team),
      service: LAUNCHER_SECRET_SERVICE,
      account: LAUNCHER_SECRET_ACCOUNT,
    }),
    log,
  );
}
