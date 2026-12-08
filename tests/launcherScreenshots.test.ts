// SPDX-License-Identifier: GPL-3.0-or-later
// Screenshot Finder through the launcher's test server: the whole core over
// its fixtures, asked through its own method table as a launcher asks it.
// Off, its commands are refused; turned on in the settings, its command
// opens a grid of the fixture captures, whose thumbnails come by key, and
// ↵ on a cell has the screen open that file; turned off again, nothing of
// them is left.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { connectionOf, ownerKey } from '../shared/core/owner';
import { type Principal, scopesFor } from '../shared/core/principal';
import type { Acted, Effect } from '../shared/launcher/effects';
import { MORE_CAPTURES_ID } from '../shared/launcher/screenshotFinder';
import type {
  ActionDescriptor,
  LauncherSettingsState,
  RunResult,
} from '../shared/launcher/types';
import type { GridSection, GridView } from '../shared/launcher/views';
import type { CallContext } from '../src/api/method';
import {
  LAUNCHER_WORLD,
  startLauncherTestServer,
  type TestServer,
} from '../src/launcher/testServer';

let home = '';
const cleanups: (() => unknown)[] = [];

before(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-ls-')));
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
 *  methods with the checks a call from the socket gets, and keeps the
 *  effects it is asked to carry out. */
function screenOf(
  server: TestServer,
  principal: Principal,
  name: string,
  asked: readonly string[] = [],
) {
  const { core } = server;
  const ctx: CallContext = {
    principal,
    scopes: scopesFor(principal, asked),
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
      void call('launcher.carriedOut', { id: asked.id, ok: true }).catch(
        () => {},
      );
    }
  });
  cleanups.push(() => {
    stop();
    core.forgetConnection(name);
  });
  return { call, effects };
}

const run = (itemId: string, action: string, toolId?: string) => ({
  itemId,
  action,
  query: '',
  ...(toolId && { toolId }),
});

/** A launcher's screen, attached and showing. */
async function shown(name: string) {
  const server = await served();
  const screen = screenOf(server, { kind: 'launcher' }, name);
  await screen.call('launcher.attach');
  await screen.call('launcher.context', {
    visible: true,
    canPaste: true,
    pasteReady: true,
  });
  await screen.call('launcher.shown');
  const set = (screenshotFinder: boolean) =>
    screen.call<LauncherSettingsState>('launcher.settings.set', {
      screenshotFinder,
    });
  const open = async () => {
    const pushed = await screen.call<Acted<RunResult>>(
      'launcher.run',
      run('command:screenshot-finder', 'run'),
    );
    assert.equal(pushed.value.kind, 'push');
    const { viewId, view } = pushed.value as Extract<
      RunResult,
      { kind: 'push' }
    >;
    return { viewId, view: view as GridView };
  };
  return { ...screen, server, set, open };
}

const cells = (sections: GridSection[]) =>
  sections.flatMap((section) => section.cells);
const names = LAUNCHER_WORLD.captures.map(({ path: file }) =>
  path.basename(file),
);

describe(
  'Screenshot Finder, as a launcher asks for it',
  { timeout: 120_000 },
  () => {
    test('off as it starts, its commands are refused and nothing is listed', async () => {
      const { call } = await shown('s-off');
      const state = await call<LauncherSettingsState>('launcher.settings.get');
      assert.equal(state.screenshotFinder, false);
      assert.deepEqual(state.screenshots, {
        pictures: 0,
        recordings: 0,
        waiting: 0,
        failed: 0,
      });
      await assert.rejects(
        call('launcher.run', run('command:screenshot-finder', 'run')),
        /Screenshot Finder is off/,
      );
      await assert.rejects(
        call('launcher.run', run('command:clear-out-screenshots', 'run')),
        /Screenshot Finder is off/,
      );
      await assert.rejects(call('launcher.run', run('capture:1', 'open')));
      await assert.rejects(
        call('launcher.settings.set', { screenshotFinder: 'yes' }),
      );
    });

    test('turned on, its command opens a grid of the captures, newest first', async () => {
      const { call, set, open } = await shown('s-grid');
      const state = await set(true);
      assert.equal(state.screenshotFinder, true);
      assert.equal(state.screenshots.pictures, 2);
      assert.equal(state.screenshots.recordings, 1);

      const { viewId, view } = await open();
      assert.equal(view.type, 'grid');
      assert.equal(view.search, 'main');
      assert.deepEqual(view.keys[0], {
        keys: ['↵'],
        action: 'open',
        label: 'Open',
      });
      const all = cells(view.sections);
      assert.deepEqual(
        all.map(({ title }) => title),
        [names[0], names[2], names[1]],
      );
      // Where they are is never in the view.
      assert.ok(!JSON.stringify(view).includes('Desktop'));

      const recordings = await call<GridSection[]>('launcher.gridSearch', {
        viewId,
        query: '',
        filter: 'recording',
      });
      assert.deepEqual(
        cells(recordings).map(({ title }) => title),
        [names[2]],
      );
      const found = await call<GridSection[]>('launcher.gridSearch', {
        viewId,
        query: '14.05',
      });
      assert.deepEqual(
        cells(found).map(({ title }) => title),
        [names[1]],
      );
      await assert.rejects(
        call('launcher.gridSearch', { viewId, query: '', filter: 'none' }),
      );

      // Thumbnails come by key, and only for cells that were listed.
      const keys = all.map((cell) => cell.icon?.key ?? '');
      const pictures = await call<Record<string, string>>('launcher.icons', {
        keys: [...keys, 'capture-picture:999.0'],
      });
      assert.deepEqual(Object.keys(pictures).sort(), [...keys].sort());
      for (const picture of Object.values(pictures)) {
        assert.ok(picture.startsWith('data:image/png;base64,'));
      }

      const [first] = all;
      const actions = await call<ActionDescriptor[]>('launcher.actions', {
        itemId: first.id,
      });
      assert.deepEqual(
        actions.map(({ id, shortcut }) => [id, shortcut]),
        [
          ['open', '↵'],
          ['reveal', '⌘↵'],
          ['quick-look', '⌘Y'],
          ['copy-file', '⌘C'],
        ],
      );

      const done = await call<Acted<RunResult>>(
        'launcher.run',
        run(first.id, 'open'),
      );
      assert.deepEqual(done.value, { kind: 'done', hide: true });
      // What the screen is to do comes back with the answer, in order.
      assert.deepEqual(
        done.effects.map((effect) => effect.kind),
        ['hide', 'open'],
      );
      const opened = done.effects[1];
      assert.ok(opened.kind === 'open' && 'path' in opened);
      assert.equal(path.basename(opened.path), names[0]);

      // Dragged out as its file; anything else as nothing.
      const dragged = [
        await call<Acted<void>>('launcher.dragOut', { id: first.id }),
        await call<Acted<void>>('launcher.dragOut', { id: 'capture:999' }),
      ].map(({ effects: [effect] }) =>
        effect.kind === 'dragOut'
          ? effect.files.map((file) => path.basename(file))
          : null,
      );
      assert.deepEqual(dragged, [[names[0]], []]);

      // What isn't offered is refused: the Trash, a tool there isn't, and a
      // cell that was never listed.
      await assert.rejects(call('launcher.run', run(first.id, 'trash')));
      await assert.rejects(
        call('launcher.run', run(first.id, 'open-in-tool', 'compress-images')),
      );
      await assert.rejects(call('launcher.run', run('capture:999', 'open')));
      await assert.rejects(call('launcher.run', run(MORE_CAPTURES_ID, 'open')));
    });

    test('turned off, nothing of the captures is left, and on again they are found afresh', async () => {
      const { call, set, open } = await shown('s-toggle');
      await set(true);
      const { view } = await open();
      const [first] = cells(view.sections);
      const key = first.icon?.key ?? '';

      const off = await set(false);
      assert.equal(off.screenshotFinder, false);
      assert.deepEqual(off.screenshots, {
        pictures: 0,
        recordings: 0,
        waiting: 0,
        failed: 0,
      });
      await assert.rejects(
        call('launcher.run', run('command:screenshot-finder', 'run')),
        /Screenshot Finder is off/,
      );
      await assert.rejects(call('launcher.run', run(first.id, 'open')));
      assert.deepEqual(
        await call<Record<string, string>>('launcher.icons', { keys: [key] }),
        {},
      );

      const on = await set(true);
      assert.equal(on.screenshots.pictures + on.screenshots.recordings, 3);
      assert.equal(cells((await open()).view.sections).length, 3);
    });

    test('a client with a grant can’t reach it', async () => {
      const server = await served();
      const launcher = screenOf(server, { kind: 'launcher' }, 's-owner');
      await launcher.call('launcher.attach');
      await launcher.call('launcher.settings.set', { screenshotFinder: true });
      // It asks for everything, and holds only what a grant may.
      const grant = screenOf(
        server,
        { kind: 'grant', grant: 'g1', name: 'An AI App' },
        's-grant',
        ['launcher', 'settings', 'catalog.read', 'tools.run', 'jobs.read'],
      );
      await assert.rejects(
        grant.call('launcher.run', run('command:screenshot-finder', 'run')),
      );
      await assert.rejects(
        grant.call('launcher.settings.set', { screenshotFinder: false }),
      );
      await assert.rejects(grant.call('launcher.icons', { keys: [] }));
    });
  },
);
