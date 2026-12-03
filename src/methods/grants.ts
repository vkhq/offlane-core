// SPDX-License-Identifier: GPL-3.0-or-later
// Grants as methods: list, make, change, revoke and give a new key. Each
// needs `grants.manage`, which only Offlane's own app may hold, so no AI app
// can widen its own access, see another's or make a key. A key is in an
// answer only from `create` and `rotate`, once. What a caller sends is
// untrusted and checked here before the store sees it.
//
// No Electron import.
import { GrantError, isGrantId } from '../../shared/core/grants';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { GrantStore } from '../grants/store';

export type GrantMethodsDeps = {
  store: Pick<
    GrantStore,
    | 'list'
    | 'create'
    | 'update'
    | 'revoke'
    | 'rotate'
    | 'parseDraft'
    | 'parseChange'
  >;
};

/** A plain object's own fields, or a refusal. */
function object(raw: unknown): Record<string, unknown> {
  const given = raw ?? {};
  const proto =
    typeof given === 'object' ? Object.getPrototypeOf(given) : undefined;
  if (proto !== Object.prototype && proto !== null) {
    throw new GrantError('Invalid request.');
  }
  return given as Record<string, unknown>;
}

/** Nothing at all, or an empty object. */
function none(raw: unknown): undefined {
  if (Object.keys(object(raw)).length > 0) {
    throw new GrantError('Invalid request.');
  }
  return undefined;
}

/** `{ id }` and nothing else, the id one the core could have made. */
function idOnly(raw: unknown): string {
  const given = object(raw);
  const { id, ...rest } = given;
  if (Object.keys(rest).length > 0 || !isGrantId(id)) {
    throw new GrantError('Invalid request.');
  }
  return id;
}

export function grantMethods(
  deps: GrantMethodsDeps,
): Method<unknown, unknown>[] {
  const { store } = deps;
  const methods = [
    defineMethod({
      name: 'grants.list',
      scope: 'grants.manage',
      params: none,
      run: () => store.list(),
    }),
    defineMethod({
      name: 'grants.create',
      scope: 'grants.manage',
      params: (raw) => store.parseDraft(object(raw)),
      run: (_ctx, draft) => store.create(draft),
    }),
    defineMethod({
      name: 'grants.update',
      scope: 'grants.manage',
      params: (raw) => {
        const { id, ...change } = object(raw);
        if (!isGrantId(id)) throw new GrantError('Invalid request.');
        return { id, change: store.parseChange(change) };
      },
      run: (_ctx, { id, change }) => store.update(id, change),
    }),
    defineMethod({
      name: 'grants.revoke',
      scope: 'grants.manage',
      params: idOnly,
      run: (_ctx, id) => store.revoke(id),
    }),
    defineMethod({
      name: 'grants.rotate',
      scope: 'grants.manage',
      params: idOnly,
      run: (_ctx, id) => store.rotate(id),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** Adds the grants' methods to `registry`. */
export function addGrantMethods(
  registry: Registry,
  deps: GrantMethodsDeps,
): void {
  for (const method of grantMethods(deps)) registry.add(method);
}
