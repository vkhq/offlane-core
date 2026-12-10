// SPDX-License-Identifier: GPL-3.0-or-later
// A page of the main window the launcher opens: the app's own screen opens
// it as an effect, as it always has, and the app isn't told; any other
// screen, or none, is asked for nothing, and the page goes to the app
// itself (`app:open`), which is started for it if it isn't running. Which
// screen counts is the one the call's effects go to, so a call from the
// app's own screen gets its effect while another has attached since.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { AppOpenRequest } from '../../../shared/core/topics';
import type { Effect } from '../../../shared/launcher/effects';
import type { LauncherSettingsState } from '../../../shared/launcher/types';
import { pageToApp } from '../../../src/compose';
import { openInMainWindow } from '../../../src/launcher/actions';
import { Effects } from '../../../src/launcher/effects';
import { LauncherScreens } from '../../../src/launcher/screen';
import { AppOpener } from '../../../src/lifecycle/reopen';

function wired({ follows = true } = {}) {
  const screens = new LauncherScreens({
    emit: () => {},
    joined: () => {},
    hidden: () => {},
    dropViews: () => {},
    menu: (hotkey) => ({
      hotkey,
      outputs: [],
      downloads: [],
      timers: [],
      clipboard: 'off',
      nextTimer: null,
    }),
    settings: () => ({ enabled: true }) as LauncherSettingsState,
    log: () => {},
    info: () => {},
  });
  let following = follows;
  const told: AppOpenRequest[] = [];
  const starts: number[] = [];
  const opener = new AppOpener({
    appFollows: () => following,
    tell: (request) => void told.push(request),
    startApp: () => void starts.push(1),
    mayStart: true,
    now: () => 0,
    log: () => {},
  });
  const carried: Effect[][] = [];
  const fx = new Effects(async (list) => {
    carried.push([...list]);
    return true;
  });
  const deps = {
    fx,
    cameFrom: () => 'Safari',
    pageToApp: pageToApp(screens, (request) => opener.page(request)),
  };
  /** Opens History as a call made on `connection` would. */
  const open = (connection: string) =>
    screens.runFor(connection, () =>
      fx.collect(() => openInMainWindow('/history', deps)),
    );
  return {
    screens,
    opener,
    told,
    starts,
    open,
    follow: () => {
      following = true;
      opener.followed();
    },
  };
}

const history = { path: '/history', from: 'Safari' };
const done = { kind: 'done', hide: true };

describe('a page the launcher opens', () => {
  test('on the app’s own screen, is its effect, and the app isn’t told', async () => {
    const w = wired();
    w.screens.attachConnection('app', 'classic');
    const acted = await w.open('app');
    assert.deepEqual(acted.effects, [{ kind: 'openPage', request: history }]);
    assert.deepEqual(acted.value, done);
    assert.deepEqual(w.told, []);
  });

  test('on the native screen, goes to the app, with no effect, and the panel hides', async () => {
    const w = wired();
    w.screens.attachConnection('native', 'native');
    const acted = await w.open('native');
    assert.deepEqual(acted.effects, []);
    assert.deepEqual(acted.value, done);
    assert.deepEqual(w.told, [{ kind: 'page', request: history }]);
  });

  test('with no screen, goes to the app', async () => {
    const w = wired();
    const acted = await w.open('nobody');
    assert.deepEqual(acted.effects, []);
    assert.deepEqual(w.told, [{ kind: 'page', request: history }]);
  });

  test('from the app’s own screen after the native one attached, is still its effect', async () => {
    const w = wired();
    w.screens.attachConnection('app', 'classic');
    w.screens.attachConnection('native', 'native');
    const acted = await w.open('app');
    assert.deepEqual(acted.effects, [{ kind: 'openPage', request: history }]);
    assert.deepEqual(w.told, []);
    // Once the app stands down for the native screen, its calls are no
    // screen's, and the native one couldn't open the page.
    w.screens.detachConnection('app');
    const after = await w.open('app');
    assert.deepEqual(after.effects, []);
    assert.deepEqual(w.told, [{ kind: 'page', request: history }]);
  });

  test('with the app not running, is kept, the app is started, and it is told once it follows', async () => {
    const w = wired({ follows: false });
    w.screens.attachConnection('native', 'native');
    const acted = await w.open('native');
    assert.deepEqual(acted.effects, []);
    assert.deepEqual(acted.value, done);
    assert.equal(w.starts.length, 1);
    assert.deepEqual(w.told, []);
    w.follow();
    assert.deepEqual(w.told, [{ kind: 'page', request: history }]);
  });

  test('once the core is stopping, is dropped, and no effect is added', async () => {
    const w = wired({ follows: false });
    w.screens.attachConnection('native', 'native');
    w.opener.stop();
    const acted = await w.open('native');
    assert.deepEqual(acted.effects, []);
    assert.deepEqual(acted.value, done);
    assert.deepEqual(w.starts, []);
    w.follow();
    assert.deepEqual(w.told, []);
  });

  test('with no way to reach the app, is always the screen’s effect', () => {
    const w = wired();
    assert.equal(pageToApp(w.screens, undefined), undefined);
  });
});
