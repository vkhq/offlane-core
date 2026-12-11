// SPDX-License-Identifier: GPL-3.0-or-later
// What is counted of the launcher's use, through the launcher's test
// server: the whole core over its fixtures, asked through its own method
// table as each launcher asks it. One scripted session (show, type, list a
// row's actions, run an app, a file, a quicklink, commands and a settings
// pane, open views, hide) is gone through twice, once as the desktop app's
// launcher and once as the native one, and what is counted must be the
// same, apart from which launcher it was.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { ownerKey, connectionOf } from '../shared/core/owner';
import { type Principal, scopesFor } from '../shared/core/principal';
import type { Acted } from '../shared/launcher/effects';
import { settingItems } from '../shared/launcher/settingsPanes';
import type {
  ResultsChunk,
  RunResult,
  SearchResponse,
} from '../shared/launcher/types';
import { check } from '../shared/usage/check';
import type { CallContext } from '../src/api/method';
import {
  LAUNCHER_WORLD,
  startLauncherTestServer,
  type TestServer,
} from '../src/launcher/testServer';

let home = '';
const cleanups: (() => unknown)[] = [];

before(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-lu-')));
});
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await rm(home, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
});

type Counted = { name: string; params: Record<string, unknown>; face: string };

let made = 0;

/** A server whose launcher counts into a list. */
async function served(): Promise<{ server: TestServer; counted: Counted[] }> {
  const counted: Counted[] = [];
  const server = await startLauncherTestServer({
    socket: path.join(home, `s${(made += 1)}.sock`),
    env: { OFFLANE_DEV_SECRET: randomBytes(32).toString('hex') },
    tmpdir: home,
    usage: {
      record: (name, params, from) => {
        counted.push({ name, params: { ...params }, face: from.face });
      },
      panel: () => {},
    },
  });
  cleanups.push(() => server.stop());
  return { server, counted };
}

/**
 * A launcher's screen on a connection of its own, held by `principal`: it
 * calls the core's methods with the same checks as a call from the socket,
 * and answers what the core asks of its screen (a hotkey, effects to carry
 * out) as a launcher would.
 */
function screenOf(server: TestServer, principal: Principal, name: string) {
  const { core } = server;
  const ctx: CallContext = {
    principal,
    scopes: scopesFor(principal),
    owner: ownerKey(name, 0),
    signal: new AbortController().signal,
    audit: () => {},
  };
  const call = async <R>(method: string, params?: unknown): Promise<R> => {
    const outcome = await core.registry.call(method, ctx, params);
    if ('error' in outcome) throw new Error(outcome.error.message);
    return outcome.result as R;
  };
  const files: ResultsChunk[] = [];
  const stop = core.hub.on(({ topic, data, owner }) => {
    if (!owner || connectionOf(owner) !== name) return;
    if (topic === 'launcher:results') files.push(data as ResultsChunk);
    if (topic !== 'launcher:screen') return;
    const asked = data as { request: string; id?: string };
    if (asked.request === 'holdHotkey' || asked.request === 'registerHotkey') {
      void call('launcher.hotkeyResult', { id: asked.id, ok: true }).catch(
        () => {},
      );
    }
    if (asked.request === 'effects') {
      void call('launcher.carriedOut', { id: asked.id, ok: true }).catch(
        () => {},
      );
    }
  });
  cleanups.push(() => {
    stop();
    core.forgetConnection(name);
  });
  return { call, files };
}

const until = async (ready: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error('Waited too long.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const run = (itemId: string, action: string, query = '') => ({
  itemId,
  action,
  query,
});

/** The session, as either launcher goes through it. */
async function session(server: TestServer, principal: Principal) {
  const { call, files } = screenOf(server, principal, `c-${principal.kind}`);
  await call('launcher.attach');
  await call('launcher.context', { visible: true, firstPaint: true });
  await call('launcher.shown');

  // Typing: apps found, and the search kept for ↑.
  const apps = await call<SearchResponse>('launcher.search', {
    requestId: 1,
    query: 'saf',
  });
  await call('launcher.searched', { text: 'saf' });
  const safari = apps.items.find(({ item }) => item.title === 'Safari');
  assert.ok(safari);
  const app = safari.item.id;
  assert.ok(app.startsWith('app:'));

  // ⌘K on the app's row, and its filter typed.
  await call('launcher.actions', { itemId: app });
  await call('launcher.actions', { itemId: app, filter: 'o' });
  await call('launcher.actions', { itemId: app, filter: 'op' });
  await call<Acted<RunResult>>('launcher.run', run(app, 'open', 'saf'));

  // A file, found in the files view a little later than the apps.
  await call('launcher.search', { requestId: 2, query: 'f holiday plans' });
  await until(() => files.some((chunk) => chunk.requestId === 2 && chunk.done));
  const found = files
    .filter((chunk) => chunk.requestId === 2)
    .at(-1)
    ?.items.find(({ item }) => item.title === 'Holiday Plans.txt');
  assert.ok(found);
  assert.ok(found.item.id.startsWith('file:'));
  await call('launcher.run', run(found.item.id, 'open', 'f holiday plans'));

  // A quicklink the person made.
  const alias = LAUNCHER_WORLD.quicklinks[0].alias;
  const links = await call<{ quicklinks: { id: string; alias?: string }[] }>(
    'launcher.state',
  );
  const link = links.quicklinks.find((one) =>
    JSON.stringify(one).includes(alias),
  );
  assert.ok(link, 'the fixture quicklink is listed');
  const linkId = link.id.startsWith('quicklink:')
    ? link.id
    : `quicklink:${link.id}`;
  await call('launcher.search', { requestId: 3, query: alias });
  await call('launcher.run', {
    ...run(linkId, 'open', `${alias} private words`),
    args: { query: 'private words' },
  });

  // Commands: two that open a counted view, searched within; one that
  // opens a form; one whose alias is set, which runs nothing.
  const clips = await call<Acted<RunResult>>(
    'launcher.run',
    run('command:clipboard-history', 'run', 'clip'),
  );
  assert.equal(clips.value.kind, 'push');
  await call('launcher.run', run('command:calc-history', 'run'));
  await call('launcher.run', run('command:create-quicklink', 'run'));
  await call('launcher.actions', { itemId: 'command:timers' });
  await call('launcher.run', run('command:timers', 'set-alias'));

  // One of macOS's settings panes.
  await call('launcher.run', run(settingItems[0].id, 'open', 'sett'));

  // Refused: an app the core never listed.
  await assert.rejects(call('launcher.run', run('app:/bin/sh', 'open')));
  await assert.rejects(call('launcher.actions', { itemId: 'app:/bin/sh' }));

  await call('launcher.hidden');
  return { app, file: found.item.id, linkId };
}

describe('what is counted of the launcher’s use', { timeout: 120_000 }, () => {
  test('one session gives the same events from either launcher, apart from which it was', async () => {
    const classic = await served();
    const native = await served();
    // Putting the fixtures in place ran commands with no screen attached:
    // none of that is anyone's use.
    assert.deepEqual(classic.counted, []);
    assert.deepEqual(native.counted, []);

    const seenClassic = await session(classic.server, { kind: 'app' });
    const seenNative = await session(native.server, { kind: 'launcher' });

    const pane = settingItems[0].id;
    const expected = [
      ['launcher_shown', { via: 'hotkey' }],
      ['launcher_actions_opened', { item_kind: 'app' }],
      ['launcher_item_run', { item_kind: 'app' }],
      ['launcher_item_run', { item_kind: 'file' }],
      ['launcher_item_run', { item_kind: 'quicklink' }],
      [
        'launcher_item_run',
        { item_kind: 'command', item_id: 'command:clipboard-history' },
      ],
      ['launcher_view_opened', { view: 'clipboard-history' }],
      [
        'launcher_item_run',
        { item_kind: 'command', item_id: 'command:calc-history' },
      ],
      ['launcher_view_opened', { view: 'calc-history' }],
      [
        'launcher_item_run',
        { item_kind: 'command', item_id: 'command:create-quicklink' },
      ],
      ['launcher_actions_opened', { item_kind: 'command' }],
      ['launcher_item_run', { item_kind: 'setting', item_id: pane }],
    ];
    const plain = (counted: Counted[]) =>
      counted.map(({ name, params }) => [name, params]);
    assert.deepEqual(plain(classic.counted), expected);
    assert.deepEqual(plain(native.counted), plain(classic.counted));

    assert.ok(classic.counted.every(({ face }) => face === 'classic'));
    assert.ok(native.counted.every(({ face }) => face === 'native'));

    // Each is as the catalogue has it, so none would be dropped, and none
    // holds anything of the session's own: a path, a name, what was typed.
    for (const { counted, seen, server } of [
      { ...classic, seen: seenClassic },
      { ...native, seen: seenNative },
    ]) {
      for (const { name, params } of counted) {
        assert.ok(check({ name, params }), name);
      }
      const text = JSON.stringify(counted);
      for (const own of [
        seen.app,
        seen.file,
        seen.linkId,
        server.home,
        'Safari',
        'Holiday',
        'saf',
        'private',
        LAUNCHER_WORLD.quicklinks[0].alias,
        '/',
      ]) {
        assert.equal(text.includes(own), false, own);
      }
    }
  });

  test('typing counts nothing', async () => {
    const { server, counted } = await served();
    const { call } = screenOf(server, { kind: 'launcher' }, 'c-typing');
    await call('launcher.attach');
    await call('launcher.shown');
    const opened = await call<Acted<RunResult>>(
      'launcher.run',
      run('command:search-snippets', 'run'),
    );
    assert.equal(opened.value.kind, 'push');
    const viewId = (opened.value as Extract<RunResult, { kind: 'push' }>)
      .viewId;
    const before = counted.length;
    let typed = '';
    for (const letter of 'my secret words') {
      typed += letter;
      await call('launcher.search', { requestId: typed.length, query: typed });
      await call('launcher.native.search', {
        text: typed,
        seq: 100 + typed.length,
      });
      await call('launcher.viewSearch', { viewId, query: typed });
      await call('launcher.searched', { text: typed });
    }
    await call('launcher.cancel');
    assert.equal(counted.length, before);
    assert.equal(JSON.stringify(counted).includes('secret'), false);
  });
});
