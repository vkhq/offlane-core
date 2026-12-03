// SPDX-License-Identifier: GPL-3.0-or-later
// The grants' store, on real files: keys are kept only as hashes, in a file
// the person alone can read; a revoked, ended or replaced key lets nothing
// in, and whoever holds its connections is told; a damaged file is set
// aside rather than trusted or written over.
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { hashKey } from '../../../src/grants/keys';
import {
  type GrantCut,
  GrantStore,
  type GrantStoreOptions,
} from '../../../src/grants/store';
import { GrantError } from '../../../shared/core/grants';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'grants-')));
after(() => rmSync(root, { recursive: true, force: true }));

let count = 0;

function made(options: Partial<GrantStoreOptions> = {}) {
  const dir = path.join(root, `u${(count += 1)}`, 'core');
  const file = path.join(dir, 'grants.json');
  const clock = { now: 1_800_000_000_000 };
  const logs: string[] = [];
  const cuts: GrantCut[] = [];
  const open = (more: Partial<GrantStoreOptions> = {}) => {
    const store = new GrantStore({
      file,
      now: () => clock.now,
      knownTool: (id) => id !== 'not-a-tool',
      log: (message) => logs.push(message),
      sweepMs: 0,
      ...options,
      ...more,
    });
    store.onCut((cut) => cuts.push(cut));
    return store;
  };
  return { dir, file, clock, logs, cuts, store: open(), open };
}

const draft = (name = 'Claude', more: object = {}) => ({
  name,
  scopes: ['catalog.read' as const, 'tools.run' as const],
  tools: ['trim-video'],
  folders: ['/Users/a/Movies'],
  outputs: 'subfolder' as const,
  expiresAt: null,
  ...more,
});

describe('making a grant', () => {
  test('gives its key once, and keeps only the key’s hash', () => {
    const { store, file, dir } = made();
    const { grant, key } = store.create(draft());
    assert.match(key, /^olk_[A-Za-z0-9_-]{43}$/);
    assert.equal(grant.keyHint, key.slice(-4));
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(key));
    assert.ok(!text.includes(key.slice(4)));
    assert.ok(text.includes(hashKey(key)));
    // Nothing a client is given afterwards holds the key or its hash.
    const listed = JSON.stringify(store.list());
    assert.ok(!listed.includes(key.slice(4)));
    assert.ok(!listed.includes(hashKey(key)));
    assert.ok(!('keyHash' in grant));
    // The person alone may read it, in a folder only they may open.
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(dir), ['grants.json']);
  });

  test('two apps can’t share a name, unless one was revoked', () => {
    const { store } = made();
    const first = store.create(draft('Claude'));
    assert.throws(() => store.create(draft('claude')), GrantError);
    store.revoke(first.grant.id);
    assert.doesNotThrow(() => store.create(draft('CLAUDE')));
  });

  test('refuses a tool that isn’t Offlane’s', () => {
    const { store } = made();
    assert.throws(
      () => store.create(draft('A', { tools: ['not-a-tool'] })),
      GrantError,
    );
    assert.deepEqual(store.list(), []);
  });

  test('is kept, and its key works, after the core starts again', () => {
    const { store, open } = made();
    const { grant, key } = store.create(draft());
    const again = open();
    assert.deepEqual(again.list(), [grant]);
    assert.equal(again.verifyKey(key)?.id, grant.id);
  });

  test('that can’t be saved isn’t made, and its key never works', () => {
    const { store, dir } = made();
    // The core folder is a file: nothing can be written in it.
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(path.dirname(dir), { recursive: true });
    writeFileSync(dir, '');
    assert.throws(() => store.create(draft()), {
      message: 'Offlane couldn’t save its connected apps.',
    });
    assert.deepEqual(store.list(), []);
  });
});

describe('a key', () => {
  test('lets in its own grant only', () => {
    const { store } = made();
    const a = store.create(draft('A'));
    const b = store.create(draft('B'));
    assert.equal(store.verifyKey(a.key)?.id, a.grant.id);
    assert.equal(store.verifyKey(b.key)?.id, b.grant.id);
  });

  test('that is wrong, malformed or not a string lets nothing in', () => {
    const { store } = made();
    const { key } = store.create(draft());
    const flipped = `${key.slice(0, -1)}${key.endsWith('A') ? 'B' : 'A'}`;
    for (const wrong of [
      flipped,
      key.toUpperCase(),
      `${key} `,
      key.slice(0, -1),
      hashKey(key),
      '',
      null,
      undefined,
      { key },
      [key],
    ]) {
      assert.equal(store.verifyKey(wrong), null);
    }
  });

  test('of a revoked grant lets nothing in, and its connections are cut', () => {
    const { store, cuts, open } = made();
    const { grant, key } = store.create(draft());
    const revoked = store.revoke(grant.id);
    assert.ok(revoked.revokedAt !== null);
    assert.equal(store.verifyKey(key), null);
    assert.equal(store.active(grant.id), null);
    assert.deepEqual(cuts, [{ grant: grant.id, why: 'revoked' }]);
    // Again is the same as once, and told once.
    assert.deepEqual(store.revoke(grant.id), revoked);
    assert.equal(cuts.length, 1);
    // Still revoked after the core starts again.
    assert.equal(open().verifyKey(key), null);
  });

  test('of a revoked grant can’t be given anew, nor its grant changed', () => {
    const { store } = made();
    const { grant } = store.create(draft());
    store.revoke(grant.id);
    assert.throws(() => store.rotate(grant.id), GrantError);
    assert.throws(() => store.update(grant.id, { tools: [] }), GrantError);
  });

  test('stops working once revoked, even when that can’t be saved', () => {
    const { store, file, dir, open } = made();
    const { grant, key } = store.create(draft());
    // The file can't be replaced: its folder is in the way of the
    // temporary file.
    mkdirSync(`${file}.tmp`);
    writeFileSync(path.join(`${file}.tmp`, 'x'), '');
    assert.throws(() => store.revoke(grant.id), {
      message: 'Access was cut off, but Offlane couldn’t save that. Try again.',
    });
    assert.equal(store.verifyKey(key), null);
    // Once it can be saved, revoking again saves it.
    rmSync(`${file}.tmp`, { recursive: true });
    store.revoke(grant.id);
    assert.equal(open().verifyKey(key), null);
    assert.ok(existsSync(dir));
  });

  test('of a grant past its end lets nothing in, and is told once', () => {
    const { store, clock, cuts } = made();
    const { grant, key } = store.create(
      draft('A', { expiresAt: 1_800_000_060_000 }),
    );
    store.sweep();
    assert.equal(store.verifyKey(key)?.id, grant.id);
    clock.now = 1_800_000_060_000;
    assert.equal(store.verifyKey(key), null);
    assert.equal(store.active(grant.id), null);
    store.sweep();
    store.sweep();
    assert.deepEqual(cuts, [{ grant: grant.id, why: 'expired' }]);
    // Given a later end, it works again.
    store.update(grant.id, { expiresAt: 1_900_000_000_000 });
    assert.equal(store.verifyKey(key)?.id, grant.id);
  });

  test('given anew replaces the old one, and its connections are cut', () => {
    const { store, cuts } = made();
    const first = store.create(draft());
    const next = store.rotate(first.grant.id);
    assert.notEqual(next.key, first.key);
    assert.equal(next.grant.keyHint, next.key.slice(-4));
    assert.equal(store.verifyKey(first.key), null);
    assert.equal(store.verifyKey(next.key)?.id, first.grant.id);
    assert.deepEqual(cuts, [{ grant: first.grant.id, why: 'rotated' }]);
  });

  test('notes when it was last used, without writing on every use', () => {
    const { store, clock, file } = made();
    const { grant, key } = store.create(draft());
    assert.equal(grant.lastUsedAt, null);
    store.verifyKey(key);
    const first = clock.now;
    assert.equal(store.list()[0].lastUsedAt, first);
    const written = statSync(file).mtimeMs;
    clock.now += 30_000;
    store.verifyKey(key);
    assert.equal(store.list()[0].lastUsedAt, first);
    assert.equal(statSync(file).mtimeMs, written);
    clock.now += 60_000;
    store.verifyKey(key);
    assert.equal(store.list()[0].lastUsedAt, clock.now);
  });
});

describe('changing a grant', () => {
  test('changes only what is given, and cuts its connections', () => {
    const { store, cuts, open } = made();
    const { grant, key } = store.create(draft());
    const changed = store.update(grant.id, {
      scopes: ['catalog.read'],
      folders: [],
    });
    assert.deepEqual(changed.scopes, ['catalog.read']);
    assert.deepEqual(changed.folders, []);
    assert.deepEqual(changed.tools, grant.tools);
    assert.equal(changed.name, grant.name);
    assert.deepEqual(cuts, [{ grant: grant.id, why: 'changed' }]);
    assert.deepEqual(open().verifyKey(key)?.scopes, ['catalog.read']);
  });

  test('keeps a tool that has gone since, but adds no unknown one', () => {
    const { file, open } = made({ knownTool: () => true });
    const store = open();
    const { grant } = store.create(draft('A', { tools: ['old-tool'] }));
    const later = open({ knownTool: (id) => id === 'trim-video' });
    assert.doesNotThrow(() =>
      later.update(grant.id, { tools: ['old-tool', 'trim-video'] }),
    );
    assert.throws(
      () => later.update(grant.id, { tools: ['new-tool'] }),
      GrantError,
    );
    assert.ok(readFileSync(file, 'utf8').includes('old-tool'));
  });

  test('of an id that isn’t one is refused', () => {
    const { store } = made();
    for (const id of ['grt_0000000000000000', 'nope', null, {}]) {
      assert.throws(() => store.update(id, {}), GrantError);
      assert.throws(() => store.revoke(id), GrantError);
      assert.throws(() => store.rotate(id), GrantError);
    }
  });

  test('can’t take another app’s name', () => {
    const { store } = made();
    store.create(draft('A'));
    const b = store.create(draft('B'));
    assert.throws(() => store.update(b.grant.id, { name: 'a' }), GrantError);
    assert.doesNotThrow(() => store.update(b.grant.id, { name: 'b' }));
  });
});

describe('a grants file', () => {
  test('that is damaged is set aside, and no key is let in', () => {
    const { file, open, logs } = made();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{ not json');
    const store = open();
    assert.deepEqual(store.list(), []);
    assert.ok(!existsSync(file));
    const aside = readdirSync(path.dirname(file)).filter((name) =>
      name.startsWith('grants.json.unreadable-'),
    );
    assert.equal(aside.length, 1);
    assert.equal(logs.length, 1);
    // A new grant then starts a new file, leaving the old one aside.
    store.create(draft());
    assert.equal(
      readFileSync(path.join(path.dirname(file), aside[0]), 'utf8'),
      '{ not json',
    );
  });

  test('edited to give a grant more than a grant may hold is refused', () => {
    const { store, file, open } = made();
    const { key } = store.create(draft());
    for (const edit of [
      (grant: Record<string, unknown>) => {
        grant.scopes = ['catalog.read', 'launcher'];
      },
      (grant: Record<string, unknown>) => {
        grant.scopes = ['grants.manage'];
      },
      (grant: Record<string, unknown>) => {
        grant.key = 'olk_x';
      },
      (grant: Record<string, unknown>) => {
        grant.keyHash = 'not a hash';
      },
      (grant: Record<string, unknown>) => {
        grant.revokedAt = 'never';
      },
    ]) {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      edit(saved.grants[0]);
      writeFileSync(file, JSON.stringify(saved));
      const edited = open();
      assert.equal(edited.verifyKey(key), null);
      assert.deepEqual(edited.list(), []);
      // Put back for the next edit.
      const aside = readdirSync(path.dirname(file)).find((name) =>
        name.startsWith('grants.json.unreadable-'),
      ) as string;
      rmSync(path.join(path.dirname(file), aside));
      saved.grants[0] = store.list()[0];
      saved.grants[0].keyHash = hashKey(key);
      writeFileSync(file, JSON.stringify(saved));
    }
  });

  test('that can’t be read is neither trusted nor written over', () => {
    if (process.getuid?.() === 0) return; // root reads any file
    const { store, file, open } = made();
    store.create(draft());
    chmodSync(file, 0o000);
    const blind = open();
    assert.deepEqual(blind.list(), []);
    assert.throws(() => blind.create(draft('B')), GrantError);
    chmodSync(file, 0o600);
    assert.equal(open().list().length, 1);
  });
});

test('nothing it logs or throws holds a key', () => {
  const { store, logs, file, open } = made();
  const { grant, key } = store.create(draft());
  const errors: string[] = [];
  const attempt = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      errors.push(String((error as Error).message));
    }
  };
  attempt(() =>
    store.update(grant.id, store.parseChange({ name: 'A'.repeat(70) })),
  );
  attempt(() => store.rotate('nope'));
  writeFileSync(file, `{"version":1,"grants":[{"key":"${key}"}]}`);
  open();
  attempt(() => store.create(draft('Claude')));
  const all = [...logs, ...errors].join('\n');
  assert.ok(errors.length >= 2);
  assert.ok(!all.includes('olk_'), all);
  assert.ok(!all.includes(root), all);
});

test('stops looking for grants that run out once closed', async () => {
  const { open } = made();
  const store = open({ sweepMs: 5 });
  let swept = 0;
  const sweep = store.sweep.bind(store);
  store.sweep = () => {
    swept += 1;
    sweep();
  };
  store.close();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(swept, 0);
});
