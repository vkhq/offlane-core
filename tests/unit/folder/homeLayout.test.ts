// SPDX-License-Identifier: GPL-3.0-or-later
// Home's layout as the app passes it on: checked field by field, kept in a
// temporary data folder, and reached only by Offlane's own app.
import assert from 'node:assert/strict';
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { homeLayoutMethods } from '../../../src/methods/homeLayout';
import { HomeLayoutStore } from '../../../src/storage/home-layout';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';
import { MAX_TILES, readHomeLayout } from '../../../shared/folder/homeLayout';

const layout = (...ids: string[]) => ({
  v: 1,
  tiles: ids.map((id) => ({ id })),
});

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-home-')));
  file = path.join(dir, 'home-layout.json');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('reading a layout', () => {
  test('one with every field sound is kept as it is', () => {
    const sound = {
      v: 1,
      tiles: [
        { id: 'clock', size: 'large' },
        { id: 'convert-audio', hidden: true },
        { id: 'tool:compress-video', size: 'small', hidden: false },
      ],
    };
    assert.deepEqual(readHomeLayout(sound), sound);
    assert.deepEqual(readHomeLayout(layout()), layout());
  });

  test('anything that isn’t one is refused whole', () => {
    const tooMany = layout(
      ...Array.from({ length: MAX_TILES + 1 }, (_, i) => `t${i}`),
    );
    for (const raw of [
      null,
      'layout',
      [],
      { tiles: [] },
      { v: 2, tiles: [] },
      { v: 1 },
      { v: 1, tiles: {} },
      { v: 1, tiles: [], later: true },
      { v: 1, tiles: [{ id: 'clock', colour: 'red' }] },
      { v: 1, tiles: [{ id: 'Clock' }] },
      { v: 1, tiles: [{ id: '../../etc' }] },
      { v: 1, tiles: [{ id: 'x'.repeat(200) }] },
      { v: 1, tiles: [{ id: 7 }] },
      { v: 1, tiles: [{ id: 'clock', size: 'huge' }] },
      { v: 1, tiles: [{ id: 'clock', hidden: 'yes' }] },
      { v: 1, tiles: ['clock'] },
      { v: 1, tiles: [{ id: 'clock' }, { id: 'clock' }] },
      JSON.parse('{"v":1,"tiles":[],"__proto__":{"polluted":true}}'),
      tooMany,
    ]) {
      assert.equal(readHomeLayout(raw), null, JSON.stringify(raw));
    }
    assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  });

  test('what is kept is a new object, never the one given', () => {
    const given = layout('clock');
    const read = readHomeLayout(given)!;
    given.tiles[0].id = 'changed';
    assert.equal(read.tiles[0].id, 'clock');
  });
});

describe('the store', () => {
  test('keeps what the app passes on, after a restart too', () => {
    const store = new HomeLayoutStore(file);
    assert.equal(store.get(), null);
    let told = 0;
    store.watch(() => {
      told += 1;
    });
    store.set(layout('clock', 'weather'));
    // The same again changes nothing.
    store.set(layout('clock', 'weather'));
    assert.equal(told, 1);
    store.flush();
    assert.deepEqual(
      new HomeLayoutStore(file).get(),
      layout('clock', 'weather'),
    );
  });

  test('one that isn’t a layout is refused, and the one kept stays', () => {
    const store = new HomeLayoutStore(file);
    store.set(layout('clock'));
    assert.throws(
      () => store.set({ v: 1, tiles: [{ id: 'clock', script: 'x' }] }),
      { message: 'Invalid layout' },
    );
    assert.throws(() => store.takeIn({ v: 1, tiles: 'all' }), {
      message: 'Invalid layout',
    });
    assert.deepEqual(store.get(), layout('clock'));
  });

  test('one taken back from the folder is written at once', async () => {
    const store = new HomeLayoutStore(file);
    store.takeIn(layout('mine'));
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), layout('mine'));
  });

  test('a file changed by hand that isn’t a layout is as none', async () => {
    const store = new HomeLayoutStore(file);
    store.set({ v: 1, tiles: [{ id: 'clock' }] });
    store.flush();
    await writeFile(file, JSON.stringify({ v: 1, tiles: [{ id: 'A B' }] }));
    assert.equal(new HomeLayoutStore(file).get(), null);
  });

  test('cleared, nothing of it is left behind', async () => {
    const store = new HomeLayoutStore(file);
    store.set(layout('clock'));
    store.clear();
    assert.equal(store.get(), null);
    assert.equal(
      await stat(file).then(
        () => true,
        () => false,
      ),
      false,
    );
    assert.equal(new HomeLayoutStore(file).get(), null);
  });
});

describe('as methods', () => {
  const context = (
    principal: Principal,
    held: ReadonlySet<Scope> = scopesFor(principal),
  ): CallContext => ({
    principal,
    scopes: held,
    owner:
      principal.kind === 'app' ? localOwner(1) : ownerKey('c1', principal.kind),
    signal: new AbortController().signal,
    audit: () => {},
  });
  const app = context({ kind: 'app' });
  // Handed every scope by mistake: the registry must still refuse what a
  // grant may never hold.
  const grant = context(
    { kind: 'grant', grant: 'g1', name: 'An AI App' },
    new Set(scopes),
  );
  const launcher = context({ kind: 'launcher' }, new Set(scopes));

  const made = () => {
    const store = new HomeLayoutStore(file);
    const methods = new Registry({ hidden: [] });
    for (const method of homeLayoutMethods({ homeLayout: store })) {
      methods.add(method);
    }
    return { store, methods };
  };

  test('the app passes its layout on and reads it back', async () => {
    const { store, methods } = made();
    const read = await methods.call('homeLayout.get', app, undefined);
    assert.deepEqual(read, { result: null });
    const set = await methods.call('homeLayout.set', app, {
      layout: layout('clock'),
    });
    assert.deepEqual(set, { result: layout('clock') });
    assert.deepEqual(store.get(), layout('clock'));
    assert.deepEqual(await methods.call('homeLayout.get', app, {}), {
      result: layout('clock'),
    });
  });

  test('a layout that isn’t one, or more beside it, is refused', async () => {
    const { store, methods } = made();
    for (const params of [
      undefined,
      { layout: { v: 1, tiles: [{ id: 'clock', size: 'huge' }] } },
      { layout: layout('clock'), also: true },
      [layout('clock')],
    ]) {
      const outcome = await methods.call('homeLayout.set', app, params);
      assert.ok('error' in outcome, JSON.stringify(params));
      assert.equal(
        (outcome.error as { code: number }).code,
        errorCodes.badParams,
      );
    }
    const extra = await methods.call('homeLayout.get', app, { more: 1 });
    assert.ok('error' in extra);
    assert.equal(store.get(), null);
  });

  test('neither an AI app nor anything but the app reaches it', async () => {
    const { store, methods } = made();
    for (const caller of [grant, launcher]) {
      for (const [name, params] of [
        ['homeLayout.get', undefined],
        ['homeLayout.set', { layout: layout('clock') }],
      ] as const) {
        const outcome = await methods.call(name, caller, params);
        assert.ok('error' in outcome, name);
        assert.equal(
          (outcome.error as { code: number }).code,
          errorCodes.forbidden,
          name,
        );
      }
    }
    assert.equal(store.get(), null);
  });
});
