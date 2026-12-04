// SPDX-License-Identifier: GPL-3.0-or-later
// Loads the Keychain item addon and gives one item of it, named once, with
// every answer checked before it is used. The item lives in the access group
// Offlane's own programs share: an App Group named after the team that
// signed the core, read from its signature at run time, so a build signed by
// another team keeps its item in its own group and never reaches ours.
// Where the addon doesn't load (anywhere but a Mac, or a checkout that
// hasn't built it), the caller is told so with null.

import { createRequire } from 'node:module';
import path from 'node:path';

import type { LoadOptions } from './peer';

/** The addon's file name, in `native/` beside the bundled core. */
export const KEYCHAIN_ADDON_FILE = 'keychain_item.node';

/** Where the addon is, given the folder the bundled core runs from. */
export const keychainAddonPath = (coreDir: string): string =>
  path.join(coreDir, 'native', KEYCHAIN_ADDON_FILE);

/**
 * The addon's functions. Each answers with a promise, as the Keychain can be
 * slow; what they resolve with is checked here, so it is typed as unknown.
 */
export type KeychainAddon = {
  read(group: string, service: string, account: string): Promise<unknown>;
  add(
    group: string,
    service: string,
    account: string,
    bytes: Buffer,
  ): Promise<unknown>;
  remove(group: string, service: string, account: string): Promise<unknown>;
};

const ADDON_FUNCTIONS = ['read', 'add', 'remove'] as const;

/**
 * Loads the addon, or gives null where it doesn't load: on any system but
 * macOS, when the file is missing or built for another machine, or when
 * what loads isn't the addon.
 */
export function loadKeychainAddon(
  file: string,
  options: LoadOptions = {},
): KeychainAddon | null {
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
  return {
    read: (...args) => callNow(found.read, args),
    add: (...args) => callNow(found.add, args),
    remove: (...args) => callNow(found.remove, args),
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

/** What the App Group's name is, after the team id that starts it. */
export const SHARED_GROUP_SUFFIX = '.app.offlane';

// A team id is ten capitals and digits; nothing else may name the group.
const TEAM = /^[A-Z0-9]{10}$/;

/**
 * The access group Offlane's programs share, for the team that signed the
 * core. macOS lets a program signed with Developer ID use an App Group
 * without a provisioning profile only when the group starts with its own
 * team id, so the team is never taken from anywhere but the core's own
 * signature.
 */
export function sharedGroupFor(team: string): string {
  if (!TEAM.test(team)) throw new Error('Not a team an access group is for.');
  return team + SHARED_GROUP_SUFFIX;
}

/** One item's names: its access group, its service and its account. */
export type ItemNames = { group: string; service: string; account: string };

/** One Keychain item, as the rest of the core uses it. */
export interface KeychainItem {
  /** The item's bytes, or null when there is no item. */
  read(): Promise<Buffer | null>;
  /** Makes the item; false when one was there already, which is kept. */
  add(bytes: Buffer): Promise<boolean>;
  /** Removes the item; false when there was none. */
  remove(): Promise<boolean>;
}

const answered = (what: string): Error =>
  new Error(`The Keychain gave an answer that can't be used to ${what}.`);

/**
 * One item of the addon's. An answer of the wrong kind throws rather than
 * being read as "no item", which would make a new secret in place of one
 * that is only out of reach for now.
 */
export function keychainItem(
  addon: KeychainAddon,
  names: ItemNames,
): KeychainItem {
  const { group, service, account } = names;
  return {
    async read() {
      const found = await addon.read(group, service, account);
      if (found === null) return null;
      if (!Buffer.isBuffer(found)) throw answered('read the item');
      return found;
    },
    async add(bytes) {
      const added = await addon.add(group, service, account, bytes);
      if (typeof added !== 'boolean') throw answered('make the item');
      return added;
    },
    async remove() {
      const removed = await addon.remove(group, service, account);
      if (typeof removed !== 'boolean') throw answered('remove the item');
      return removed;
    },
  };
}
