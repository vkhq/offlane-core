// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's own secret: 32 random bytes with which Offlane's launcher,
// a program of its own, answers the core's challenge when it connects. It is
// not the app's secret, so a launcher that was taken over can't pass as the
// app, and the app's secret is never shared with another program.
//
// A packaged core makes it once, the first time it runs, and keeps it in one
// item of the person's login keychain whose access list names the core and
// Offlane's launcher inside the app, each by its code signature: both read
// it without the person being asked, updates signed the same way keep
// access, and any other program would have to be allowed by the person. It
// is never written anywhere else and never sent: the core only checks
// answers made with it. A core run from a checkout never makes or reads it;
// its clients prove themselves with the development secret instead.

import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';

import {
  type ItemPlace,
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
  requirementsFor,
  type Signer,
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
 * and would shut the launcher out for good; so is one made to trust other
 * programs, such as one made before the launcher was in the app, which the
 * launcher could never read. If the item is made elsewhere
 * between looking and making (only one core runs, but its item outlives
 * it), the one made first is kept and read.
 */
export function launcherSecretStore(
  item: KeychainItem,
  log: (line: string) => void = () => {},
  random: (size: number) => Buffer = randomBytes,
  /** What the log calls it: the extension for Shortcuts keeps its own. */
  what = "The launcher's secret",
): LauncherSecret {
  let loading: Promise<Uint8Array> | null = null;

  const make = async (): Promise<Uint8Array> => {
    const secret = random(SECRET_BYTES);
    if (await item.add(secret)) return secret;
    const found = await item.read();
    if (found?.length === SECRET_BYTES) return found;
    throw new Error(`${what} couldn't be made.`);
  };

  const load = async (): Promise<Uint8Array> => {
    const found = await item.read();
    if (found === null) return make();
    if (found.length !== SECRET_BYTES) {
      log(`${what} wasn't whole, so a new one is made.`);
    } else if (await item.fits()) {
      return found;
    } else {
      log(`${what} was kept for other programs, so a new one is made.`);
    }
    await item.remove();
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

/**
 * Whether the item is kept in an access group Offlane's programs share
 * instead of the login keychain. Such a group needs a provisioning profile
 * for a Developer ID program, which Offlane doesn't have, so it is off; it
 * can be turned on once there is one, with the group in both programs'
 * entitlements.
 */
export const KEEP_IN_SHARED_GROUP = false;

/** Where Offlane's launcher is, inside the app's bundle. */
export const LAUNCHER_IN_APP = path.join(
  'Contents',
  'Library',
  'LoginItems',
  'Offlane Launcher.app',
);

/** The item's tag, naming the programs it was made to trust. */
export const TRUSTS_CORE = 'core';
export const TRUSTS_CORE_AND_LAUNCHER = 'core+launcher';

/**
 * Offlane's launcher inside the app whose binary runs the core
 * (`<Offlane.app>/Contents/MacOS/<binary>`), or null when the core isn't
 * run from an app's bundle or the launcher isn't in it.
 */
export function launcherInApp(
  execPath: string,
  isDirectory: (folder: string) => boolean,
): string | null {
  const macos = path.dirname(execPath);
  const contents = path.dirname(macos);
  const bundle = path.dirname(contents);
  if (
    !path.isAbsolute(execPath) ||
    path.basename(macos) !== 'MacOS' ||
    path.basename(contents) !== 'Contents' ||
    !bundle.endsWith('.app')
  ) {
    return null;
  }
  const launcher = path.join(bundle, LAUNCHER_IN_APP);
  return isDirectory(launcher) ? launcher : null;
}

const isDirectoryNow = (folder: string): boolean => {
  try {
    return statSync(folder).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Where the item is kept for a core signed by `signer`: in the login
 * keychain, trusting the core and, when it is in the app, the launcher,
 * which must pass the launcher's requirement to be trusted. Without it the
 * item trusts the core alone and the launcher can't connect, as when the
 * item can't be reached; once a later version brings the launcher, the tag
 * no longer fits and the item is made again for both.
 */
export function placeFor(
  signer: Signer,
  launcher: string | null,
  sharedGroup = KEEP_IN_SHARED_GROUP,
): ItemPlace {
  if (sharedGroup) return { group: sharedGroupFor(signer.team) };
  if (!launcher) return { login: { trusted: [], tag: TRUSTS_CORE } };
  return {
    login: {
      trusted: [
        { path: launcher, requirement: requirementsFor(signer).launcher },
      ],
      tag: TRUSTS_CORE_AND_LAUNCHER,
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
  /** For tests: the binary running the core, how a folder is looked for,
   *  and the switch for the shared group. */
  execPath?: string;
  isDirectory?: (folder: string) => boolean;
  sharedGroup?: boolean;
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
  let signer: Signer | null = null;
  try {
    signer = signerFrom(await peer?.self());
  } catch {
    signer = null;
  }
  if (!signer) {
    log("The core isn't signed by a team, so the launcher can't connect.");
    return null;
  }
  const launcher = launcherInApp(
    options.execPath ?? process.execPath,
    options.isDirectory ?? isDirectoryNow,
  );
  const sharedGroup = options.sharedGroup ?? KEEP_IN_SHARED_GROUP;
  if (!launcher && !sharedGroup) {
    log("Offlane's launcher isn't in the app, so it can't connect.");
  }
  return launcherSecretStore(
    keychainItem(addon, {
      place: placeFor(signer, launcher, sharedGroup),
      service: LAUNCHER_SECRET_SERVICE,
      account: LAUNCHER_SECRET_ACCOUNT,
    }),
    log,
  );
}
