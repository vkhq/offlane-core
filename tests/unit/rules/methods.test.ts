// SPDX-License-Identifier: GPL-3.0-or-later
// Folder rules as methods, and the file they are kept in: only Offlane's own
// app reaches them, every argument is checked for its shape, and nothing of
// them is plain on disk or outlives the launcher's database.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { LauncherDatabase } from '../../../src/launcher/database';
import { FOLDER_RULES_FILE, type KeySealer } from '../../../src/launcher/db';
import { addRuleMethods, ruleMethods } from '../../../src/methods/rules';
import {
  emptyState,
  readState,
  RULES_UNREADABLE,
  RulesFile,
} from '../../../src/rules/file';
import type { FolderRules } from '../../../src/rules/watcher';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { grantableScopes, type Scope } from '../../../shared/core/scopes';
import { topicRules } from '../../../shared/core/topics';
import { RULES_TOPIC } from '../../../shared/rules/types';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'rule-file-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner: principal.kind === 'app' ? localOwner(1) : ownerKey('c1', '0'),
  signal: new AbortController().signal,
  audit: () => {},
});
const app = context({ kind: 'app' });

const names = [
  'rules.list',
  'rules.save',
  'rules.remove',
  'rules.pause',
  'rules.dryRun',
  'rules.runHere',
  'rules.log',
  'rules.undo',
];

/** Rules that note what they were asked, and answer nothing much. */
function fakeRules() {
  const asked: [string, unknown[]][] = [];
  const note =
    (name: string, answer: unknown = {}) =>
    async (...args: unknown[]) => {
      asked.push([name, args]);
      return answer;
    };
  const rules = {
    list: note('list', { paused: false, rules: [] }),
    save: note('save', { ok: false, problem: 'No' }),
    remove: note('remove'),
    pause: note('pause'),
    dryRun: note('dryRun', { ok: true, files: [], more: 0 }),
    runHere: note('runHere', 1),
    log: note('log', { actions: [], more: false }),
    undo: note('undo'),
  } as unknown as Pick<
    FolderRules,
    'list' | 'save' | 'remove' | 'pause' | 'dryRun' | 'runHere' | 'log' | 'undo'
  >;
  const registry = new Registry({ hidden: [] });
  addRuleMethods(registry, { rules });
  return { registry, asked };
}

describe('who may reach them', () => {
  test('every one needs the launcher scope, which no grant holds', () => {
    const methods = ruleMethods({ rules: {} as never });
    assert.deepEqual(methods.map(({ name }) => name).sort(), [...names].sort());
    for (const { name, scope } of methods) {
      assert.equal(scope, 'launcher', name);
    }
    assert.equal(grantableScopes.includes('launcher'), false);
  });

  test('an AI app is refused each, before its params are read', async () => {
    const { registry, asked } = fakeRules();
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI app' },
      new Set(grantableScopes),
    );
    for (const name of names) {
      const outcome = await registry.call(name, grant, { junk: true });
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
    assert.deepEqual(asked, []);
  });

  test('their changes are told only to those holding the launcher scope', () => {
    assert.deepEqual(topicRules[RULES_TOPIC], {
      scope: 'launcher',
      kind: 'ping',
    });
  });

  test('anything more than a call takes is refused', async () => {
    const { registry, asked } = fakeRules();
    const id = 'a'.repeat(32);
    for (const [name, params] of [
      ['rules.list', { extra: 1 }],
      ['rules.save', { rule: 'text' }],
      ['rules.save', { rule: { v: 1 }, extra: 1 }],
      ['rules.save', { rule: { folder: 'x'.repeat(20_000) } }],
      ['rules.remove', { id: '../x' }],
      ['rules.pause', { paused: 'yes' }],
      ['rules.dryRun', {}],
      ['rules.runHere', { id, names: [] }],
      ['rules.runHere', { id, names: ['../secret'] }],
      ['rules.runHere', { id, names: ['a/b.mov'] }],
      ['rules.runHere', { id, names: ['..'] }],
      ['rules.runHere', { id: 'x', names: ['a.mov'] }],
      ['rules.log', { limit: 0 }],
      ['rules.log', { limit: 10_000 }],
      ['rules.log', { before: '../x' }],
      ['rules.undo', { action: 1 }],
    ] as const) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
    }
    assert.deepEqual(asked, []);
  });

  test('the app is answered', async () => {
    const { registry, asked } = fakeRules();
    const outcome = await registry.call('rules.runHere', app, {
      id: 'a'.repeat(32),
      names: ['clip.mov'],
    });
    assert.deepEqual('result' in outcome && outcome.result, { started: 1 });
    assert.deepEqual(asked, [['runHere', ['a'.repeat(32), ['clip.mov']]]]);
  });
});

describe('the file they are kept in', () => {
  const setUp = () => {
    const dir = path.join(root, String((dirs += 1)));
    const database = new LauncherDatabase({ dir, sealer });
    return { dir, database, file: new RulesFile({ dir, database }) };
  };
  const state = () => ({
    ...emptyState(),
    rules: [
      {
        rule: {
          v: 1 as const,
          id: 'a'.repeat(32),
          on: true,
          folder: '/Users/me/Secret Project',
          match: { name: 'invoice' },
          recipeId: 'b'.repeat(32),
          original: 'keep' as const,
        },
        seen: ['1:2:3'],
        failures: 0,
        recent: [],
      },
    ],
  });

  test('sealed: nothing of it is plain on disk, and it reads back', async () => {
    const { dir, file } = setUp();
    await file.write(state());
    const bytes = readFileSync(path.join(dir, FOLDER_RULES_FILE));
    assert.equal(bytes.includes('Secret Project'), false);
    assert.equal(bytes.includes('invoice'), false);
    assert.deepEqual(await file.read(), state());
  });

  test('what files last were is read back only where it is whole', () => {
    const [rule] = state().rules;
    const read = (seenAs: unknown) =>
      readState({ ...state(), v: 1, rules: [{ ...rule, seenAs }] }).rules[0];
    // An older Offlane keeps none of it.
    assert.deepEqual(read(undefined), rule);
    assert.deepEqual(read('no list'), rule);
    assert.deepEqual(
      read([
        ['1:2:3', 'a.mov', 5, 6],
        ['1:2:3', 'a.mov', 5],
        ['1:2:3', 7, 5, 6],
        ['not:seen:0', 'b.mov', 5, 6],
        null,
      ]).seenAs,
      [['1:2:3', 'a.mov', 5, 6]],
    );
  });

  test('erased with the database, and a write under way doesn’t bring it back', async () => {
    const { dir, database, file } = setUp();
    await file.write(state());
    const writing = file.write(state()).catch(() => {});
    await database.erase();
    await writing;
    assert.equal(existsSync(path.join(dir, FOLDER_RULES_FILE)), false);
    assert.equal(existsSync(path.join(dir, `${FOLDER_RULES_FILE}.tmp`)), false);
  });

  test('erased as it is moved into place, or before, it is gone', async () => {
    // The erase comes at each moment of a write in turn, however long the
    // disk takes over each part of it.
    for (let turns = 0; turns < 40; turns += 1) {
      const { dir, database, file } = setUp();
      await file.write(state());
      const writing = file.write(state()).catch(() => {});
      for (let turn = 0; turn < turns; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      await database.erase();
      await writing;
      const left = readdirSync(dir).filter((name) =>
        name.startsWith(FOLDER_RULES_FILE),
      );
      assert.deepEqual(left, [], `after ${turns} turns`);
    }
  });

  test('a half-written one is cleared as it is read, and never read itself', async () => {
    const { dir, file } = setUp();
    const half = path.join(dir, `${FOLDER_RULES_FILE}.tmp`);
    const other = setUp();
    await other.file.write({ ...state(), paused: true });
    // Whole and sealed, but never moved into place.
    mkdirSync(dir, { recursive: true });
    writeFileSync(half, readFileSync(path.join(other.dir, FOLDER_RULES_FILE)));
    assert.deepEqual(await file.read(), emptyState());
    assert.equal(existsSync(half), false);

    await file.write(state());
    writeFileSync(half, 'cut sho');
    assert.deepEqual(await file.read(), state());
    assert.equal(existsSync(half), false);
  });

  test('one that isn’t sealed with this key is let go of', async () => {
    const { dir, file, database } = setUp();
    await file.write(state());
    database.release('folder-rules');
    writeFileSync(path.join(dir, FOLDER_RULES_FILE), 'not sealed');
    assert.deepEqual(await file.read(), emptyState());
    assert.equal(existsSync(path.join(dir, FOLDER_RULES_FILE)), false);
  });

  test('a key that can’t be read keeps it, and says so', async () => {
    const { dir, file } = setUp();
    await file.write(state());
    const locked = new RulesFile({
      dir,
      database: new LauncherDatabase({
        dir,
        sealer: {
          ...sealer,
          decrypt: async () => {
            throw new Error('Keychain locked');
          },
        },
      }),
    });
    await assert.rejects(locked.read(), { message: RULES_UNREADABLE });
    assert.ok(existsSync(path.join(dir, FOLDER_RULES_FILE)));
  });

  test('what was kept is read as untrusted', () => {
    const read = readState({
      v: 1,
      paused: 'yes',
      rules: [
        ...state().rules,
        { rule: { ...state().rules[0].rule, folder: 'relative' } },
        { rule: { ...state().rules[0].rule } },
        'junk',
      ],
      log: [
        { id: 'x', ruleId: 'a'.repeat(32), at: 1, file: '/a' },
        {
          id: 'c'.repeat(32),
          ruleId: 'a'.repeat(32),
          at: 1,
          file: '/Users/me/a.mov',
          outcome: 'done',
          original: 'moved',
          results: ['/Users/me/Out/a.mov', 'relative.mov'],
          movedTo: 'relative',
          prints: [['/Users/me/Out/a.mov', { size: 1 }]],
          filePrint: { size: 1, ino: 'one' },
        },
      ],
      placed: ['1:2:3', 4],
    });
    assert.equal(read.paused, false);
    assert.equal(read.rules.length, 1);
    assert.equal(read.log.length, 1);
    assert.deepEqual(read.log[0].results, ['/Users/me/Out/a.mov']);
    assert.equal(read.log[0].movedTo, undefined);
    assert.deepEqual(read.log[0].prints, [['/Users/me/Out/a.mov', null]]);
    assert.equal(read.log[0].filePrint, null);
    assert.deepEqual(read.placed, ['1:2:3']);
    assert.deepEqual(readState({ v: 2 }), emptyState());
  });
});
