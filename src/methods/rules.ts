// SPDX-License-Identifier: GPL-3.0-or-later
// Folder rules as methods: listing, checking with a dry run, keeping,
// deleting and pausing them, running one on what is in its folder now, and
// the log of what they did, with Undo. Every one needs `launcher`, which
// only Offlane's own app holds and no grant ever may: a rule names the
// person's folders and runs their recipes by itself.
//
// A rule that can't be kept is answered as such, with why, rather than
// thrown, so a page can show it beside the rule. Every argument is
// untrusted: each is checked here for its shape, and the rules check the
// rule itself. No Electron import.
import { ACTION_ID, isRuleId } from '../../shared/rules/types';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import { type FolderRules, MAX_HERE } from '../rules/watcher';

export type RuleMethodsDeps = {
  rules: Pick<
    FolderRules,
    'list' | 'save' | 'remove' | 'pause' | 'dryRun' | 'runHere' | 'log' | 'undo'
  >;
};

/** The largest rule, as JSON, in bytes. */
const MAX_RULE_BYTES = 16 * 1024;

/** The most actions one page of the log holds. */
const MAX_PAGE = 200;

/** A params object's fields; anything else is refused, so a caller can't
 *  hide data in a call. */
function fields(raw: unknown, names: readonly string[]) {
  const given = raw ?? {};
  if (typeof given !== 'object' || Array.isArray(given)) {
    throw new Error('Invalid request');
  }
  if (Object.keys(given).some((key) => !names.includes(key))) {
    throw new Error('Invalid request');
  }
  return given as Record<string, unknown>;
}

const idOf = (value: unknown): string => {
  if (!isRuleId(value)) throw new Error('Invalid request');
  return value;
};

const actionOf = (value: unknown): string => {
  if (typeof value !== 'string' || !ACTION_ID.test(value)) {
    throw new Error('Invalid request');
  }
  return value;
};

/** A rule as sent: only its size is looked at here; the rules read the
 *  rest as untrusted. */
function ruleOf(raw: unknown): { rule: unknown } {
  const { rule } = fields(raw, ['rule']);
  if (typeof rule !== 'object' || rule === null) {
    throw new Error('Invalid request');
  }
  let size: number;
  try {
    size = Buffer.byteLength(JSON.stringify(rule));
  } catch {
    throw new Error('Invalid request');
  }
  if (size > MAX_RULE_BYTES) throw new Error('That rule is too large');
  return { rule };
}

/** A file's own name in a folder: nothing that climbs out of it. */
const isPlainName = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 255 &&
  value !== '.' &&
  value !== '..' &&
  !value.includes('/') &&
  !value.includes('\0');

export function ruleMethods(deps: RuleMethodsDeps): Method<unknown, unknown>[] {
  const { rules } = deps;
  const methods = [
    // Every rule, how each is now, and whether all are paused.
    defineMethod({
      name: 'rules.list',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: () => rules.list(),
    }),
    // Keeps a rule: a new one without an id, else in place of its own.
    // Turning one on, or off, is keeping it with `on` changed.
    defineMethod({
      name: 'rules.save',
      scope: 'launcher',
      params: ruleOf,
      run: (_ctx, { rule }) => rules.save(rule),
    }),
    defineMethod({
      name: 'rules.remove',
      scope: 'launcher',
      params: (raw) => ({ id: idOf(fields(raw, ['id']).id) }),
      // `folderNote` says so where the deletion couldn't be noted for the
      // Offlane folder; it is made all the same.
      run: async (_ctx, { id }): Promise<{ folderNote?: string }> => {
        const note = await rules.remove(id);
        return note ? { folderNote: note } : {};
      },
    }),
    // Pauses every rule, or carries on.
    defineMethod({
      name: 'rules.pause',
      scope: 'launcher',
      params: (raw) => {
        const { paused } = fields(raw, ['paused']);
        if (typeof paused !== 'boolean') throw new Error('Invalid request');
        return { paused };
      },
      run: async (_ctx, { paused }) => {
        await rules.pause(paused);
        return {};
      },
    }),
    // What a rule, kept or being made, would do to each file in its folder
    // now: shown before it is turned on, and as Run on What's Here's list.
    defineMethod({
      name: 'rules.dryRun',
      scope: 'launcher',
      params: ruleOf,
      run: (_ctx, { rule }) => rules.dryRun(rule),
    }),
    // Run on What's Here: a kept rule on the files named in its folder.
    defineMethod({
      name: 'rules.runHere',
      scope: 'launcher',
      params: (raw) => {
        const { id, names } = fields(raw, ['id', 'names']);
        if (
          !Array.isArray(names) ||
          names.length === 0 ||
          names.length > MAX_HERE ||
          !names.every(isPlainName)
        ) {
          throw new Error('Invalid request');
        }
        return { id: idOf(id), names: names as string[] };
      },
      run: async (_ctx, { id, names }) => ({
        started: await rules.runHere(id, names),
      }),
    }),
    // What the rules did, newest first, a page at a time.
    defineMethod({
      name: 'rules.log',
      scope: 'launcher',
      params: (raw) => {
        const { before, limit } = fields(raw, ['before', 'limit']);
        if (
          limit !== undefined &&
          (!Number.isInteger(limit) ||
            (limit as number) < 1 ||
            (limit as number) > MAX_PAGE)
        ) {
          throw new Error('Invalid request');
        }
        return {
          ...(before !== undefined && { before: actionOf(before) }),
          limit: (limit as number | undefined) ?? 100,
        };
      },
      run: (_ctx, { before, limit }) => rules.log(before, limit),
    }),
    // Undoes one thing a rule did.
    defineMethod({
      name: 'rules.undo',
      scope: 'launcher',
      params: (raw) => ({ action: actionOf(fields(raw, ['action']).action) }),
      run: (_ctx, { action }) => rules.undo(action),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** Adds the folder rules' methods to `registry`. */
export function addRuleMethods(
  registry: Registry,
  deps: RuleMethodsDeps,
): void {
  for (const method of ruleMethods(deps)) registry.add(method);
}
