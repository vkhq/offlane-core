// SPDX-License-Identifier: GPL-3.0-or-later
// The secret of Offlane's extension for Shortcuts: 32 random bytes with
// which that extension, a program of its own inside the app, answers the
// core's challenge when it connects. It is neither the app's nor the
// launcher's, so an extension that was taken over can pass as neither, and
// what it lets in (the `shortcuts` scope) is far less than theirs.
//
// It is kept as the launcher's is: made by a packaged core the first time
// it runs, in one item of the person's login keychain whose access list
// names the core and the extension, each by its code signature. A core run
// from a checkout never makes or reads it.

import { statSync } from 'node:fs';
import path from 'node:path';

import {
  type ItemPlace,
  keychainAddonPath,
  keychainItem,
  loadKeychainAddon,
} from '../native/keychain';
import {
  loadPeerAddon,
  peerAddonPath,
  requirementsFor,
  type Signer,
  signerFrom,
} from '../native/peer';
import {
  type LauncherSecret,
  launcherSecretStore,
  type OpenOptions,
} from './launcherSecret';

/** The item's service and account, which the extension reads by: part of
 *  the contract with it, so they never change. */
export const SHORTCUTS_SECRET_SERVICE = 'app.offlane.shortcuts-secret';
export const SHORTCUTS_SECRET_ACCOUNT = 'shortcuts';

/** Where the extension is, inside the app's bundle. */
export const SHORTCUTS_IN_APP = path.join(
  'Contents',
  'Extensions',
  'Offlane Shortcuts.appex',
);

/** The item's tag, naming the programs it was made to trust. */
export const TRUSTS_CORE_ONLY = 'core';
export const TRUSTS_CORE_AND_SHORTCUTS = 'core+shortcuts';

/**
 * The extension inside the app whose binary runs the core
 * (`<Offlane.app>/Contents/MacOS/<binary>`), or null when the core isn't
 * run from an app's bundle or the extension isn't in it.
 */
export function shortcutsInApp(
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
  const extension = path.join(bundle, SHORTCUTS_IN_APP);
  return isDirectory(extension) ? extension : null;
}

/**
 * Where the item is kept for a core signed by `signer`: in the login
 * keychain, trusting the core and, when it is in the app, the extension,
 * which must pass its own requirement to be trusted. Without it the item
 * trusts the core alone, and once a later version brings the extension the
 * tag no longer fits and the item is made again for both.
 */
export function shortcutsPlace(
  signer: Signer,
  extension: string | null,
): ItemPlace {
  if (!extension) return { login: { trusted: [], tag: TRUSTS_CORE_ONLY } };
  return {
    login: {
      trusted: [
        { path: extension, requirement: requirementsFor(signer).shortcuts },
      ],
      tag: TRUSTS_CORE_AND_SHORTCUTS,
    },
  };
}

const isDirectoryNow = (folder: string): boolean => {
  try {
    return statSync(folder).isDirectory();
  } catch {
    return false;
  }
};

/**
 * The extension's secret for this core, or null when it has none: a core
 * run from a checkout never looks, and a packaged one has none where the
 * Keychain addon doesn't load or the core isn't signed by a team, which
 * leaves the extension unable to prove itself rather than let in on less.
 */
export async function openShortcutsSecret(
  options: OpenOptions,
): Promise<LauncherSecret | null> {
  if (!options.packaged) return null;
  const log = options.log ?? (() => {});
  const load = { platform: options.platform, load: options.load };
  const addon = loadKeychainAddon(keychainAddonPath(options.coreDir), load);
  if (!addon) return null;
  let signer: Signer | null = null;
  try {
    signer = signerFrom(
      await loadPeerAddon(peerAddonPath(options.coreDir), load)?.self(),
    );
  } catch {
    signer = null;
  }
  if (!signer) return null;
  const extension = shortcutsInApp(
    options.execPath ?? process.execPath,
    options.isDirectory ?? isDirectoryNow,
  );
  return launcherSecretStore(
    keychainItem(addon, {
      place: shortcutsPlace(signer, extension),
      service: SHORTCUTS_SECRET_SERVICE,
      account: SHORTCUTS_SECRET_ACCOUNT,
    }),
    log,
    undefined,
    'Shortcuts’ secret',
  );
}
