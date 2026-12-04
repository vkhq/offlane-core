// SPDX-License-Identifier: GPL-3.0-or-later
// Loads the Keychain item addon and gives one item of it, named once, with
// every answer checked before it is used. The item is kept in one of two
// places. The person's login keychain, with an access list naming the
// programs that may read it without being asked: the core itself and, when
// it is in the app, Offlane's launcher, each by its code signature, so an
// update signed the same way keeps access. Or an access group Offlane's
// programs share, an App Group named after the team that signed the core;
// macOS lets a Developer ID program use one only with a provisioning
// profile, which Offlane doesn't have yet, so that place is kept for later.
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
 * A program an item in the login keychain trusts besides the core: the path
 * of its code, and the requirement that code must pass before it is trusted,
 * so whatever else is found at that path never is.
 */
export type TrustedApp = { path: string; requirement: string };

/**
 * The addon's functions. Each answers with a promise, as the Keychain can be
 * slow; what they resolve with is checked here, so it is typed as unknown.
 * Each takes the access group first, or null for the login keychain; an item
 * made in the login keychain also takes the programs it trusts and a tag
 * saying which they were, which `tagOf` reads back.
 */
export type KeychainAddon = {
  read(
    group: string | null,
    service: string,
    account: string,
  ): Promise<unknown>;
  add(
    group: string | null,
    service: string,
    account: string,
    bytes: Buffer,
    trusted?: TrustedApp[],
    tag?: string,
  ): Promise<unknown>;
  remove(
    group: string | null,
    service: string,
    account: string,
  ): Promise<unknown>;
  tagOf(service: string, account: string): Promise<unknown>;
};

const ADDON_FUNCTIONS = ['read', 'add', 'remove', 'tagOf'] as const;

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
    tagOf: (...args) => callNow(found.tagOf, args),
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
 * The access group Offlane's programs would share, for the team that signed
 * the core. An App Group starts with the team id of the programs that use
 * it, so the team is never taken from anywhere but the core's own signature.
 */
export function sharedGroupFor(team: string): string {
  if (!TEAM.test(team)) throw new Error('Not a team an access group is for.');
  return team + SHARED_GROUP_SUFFIX;
}

/**
 * Where an item is kept: in the login keychain, trusting the core and the
 * programs listed (with a tag naming that list, so an item made for another
 * list is known), or in a shared access group.
 */
export type ItemPlace =
  | { login: { trusted: readonly TrustedApp[]; tag: string } }
  | { group: string };

/** One item's names: where it is kept, its service and its account. */
export type ItemNames = { place: ItemPlace; service: string; account: string };

/** One Keychain item, as the rest of the core uses it. */
export interface KeychainItem {
  /** The item's bytes, or null when there is no item. */
  read(): Promise<Buffer | null>;
  /** Makes the item; false when one was there already, which is kept. */
  add(bytes: Buffer): Promise<boolean>;
  /** Removes the item; false when there was none. */
  remove(): Promise<boolean>;
  /**
   * Whether the item there was made to trust the programs it must trust
   * now. True when there is no item, or nothing to compare (a shared group
   * names no programs); false for one made when the launcher wasn't in the
   * app, which it could never read.
   */
  fits(): Promise<boolean>;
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
  const { place, service, account } = names;
  const group = 'group' in place ? place.group : null;
  return {
    async read() {
      const found = await addon.read(group, service, account);
      if (found === null) return null;
      if (!Buffer.isBuffer(found)) throw answered('read the item');
      return found;
    },
    async add(bytes) {
      const added =
        'login' in place
          ? await addon.add(
              null,
              service,
              account,
              bytes,
              place.login.trusted.map((app) => ({ ...app })),
              place.login.tag,
            )
          : await addon.add(place.group, service, account, bytes);
      if (typeof added !== 'boolean') throw answered('make the item');
      return added;
    },
    async remove() {
      const removed = await addon.remove(group, service, account);
      if (typeof removed !== 'boolean') throw answered('remove the item');
      return removed;
    },
    async fits() {
      if (!('login' in place)) return true;
      const tag = await addon.tagOf(service, account);
      if (tag === null) return true;
      if (typeof tag !== 'string') throw answered('read the item');
      return tag === place.login.tag;
    },
  };
}
