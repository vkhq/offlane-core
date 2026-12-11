// SPDX-License-Identifier: GPL-3.0-or-later
// Character Finder through the launcher's test server: the whole core over
// its fixtures, asked through its own method table as a launcher asks it.
// The command opens a grid, typing searches it, and ↵ on a cell has the
// screen paste that character, or copy it where it couldn't be pasted.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { connectionOf, ownerKey } from '../shared/core/owner';
import { type Principal, scopesFor } from '../shared/core/principal';
import { characterItemId } from '../shared/launcher/characters/view';
import type { Acted, Effect } from '../shared/launcher/effects';
import type { ActionDescriptor, RunResult } from '../shared/launcher/types';
import type { GridSection, GridView } from '../shared/launcher/views';
import type { CallContext } from '../src/api/method';
import {
  startLauncherTestServer,
  type TestServer,
} from '../src/launcher/testServer';

let home = '';
const cleanups: (() => unknown)[] = [];

before(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-lg-')));
});
after(async () => {
  // Every server is stopped even if one fails to, then the first failure
  // is given: one left running would keep this process from ending.
  const failures: unknown[] = [];
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  await rm(home, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
  if (failures.length > 0) throw failures[0];
});

let made = 0;

async function served(): Promise<TestServer> {
  const server = await startLauncherTestServer({
    socket: path.join(home, `s${(made += 1)}.sock`),
    env: { OFFLANE_DEV_SECRET: randomBytes(32).toString('hex') },
    tmpdir: home,
  });
  cleanups.push(() => server.stop());
  return server;
}

/** A launcher's screen on a connection of its own: it calls the core's
 *  methods with the checks a call from the socket gets, keeps the effects
 *  it is asked to carry out, and answers each as `pastes` says. */
function screenOf(
  server: TestServer,
  principal: Principal,
  name: string,
  pastes = true,
) {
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
  const effects: Effect[] = [];
  const stop = core.hub.on(({ topic, data, owner }) => {
    if (!owner || connectionOf(owner) !== name) return;
    if (topic !== 'launcher:screen') return;
    const asked = data as { request: string; id?: string; effects?: Effect[] };
    if (asked.request === 'holdHotkey' || asked.request === 'registerHotkey') {
      void call('launcher.hotkeyResult', { id: asked.id, ok: true }).catch(
        () => {},
      );
    }
    if (asked.request === 'effects') {
      effects.push(...(asked.effects ?? []));
      const paste = asked.effects?.some(({ kind }) => kind === 'paste');
      void call('launcher.carriedOut', {
        id: asked.id,
        ok: paste ? pastes : true,
      }).catch(() => {});
    }
  });
  cleanups.push(() => {
    stop();
    core.forgetConnection(name);
  });
  return { call, effects };
}

const run = (itemId: string, action: string) => ({ itemId, action, query: '' });

/** Shows the launcher on a screen that can paste, and opens the grid. */
async function opened(name: string, pastes = true) {
  const server = await served();
  const screen = screenOf(server, { kind: 'launcher' }, name, pastes);
  await screen.call('launcher.attach');
  await screen.call('launcher.context', {
    visible: true,
    canPaste: true,
    pasteReady: true,
  });
  await screen.call('launcher.shown');
  const pushed = await screen.call<Acted<RunResult>>(
    'launcher.run',
    run('command:character-finder', 'run'),
  );
  assert.equal(pushed.value.kind, 'push');
  const { viewId, view } = pushed.value as Extract<RunResult, { kind: 'push' }>;
  return { ...screen, server, viewId, view: view as GridView };
}

const THUMB = '👍';

describe(
  'Character Finder, as a launcher asks for it',
  { timeout: 120_000 },
  () => {
    test('its command opens a grid, typing searches it, and ↵ pastes the cell', async () => {
      const { call, effects, viewId, view } = await opened('c-grid');
      assert.equal(view.type, 'grid');
      assert.equal(view.search, 'main');
      assert.deepEqual(view.keys[0], {
        keys: ['↵'],
        action: 'paste-character',
        label: 'Paste',
      });
      assert.ok(view.sections.length > 1);

      const found = await call<GridSection[]>('launcher.gridSearch', {
        viewId,
        query: 'thumbs up',
      });
      const cell = found[0].cells.find(({ glyph }) => glyph === THUMB);
      assert.ok(cell);

      const actions = await call<ActionDescriptor[]>('launcher.actions', {
        itemId: cell.id,
      });
      assert.deepEqual(
        actions.slice(0, 2).map(({ id, shortcut }) => [id, shortcut]),
        [
          ['paste-character', '↵'],
          ['copy-character', '⌘C'],
        ],
      );

      const done = await call<Acted<RunResult>>(
        'launcher.run',
        run(cell.id, 'paste-character'),
      );
      assert.deepEqual(done.value, { kind: 'done', hide: true });
      const paste = effects.find(({ kind }) => kind === 'paste');
      assert.deepEqual(paste, { kind: 'paste', content: { text: THUMB } });
      assert.equal(
        effects.some(({ kind }) => kind === 'copy'),
        false,
      );
      // Out of the way before anything is pasted.
      assert.ok(
        effects.findIndex(({ kind }) => kind === 'hide') <
          effects.findIndex(({ kind }) => kind === 'paste'),
      );
    });

    test('what was used is first the next time, and a group is shown alone', async () => {
      const { call, viewId } = await opened('c-lately');
      await call('launcher.run', run(characterItemId('€'), 'copy-character'));
      const browsed = await call<GridSection[]>('launcher.gridSearch', {
        viewId,
        query: '',
      });
      assert.equal(browsed[0].title, 'Used Lately');
      assert.deepEqual(
        browsed[0].cells.map(({ glyph }) => glyph),
        ['€'],
      );
      const group = await call<GridSection[]>('launcher.gridSearch', {
        viewId,
        query: '',
        filter: '0',
      });
      assert.equal(group.length, 1);
      await assert.rejects(
        call('launcher.gridSearch', { viewId, query: '', filter: 'none' }),
      );
    });

    test('where the app in front won’t take it, the character is copied', async () => {
      const { call, effects } = await opened('c-refused', false);
      await call(
        'launcher.run',
        run(characterItemId(THUMB), 'paste-character'),
      );
      const kinds = effects.map(({ kind }) => kind);
      assert.ok(kinds.includes('paste'));
      assert.deepEqual(
        effects.find(({ kind }) => kind === 'copy'),
        { kind: 'copy', text: THUMB },
      );
      assert.ok(kinds.indexOf('paste') < kinds.indexOf('copy'));
    });

    test('a cell is refused before the grid is opened, and once it has gone', async () => {
      const server = await served();
      const { call } = screenOf(server, { kind: 'launcher' }, 'c-closed');
      await call('launcher.attach');
      await call('launcher.shown');
      const cell = run(characterItemId(THUMB), 'copy-character');
      await assert.rejects(call('launcher.run', cell));
      await assert.rejects(call('launcher.actions', { itemId: cell.itemId }));
      const pushed = await call<Acted<RunResult>>(
        'launcher.run',
        run('command:character-finder', 'run'),
      );
      const { viewId } = pushed.value as Extract<RunResult, { kind: 'push' }>;
      await call('launcher.actions', { itemId: cell.itemId });
      await call('launcher.hidden');
      await call('launcher.shown');
      await assert.rejects(call('launcher.run', cell));
      await assert.rejects(call('launcher.gridSearch', { viewId, query: '' }));
    });

    test('an AI app is never given the grid', async () => {
      const server = await served();
      const { call } = screenOf(
        server,
        { kind: 'grant', grant: 'g1', name: 'An AI App' },
        'c-grant',
      );
      await assert.rejects(
        call('launcher.gridSearch', { viewId: 'v1', query: '' }),
      );
    });
  },
);
