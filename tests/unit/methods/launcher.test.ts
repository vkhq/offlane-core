import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addLauncherMethods,
  type LauncherMethodsService,
  launcherMethods,
} from '../../../src/methods/launcher';
import { LauncherScreens } from '../../../src/launcher/screen';
import { errorCodes } from '../../../shared/core/errors';
import {
  launcherMethodNames,
  type LauncherScreenRequest,
} from '../../../shared/core/launcherApi';
import { connectionOf, localOwner, ownerKey } from '../../../shared/core/owner';
import type { LauncherSettingsState } from '../../../shared/launcher/types';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import {
  grantableScopes,
  type Scope,
  scopes,
} from '../../../shared/core/scopes';
import { fakeLauncherService } from './launcherFake';

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  // The app on a connection of its own, as the launcher's screen comes.
  owner:
    principal.kind === 'app'
      ? ownerKey('app1', 1)
      : ownerKey('c1', principal.kind),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context({ kind: 'app' });
const grantPrincipal: Principal = {
  kind: 'grant',
  grant: 'g1',
  name: 'An AI App',
};

function made() {
  const fake = fakeLauncherService();
  const registry = new Registry({ hidden: ['/Users/someone'] });
  addLauncherMethods(registry, {
    service: fake.service,
    screens: fake.screens,
  });
  return { registry, ...fake };
}

/** Params each method accepts, for calling every one. */
const goodParams: Record<string, unknown> = {
  'launcher.search': { requestId: 1, query: 'comp' },
  'launcher.native.search': { text: 'comp', seq: 1 },
  'launcher.searched': { text: 'comp' },
  'launcher.actions': { itemId: 'tool:compress-video' },
  'launcher.run': { itemId: 'tool:compress-video', action: 'open', query: '' },
  'launcher.deepLink': { url: 'offlane://run/tool:compress-video' },
  'launcher.icons': { keys: ['a'] },
  'launcher.viewSearch': { viewId: 'v1', query: '' },
  'launcher.gridSearch': { viewId: 'v1', query: '', filter: 'all' },
  'launcher.resolveForm': { viewId: 'v1', text: 'x' },
  'launcher.submitForm': { viewId: 'v1', values: { name: 'x' } },
  'launcher.formTool': { viewId: 'v1', tool: 'paste' },
  'launcher.hold': { ids: ['file:/Users/someone/a.mp4'] },
  'launcher.holdFiles': { paths: ['/Users/someone/a.mp4'], add: false },
  'launcher.holdLink': { url: 'https://example.com/' },
  'launcher.release': {},
  'launcher.dragOut': { id: 'run:1' },
  'launcher.saveTargets': { row: 'held:h1:compress-video' },
  'launcher.typed': { requestId: 1, text: '720p' },
  'launcher.jobAction': { id: 'r1', action: 'cancel' },
  'launcher.menu': { hotkey: 'Alt+Space' },
  'launcher.gaugeMenu': { id: 'cpu' },
  'launcher.activity.watch': { on: true },
  'launcher.activity.history': { after: 60_000, limit: 100 },
  'launcher.setBrightness': {
    id: '0A1B2C3D-4E5F-6071-8293-A4B5C6D7E8F9',
    brightness: 50,
  },
  'launcher.settings.set': { enabled: true },
  'launcher.bindings.remove': { itemId: 'tool:compress-video' },
  'launcher.keys.get': { from: 200 },
  'launcher.keys.set': {
    itemId: 'tool:compress-video',
    alias: 'cv',
    hotkey: null,
  },
  'launcher.pins.remove': { id: 'tool:compress-video' },
  'launcher.excludedApps.remove': { bundleId: 'com.example.app' },
  'launcher.lastWindowApps.remove': { bundleId: 'com.example.app' },
  'launcher.fileIndex.removeFolder': { folder: '/Volumes/Archive' },
  'launcher.permissions.request': { name: 'accessibility' },
  'launcher.walkthrough.next': { from: 'hotkey' },
  'launcher.schemes.save': { scheme: { name: 'Mine' } },
  'launcher.schemes.delete': { id: 'custom-1' },
  'launcher.schemes.import': { text: '{}' },
  'launcher.schemes.switch': { id: 'midnight' },
  'launcher.cancelTimer': { id: 't1' },
  'launcher.readAloud': { text: 'Hello there' },
  'launcher.holdHistory': { on: true },
  'launcher.hotkeyResult': { id: '1', ok: true },
  'launcher.hotkeyPressed': { accelerator: 'Alt+Space' },
  'launcher.overlayPressed': { id: 'colour-picked', itemId: null },
  'launcher.overlayInput': { id: 'window-grid', input: { key: 'escape' } },
  'launcher.chosen': { id: '1', paths: ['/Users/someone/a.mp4'] },
  'launcher.context': { canPaste: true },
  'launcher.carriedOut': { id: '1', ok: true },
  'launcher.pillOf': { runId: 'r1' },
  'launcher.windowActions': { given: [{ token: 'abc' }] },
  'launcher.launcherPaths': { files: [{ token: 'abc' }] },
  'launcher.say': { note: 'Copied' },
  'launcher.fileAccess': { choice: 'homeOnly' },
  'launcher.openPage': { route: '/history' },
  'launcher.showItem': { itemId: 'quicklink:work', chooseFolder: true },
  'launcher.workSessions.saveList': {
    list: { name: 'Distractions', mode: 'block', apps: [], sites: [] },
  },
  'launcher.workSessions.deleteList': { name: 'Distractions' },
  'launcher.workSessions.history': { before: 1_700_000_000_000 },
  'launcher.speakToType.history': { before: 40, query: 'invoice', limit: 10 },
  'launcher.speakToType.remove': { id: 3 },
  'launcher.edgeTray.add': { paths: ['/Users/someone/Report.pdf'] },
  'launcher.edgeTray.remove': { ids: ['a1b2c3'] },
  'launcher.edgeTray.act': { action: 'airdrop', ids: ['a1b2c3'] },
  'launcher.postKeys': { keys: 'cmd+v' },
  'launcher.selectedText': { pid: 501 },
  'launcher.accessibility': { ask: true },
};

describe('the launcher as methods', () => {
  test('every method of the contract is made, and nothing else', () => {
    const { service, screens } = fakeLauncherService();
    const names = launcherMethods({ service, screens }).map(({ name }) => name);
    assert.deepEqual([...names].sort(), [...launcherMethodNames].sort());
  });

  test('every one needs the launcher scope', () => {
    const { service, screens } = fakeLauncherService();
    for (const method of launcherMethods({ service, screens })) {
      assert.equal(method.scope, 'launcher', method.name);
    }
  });

  test('the app may call each one, with params it sends', async () => {
    const { registry } = made();
    for (const name of launcherMethodNames) {
      const outcome = await registry.call(name, app, goodParams[name]);
      assert.ok('result' in outcome, `${name}: ${JSON.stringify(outcome)}`);
    }
  });

  test('an Activity Board is its own connection’s, and its history comes in pages', async () => {
    const { registry, calls } = made();
    await registry.call('launcher.activity.watch', app, { on: true });
    await registry.call('launcher.activity.watch', app, { on: false });
    await registry.call('launcher.activity.history', app, undefined);
    await registry.call('launcher.activity.history', app, { after: 5 });
    assert.deepEqual(calls, [
      { name: 'activityWatch', args: ['app1', true] },
      { name: 'activityWatch', args: ['app1', false] },
      { name: 'activityHistory', args: [undefined, undefined] },
      { name: 'activityHistory', args: [5, undefined] },
    ]);
  });

  test('the page of keys and names is asked for in parts, and a change is told to the screen', async () => {
    const { registry, calls } = made();
    await registry.call('launcher.keys.get', app, undefined);
    await registry.call('launcher.keys.get', app, { from: 200 });
    assert.deepEqual(calls, [
      { name: 'settings.keys', args: [0] },
      { name: 'settings.keys', args: [200] },
    ]);
    calls.length = 0;
    const changed = await registry.call('launcher.keys.set', app, {
      itemId: 'launcher',
      hotkey: 'Control+Alt+Space',
    });
    assert.ok('result' in changed);
    assert.deepEqual(
      calls.map(({ name }) => name),
      ['settings.setKeys', 'settings.state', 'screens.settingsChanged'],
    );
    assert.deepEqual(calls[0].args, [
      { itemId: 'launcher', alias: undefined, hotkey: 'Control+Alt+Space' },
    ]);
  });

  test('a launcher face of its own may search and run', async () => {
    const { registry, calls } = made();
    const face = context({ kind: 'launcher' });
    const searched = await registry.call(
      'launcher.search',
      face,
      goodParams['launcher.search'],
    );
    assert.deepEqual(searched, { result: { requestId: 1, items: [] } });
    const ran = await registry.call(
      'launcher.run',
      face,
      goodParams['launcher.run'],
    );
    assert.ok('result' in ran);
    // Each takes the views for its own connection before the service is
    // asked, so it never works in views another connection opened.
    assert.deepEqual(calls, [
      { name: 'screens.usesViews', args: ['c1'] },
      { name: 'search', args: [goodParams['launcher.search']] },
      { name: 'screens.usesViews', args: ['c1'] },
      { name: 'run', args: [goodParams['launcher.run']] },
    ]);
  });

  test('the calls that work in the views or the search make them their connection’s, and only those', async () => {
    const takesViews = [
      'launcher.search',
      'launcher.native.search',
      'launcher.cancel',
      'launcher.shown',
      'launcher.actions',
      'launcher.run',
      'launcher.viewSearch',
      'launcher.gridSearch',
      'launcher.resolveForm',
      'launcher.submitForm',
      'launcher.formTool',
    ];
    for (const name of launcherMethodNames) {
      const { registry, calls } = made();
      await registry.call(name, app, goodParams[name]);
      const took = calls.filter((one) => one.name === 'screens.usesViews');
      assert.deepEqual(
        took,
        takesViews.includes(name)
          ? [{ name: 'screens.usesViews', args: ['app1'] }]
          : [],
        name,
      );
    }
  });

  test('the screen in the app’s own process can’t attach by method', async () => {
    const { registry, calls } = made();
    const inProcess = { ...app, owner: localOwner(1) };
    const outcome = await registry.call('launcher.attach', inProcess, {});
    assert.ok('error' in outcome);
    assert.equal(outcome.error.code, errorCodes.failed);
    assert.deepEqual(calls, []);
  });

  describe('refused to whoever lacks the launcher scope', () => {
    const callers: [string, CallContext][] = [
      [
        'a grant with what grants may hold',
        context(grantPrincipal, new Set(grantableScopes)),
      ],
      // Handed every scope by mistake: a grant still may never hold it.
      ['a grant handed every scope', context(grantPrincipal, new Set(scopes))],
      [
        'the app, without it',
        context(
          { kind: 'app' },
          new Set(scopes.filter((scope) => scope !== 'launcher')),
        ),
      ],
      [
        'a launcher face without it',
        context({ kind: 'launcher' }, new Set(['catalog.read'])),
      ],
    ];
    for (const [who, ctx] of callers) {
      test(who, async () => {
        const { registry, calls } = made();
        for (const name of launcherMethodNames) {
          const outcome = await registry.call(name, ctx, goodParams[name]);
          assert.ok('error' in outcome, name);
          assert.equal(outcome.error.code, errorCodes.forbidden, name);
        }
        assert.deepEqual(calls, []);
      });
    }
  });

  describe('a page’s arguments are checked before the service sees them', () => {
    const refused: [string, unknown][] = [
      ['launcher.state', { more: 1 }],
      ['launcher.walkthrough.next', null],
      ['launcher.walkthrough.next', { from: 'finish' }],
      ['launcher.walkthrough.next', { from: 'hotkey', to: 'try' }],
      ['launcher.walkthrough.skip', { all: true }],
      ['launcher.schemes.list', { all: true }],
      ['launcher.schemes.save', null],
      ['launcher.schemes.save', { scheme: 'Mine' }],
      ['launcher.schemes.save', { scheme: [] }],
      ['launcher.schemes.save', { id: 'custom-1' }],
      ['launcher.schemes.save', { id: 7, scheme: {} }],
      ['launcher.schemes.save', { id: '../a', scheme: {} }],
      ['launcher.schemes.save', { scheme: {}, use: true }],
      ['launcher.schemes.delete', {}],
      ['launcher.schemes.delete', { id: 'Custom 1' }],
      ['launcher.schemes.delete', { id: 'x'.repeat(65) }],
      ['launcher.schemes.delete', { id: 'custom-1', all: true }],
      ['launcher.schemes.import', {}],
      ['launcher.schemes.import', { text: '{}', link: 'offlane://scheme/e30' }],
      ['launcher.schemes.import', { text: 5 }],
      ['launcher.schemes.import', { link: ['offlane://scheme/e30'] }],
      ['launcher.schemes.import', { text: 'x'.repeat(32 * 1024 + 1) }],
      ['launcher.schemes.import', { file: '/Users/someone/a.json' }],
      ['launcher.schemes.switch', {}],
      ['launcher.schemes.switch', { id: 5 }],
      ['launcher.schemes.switch', { appearance: 'night' }],
      ['launcher.schemes.switch', { id: 'midnight', appearance: null }],
      ['launcher.schemes.switch', { id: 'midnight', now: true }],
      ['launcher.undo', 'now'],
      ['launcher.undoNext', 'now'],
      ['launcher.undoNext', { runId: 'r1' }],
      ['launcher.search', { requestId: 'one', query: '' }],
      ['launcher.search', { requestId: 1, query: 'x'.repeat(1001) }],
      ['launcher.searched', { text: 5 }],
      ['launcher.searched', { text: 'x', more: 1 }],
      ['launcher.actions', null],
      ['launcher.actions', { itemId: 7 }],
      ['launcher.actions', { itemId: 'tool:x', submenus: 'yes' }],
      ['launcher.deepLink', 'offlane://run/tool:x'],
      ['launcher.deepLink', { url: 7 }],
      ['launcher.deepLink', { url: 'offlane://run/tool:x', more: 1 }],
      ['launcher.deepLink', { url: `offlane://run/${'x'.repeat(1101)}` }],
      ['launcher.actions', { itemId: 'tool:x', filter: 5 }],
      ['launcher.actions', { itemId: 'tool:x', filter: 'x'.repeat(2000) }],
      ['launcher.native.search', { text: 'a', seq: -1 }],
      ['launcher.native.search', { text: 'a', seq: 1.5 }],
      ['launcher.native.search', { text: 'a', seq: 'one' }],
      ['launcher.native.search', { text: 7, seq: 1 }],
      ['launcher.native.search', { text: 'x'.repeat(1001), seq: 1 }],
      ['launcher.native.search', { text: 'a', seq: 1, tools: true }],
      ['launcher.native.search', { text: 'a', seq: 1, traceId: 'C1F0A9D2' }],
      ['launcher.native.search', { text: 'a', seq: 1, traceId: 12345678 }],
      ['launcher.search', { requestId: 1, query: 'a', traceId: 'c1f0a9d' }],
      ['launcher.search', { requestId: 1, query: 'a', traceId: '../a\n' }],
      ['launcher.run', ['tool:compress-video']],
      ['launcher.run', { itemId: 'tool:x', query: 'x'.repeat(5000) }],
      ['launcher.icons', { keys: 'a' }],
      ['launcher.viewSearch', { viewId: 'v1', query: 1 }],
      ['launcher.viewSearch', { viewId: 'v1', query: '', filter: 3 }],
      ['launcher.gridSearch', { viewId: 'v1', query: 1 }],
      ['launcher.gridSearch', { viewId: 'v1', query: '', filter: 3 }],
      ['launcher.gridSearch', { viewId: 'v1', query: '', columns: 4 }],
      ['launcher.submitForm', { viewId: 'v1', values: 'all' }],
      ['launcher.formTool', { viewId: {}, tool: 'paste' }],
      ['launcher.hold', { ids: [] }],
      ['launcher.hold', { ids: ['a'], add: false }],
      ['launcher.holdFiles', { paths: ['relative/a.mp4'], add: false }],
      ['launcher.holdFiles', { paths: ['/a\0b'], add: false }],
      ['launcher.holdFiles', { paths: ['/a'], add: 'yes' }],
      ['launcher.holdFiles', { paths: ['/a'], add: false, show: 'yes' }],
      ['launcher.holdFiles', { paths: ['/a'], add: false, show: 1 }],
      [
        'launcher.holdFiles',
        {
          paths: Array.from({ length: 1001 }, (_, at) => `/f${at}`),
          add: false,
        },
      ],
      ['launcher.holdLink', { url: 42 }],
      ['launcher.release', { last: false }],
      ['launcher.release', []],
      ['launcher.dragOut', { id: ['run:1'] }],
      ['launcher.typed', { requestId: 1.5, text: '' }],
      ['launcher.jobAction', { id: 'r1', action: { kind: 'cancel' } }],
      ['launcher.menu', { hotkey: 'rm -rf' }],
      ['launcher.settings.set', { hotkey: 'Space' }],
      ['launcher.settings.set', 'enabled'],
      ['launcher.settings.set', { clipboardHistory: { tidyLinks: 'yes' } }],
      ['launcher.settings.set', { clipboardHistory: { clearAfterMinutes: 2 } }],
      ['launcher.settings.set', { clipboardHistory: { clearOnLock: 'yes' } }],
      ['launcher.settings.set', { moveKeys: { ctrlJK: 'yes' } }],
      ['launcher.settings.set', { moveKeys: { ctrlXY: true } }],
      ['launcher.settings.set', { moveKeys: [true] }],
      ['launcher.settings.set', { closeLastWindowQuits: 'yes' }],
      ['launcher.settings.set', { dismissNotifications: 1 }],
      ['launcher.settings.set', { externalBrightness: 'on' }],
      ['launcher.brightness', { id: 'x' }],
      ['launcher.microphones', { id: 'x' }],
      ['launcher.settings.set', { speakToType: 'on' }],
      ['launcher.settings.set', { speakToTypeKey: 'Shift+A' }],
      ['launcher.settings.set', { speakToTypeMicrophone: '' }],
      ['launcher.settings.set', { speakToTypeEngine: 'ffmpeg' }],
      ['launcher.settings.set', { speakToTypeVocabulary: [''] }],
      ['launcher.setBrightness', {}],
      [
        'launcher.setBrightness',
        { id: '0A1B2C3D-4E5F-6071-8293-A4B5C6D7E8F9' },
      ],
      ['launcher.setBrightness', { id: 'display', brightness: 50 }],
      ['launcher.setBrightness', { id: 5, brightness: 50 }],
      [
        'launcher.setBrightness',
        { id: '0A1B2C3D-4E5F-6071-8293-A4B5C6D7E8F9', brightness: 101 },
      ],
      [
        'launcher.setBrightness',
        { id: '0A1B2C3D-4E5F-6071-8293-A4B5C6D7E8F9', brightness: 50.5 },
      ],
      [
        'launcher.setBrightness',
        { id: '0A1B2C3D-4E5F-6071-8293-A4B5C6D7E8F9', contrast: -1 },
      ],
      [
        'launcher.setBrightness',
        { id: '0A1B2C3D-4E5F-6071-8293-A4B5C6D7E8F9', brightness: '50' },
      ],
      [
        'launcher.setBrightness',
        {
          id: '0A1B2C3D-4E5F-6071-8293-A4B5C6D7E8F9',
          brightness: 50,
          bus: 7,
        },
      ],
      ['launcher.bindings.remove', { itemId: null }],
      ['launcher.keys.get', { from: -1 }],
      ['launcher.keys.get', { from: '0' }],
      ['launcher.keys.get', { page: 2 }],
      ['launcher.keys.set', { alias: 'cv' }],
      ['launcher.keys.set', { itemId: 'tool:a', alias: 5 }],
      ['launcher.keys.set', { itemId: 'tool:a', hotkey: ['Alt+G'] }],
      ['launcher.keys.set', { itemId: 'tool:a', alias: 'x'.repeat(101) }],
      ['launcher.keys.set', { itemId: 'tool:a', path: '/Users/someone' }],
      ['launcher.pins.remove', { id: 'x'.repeat(2000) }],
      ['launcher.excludedApps.remove', { bundleId: 3 }],
      ['launcher.lastWindowApps.remove', { bundleId: 3 }],
      ['launcher.lastWindowApps.remove', { bundleId: 'x'.repeat(256) }],
      ['launcher.permissions.request', { name: 'camera' }],
      ['launcher.scripts.turnOff', { folder: '/tmp' }],
      ['launcher.scripts.moveToFolder', { from: '/tmp' }],
      ['launcher.fileIndex.addFolder', { folder: '/tmp' }],
      ['launcher.fileIndex.removeFolder', {}],
      ['launcher.fileIndex.removeFolder', { folder: 7 }],
      ['launcher.fileIndex.removeFolder', { folder: 'x'.repeat(1025) }],
      ['launcher.fileIndex.removeFolder', { folder: '/a', all: true }],
      ['launcher.fileAccess', {}],
      ['launcher.fileAccess', { choice: 'everything' }],
      ['launcher.fileAccess', { choice: '__proto__' }],
      ['launcher.fileAccess', { choice: ['homeOnly'] }],
      ['launcher.fileAccess', { choice: 'homeOnly', folder: '/' }],
      ['launcher.nextTimer', { id: 't1' }],
      ['launcher.workSessions.state', { all: true }],
      ['launcher.workSessions.saveList', {}],
      ['launcher.workSessions.saveList', { list: 'Distractions' }],
      ['launcher.workSessions.saveList', { list: { name: 'A', path: '/' } }],
      ['launcher.workSessions.saveList', { list: { name: 'A', apps: 'x' } }],
      [
        'launcher.workSessions.saveList',
        { list: { name: 'A', sites: Array(501).fill('example.com') } },
      ],
      [
        'launcher.workSessions.saveList',
        { list: { name: 'x'.repeat(200_001) } },
      ],
      ['launcher.workSessions.deleteList', { name: 3 }],
      ['launcher.workSessions.deleteList', { name: 'x'.repeat(201) }],
      ['launcher.workSessions.history', { before: -1 }],
      ['launcher.workSessions.history', { before: '1' }],
      ['launcher.workSessions.history', { page: 2 }],
      ['launcher.workSessions.clearHistory', { confirm: true }],
      ['launcher.speakToType.history', []],
      ['launcher.speakToType.history', { before: 0 }],
      ['launcher.speakToType.history', { before: 1.5 }],
      ['launcher.speakToType.history', { before: '9' }],
      ['launcher.speakToType.history', { query: 7 }],
      ['launcher.speakToType.history', { query: 'x'.repeat(201) }],
      ['launcher.speakToType.history', { limit: 0 }],
      ['launcher.speakToType.history', { limit: 26 }],
      ['launcher.speakToType.history', { cursor: 'a' }],
      ['launcher.speakToType.remove', {}],
      ['launcher.speakToType.remove', { id: -1 }],
      ['launcher.speakToType.remove', { id: '1' }],
      ['launcher.speakToType.remove', { id: 1, all: true }],
      ['launcher.speakToType.clearHistory', { confirm: true }],
      ['launcher.speakToType.stats', { days: 7 }],
      ['launcher.speakToType.clearStats', { all: true }],
      ['launcher.gauges', { id: 'cpu' }],
      ['launcher.gaugeMenu', {}],
      ['launcher.gaugeMenu', { id: 'gpu' }],
      ['launcher.gaugeMenu', { id: 'cpu', path: '/Users/someone' }],
      ['launcher.testConnection', { host: 'example.com' }],
      ['launcher.activity.watch', {}],
      ['launcher.activity.watch', { on: 'yes' }],
      ['launcher.activity.watch', { on: true, every: 10 }],
      ['launcher.activity.history', { after: -1 }],
      ['launcher.activity.history', { after: '0' }],
      ['launcher.activity.history', { after: 1.5 }],
      ['launcher.activity.history', { limit: 0 }],
      ['launcher.activity.history', { limit: 361 }],
      ['launcher.activity.history', { limit: 10, before: 5 }],
      ['launcher.activity.history', []],
      ['launcher.settings.set', { activityHistory: 'off' }],
      ['launcher.settings.set', { menuBarGauges: ['gpu'] }],
      ['launcher.settings.set', { menuBarGauges: 'cpu' }],
      ['launcher.settings.set', { systemAlerts: { fan: true } }],
      ['launcher.settings.set', { systemAlerts: { disk: 'off' } }],
      ['launcher.cancelTimer', { id: 5 }],
      ['launcher.readAloud', { text: 5 }],
      ['launcher.readAloud', { text: 'x'.repeat(200_001) }],
      ['launcher.readAloud', { text: 'Hi', voice: 'x' }],
      ['launcher.holdHistory', { on: 'yes' }],
      ['launcher.attach', { as: 'screen' }],
      ['launcher.detach', { as: 'screen' }],
      ['launcher.hotkeyResult', { id: '1', ok: 1 }],
      ['launcher.hotkeyResult', { id: 'x'.repeat(65), ok: true }],
      ['launcher.hotkeyPressed', { accelerator: 'rm -rf' }],
      ['launcher.overlayPressed', { id: 'a' }],
      ['launcher.overlayPressed', { id: '', itemId: null }],
      ['launcher.overlayPressed', { id: 'x'.repeat(65), itemId: null }],
      ['launcher.overlayPressed', { id: 'a', itemId: 3 }],
      ['launcher.overlayPressed', { id: 'a', itemId: '' }],
      ['launcher.overlayPressed', { id: 'a', itemId: null, at: 1 }],
      ['launcher.overlayInput', { id: 'a' }],
      ['launcher.overlayInput', { id: '', input: { key: 'enter' } }],
      ['launcher.overlayInput', { id: 'a', input: { key: 'tab' } }],
      ['launcher.overlayInput', { id: 'a', input: { key: 'left' } }],
      [
        'launcher.overlayInput',
        { id: 'a', input: { key: 'enter', shift: true } },
      ],
      ['launcher.overlayInput', { id: 'a', input: { drag: 'end', x: 1 } }],
      [
        'launcher.overlayInput',
        { id: 'a', input: { drag: 'move', x: Infinity, y: 0 } },
      ],
      ['launcher.overlayInput', { id: 'a', input: { key: 'enter' }, also: 1 }],
      ['launcher.chosen', { id: '1' }],
      ['launcher.chosen', { id: '1', paths: ['/a'], cancelled: true }],
      ['launcher.chosen', { id: '1', paths: ['relative/a'] }],
      ['launcher.chosen', { id: '1', paths: [] }],
      ['launcher.chosen', { id: '1', app: '/Applications/Tool' }],
      ['launcher.chosen', { id: '1', cancelled: false }],
      ['launcher.context', { canPaste: 'yes' }],
      ['launcher.context', { openAtLogin: 'always' }],
      ['launcher.context', { firstPaint: false }],
      ['launcher.context', { frontApp: 'Finder' }],
      ['launcher.context', { selection: { id: '1', text: 5 } }],
      [
        'launcher.context',
        { selection: { id: '1', text: 'x'.repeat(200_001) } },
      ],
      ['launcher.carriedOut', { id: '1' }],
      ['launcher.pillOf', { runId: null }],
      ['launcher.windowActions', { given: 'all' }],
      ['launcher.launcherPaths', { files: [], more: 1 }],
      ['launcher.say', { note: 'x'.repeat(501) }],
      ['launcher.openPage', { route: 'https://example.com/' }],
      ['launcher.openPage', { route: '//example.com/' }],
      ['launcher.openPage', { route: '/history\n' }],
      ['launcher.showItem', {}],
      ['launcher.showItem', { itemId: 7 }],
      ['launcher.showItem', { itemId: 'x'.repeat(1101) }],
      ['launcher.showItem', { itemId: 'quicklink:work', chooseFolder: 'yes' }],
      ['launcher.showItem', { itemId: 'quicklink:work', run: true }],
      ['launcher.showItem', ['quicklink:work']],
      ['launcher.holdFiles', { paths: ['/a'], add: true, via: 'net' }],
      ['launcher.edgeTray.state', { all: true }],
      ['launcher.edgeTray.add', {}],
      ['launcher.edgeTray.add', { paths: [] }],
      ['launcher.edgeTray.add', { paths: ['Report.pdf'] }],
      ['launcher.edgeTray.add', { paths: ['/a\0b'] }],
      ['launcher.edgeTray.add', { paths: '/Users/someone/a.pdf' }],
      ['launcher.edgeTray.add', { paths: ['/a'], copy: true }],
      ['launcher.edgeTray.remove', {}],
      ['launcher.edgeTray.remove', { ids: [] }],
      ['launcher.edgeTray.remove', { ids: ['/Users/someone/a.pdf'] }],
      ['launcher.edgeTray.remove', { ids: Array(101).fill('a1') }],
      ['launcher.edgeTray.clear', { ids: ['a1'] }],
      ['launcher.edgeTray.act', {}],
      ['launcher.edgeTray.act', { action: 'delete' }],
      ['launcher.edgeTray.act', { action: 'drag', ids: 'a1' }],
      ['launcher.edgeTray.act', { action: 'drag', ids: ['../a'] }],
      ['launcher.edgeTray.act', { action: 'drag', paths: ['/a'] }],
      ['launcher.edgeTray.zones', { display: 1 }],
      ['launcher.saveTargets', {}],
      ['launcher.saveTargets', { row: 5 }],
      ['launcher.saveTargets', { row: 'file:/Users/someone/a.mp4' }],
      ['launcher.saveTargets', { row: 'held:h1:compress-video', once: true }],
      [
        'launcher.saveTargets',
        { row: 'held:h1:compress-video', elsewhere: 'yes' },
      ],
      [
        'launcher.saveTargets',
        { row: 'held:h1:compress-video', path: '/Users/someone/a.mp4' },
      ],
      // A listed file's: the tool and the row together, each an id.
      ['launcher.saveTargets', { tool: 'compress-video' }],
      ['launcher.saveTargets', { file: 'file:/Users/someone/a.mp4' }],
      ['launcher.saveTargets', { tool: 5, file: 'file:/Users/someone/a.mp4' }],
      [
        'launcher.saveTargets',
        { tool: 'Compress Video', file: 'file:/Users/someone/a.mp4' },
      ],
      [
        'launcher.saveTargets',
        { tool: 'a'.repeat(65), file: 'file:/Users/someone/a.mp4' },
      ],
      [
        'launcher.saveTargets',
        { tool: 'compress-video', file: '/Users/someone/a.mp4' },
      ],
      ['launcher.saveTargets', { tool: 'compress-video', file: 'file:' }],
      ['launcher.saveTargets', { tool: 'compress-video', file: 'run:1' }],
      [
        'launcher.saveTargets',
        { tool: 'compress-video', file: 'held:h1:compress-video' },
      ],
      [
        'launcher.saveTargets',
        { tool: 'compress-video', file: `file:/${'a'.repeat(1100)}` },
      ],
      [
        'launcher.saveTargets',
        {
          tool: 'compress-video',
          file: 'file:/Users/someone/a.mp4',
          elsewhere: 1,
        },
      ],
      [
        'launcher.saveTargets',
        {
          row: 'held:h1:compress-video',
          tool: 'compress-video',
          file: 'file:/Users/someone/a.mp4',
        },
      ],
      [
        'launcher.saveTargets',
        { row: 'held:h1:compress-video', tool: 'compress-video' },
      ],
    ];
    for (const [name, params] of refused) {
      test(`${name} ${JSON.stringify(params).slice(0, 60)}`, async () => {
        const { registry, calls } = made();
        const outcome = await registry.call(name, app, params);
        assert.ok('error' in outcome);
        assert.equal(outcome.error.code, errorCodes.badParams);
        assert.deepEqual(calls, []);
      });
    }
  });

  test('Speak to Type’s history is asked for as it was checked', async () => {
    const { registry, calls } = made();
    await registry.call('launcher.speakToType.history', app, {});
    await registry.call('launcher.speakToType.history', app, {
      before: 40,
      query: 'invoice',
      limit: 10,
    });
    const removed = await registry.call('launcher.speakToType.remove', app, {
      id: 3,
    });
    assert.deepEqual(removed, { result: { removed: true } });
    assert.deepEqual(calls, [
      { name: 'speakHistory.page', args: [{}] },
      {
        name: 'speakHistory.page',
        args: [{ before: 40, query: 'invoice', limit: 10 }],
      },
      { name: 'speakHistory.remove', args: [3] },
    ]);
  });

  test('a key or a drag on a grid is passed on with the connection it came on', async () => {
    const { registry, calls } = made();
    await registry.call('launcher.overlayInput', app, {
      id: 'window-grid',
      input: { key: 'right', shift: true },
    });
    await registry.call('launcher.overlayInput', app, {
      id: 'window-grid',
      input: { drag: 'end', x: -300.5, y: 40 },
    });
    assert.deepEqual(calls, [
      {
        name: 'screens.overlayInput',
        args: ['app1', 'window-grid', { key: 'right', shift: true }],
      },
      {
        name: 'screens.overlayInput',
        args: ['app1', 'window-grid', { drag: 'end', x: -300.5, y: 40 }],
      },
    ]);
  });

  test('a press on an overlay is passed on with the connection it came on', async () => {
    const { registry, calls } = made();
    await registry.call('launcher.overlayPressed', app, {
      id: 'choice',
      itemId: 'b',
    });
    await registry.call('launcher.overlayPressed', app, {
      id: 'choice',
      itemId: null,
    });
    assert.deepEqual(calls, [
      { name: 'screens.overlayPressed', args: ['app1', 'choice', 'b'] },
      { name: 'screens.overlayPressed', args: ['app1', 'choice', null] },
    ]);
  });

  test('a run answers what was done and what the face must do', async () => {
    const { registry, calls } = made();
    const outcome = await registry.call(
      'launcher.run',
      app,
      goodParams['launcher.run'],
    );
    assert.deepEqual(outcome, {
      result: {
        value: { kind: 'done', hide: true },
        effects: [{ kind: 'toast', text: 'Done' }],
      },
    });
    assert.deepEqual(calls, [
      { name: 'screens.usesViews', args: ['app1'] },
      { name: 'run', args: [goodParams['launcher.run']] },
    ]);
  });

  test('dropped files are held as dropped', async () => {
    const { registry, calls } = made();
    await registry.call('launcher.holdFiles', app, {
      paths: ['/Users/someone/a.mp4'],
      add: true,
    });
    assert.deepEqual(calls, [
      {
        name: 'holdFiles',
        args: [['/Users/someone/a.mp4'], true, 'drop', false],
      },
    ]);
  });

  test('files given from the Dock can ask for the panel first, and get its answer', async () => {
    const { registry, calls, service } = made();
    service.holdFiles = async (...args: unknown[]) => {
      calls.push({ name: 'holdFiles', args });
      return { shown: false };
    };
    const outcome = await registry.call('launcher.holdFiles', app, {
      paths: ['/Users/someone/a.pdf'],
      add: false,
      via: 'dock',
      show: true,
    });
    assert.deepEqual(outcome, { result: { shown: false } });
    // Saying no is the same as not asking.
    await registry.call('launcher.holdFiles', app, {
      paths: ['/Users/someone/a.pdf'],
      add: false,
      via: 'dock',
      show: false,
    });
    assert.deepEqual(calls, [
      {
        name: 'holdFiles',
        args: [['/Users/someone/a.pdf'], false, 'dock', true],
      },
      {
        name: 'holdFiles',
        args: [['/Users/someone/a.pdf'], false, 'dock', false],
      },
    ]);
  });

  test('the tray is asked of by its ids and paths, as they came', async () => {
    const { registry, calls } = made();
    await registry.call('launcher.edgeTray.add', app, {
      paths: ['/Users/someone/Report.pdf', '/Users/someone/Photos/'],
    });
    await registry.call('launcher.edgeTray.act', app, { action: 'drag' });
    await registry.call('launcher.edgeTray.act', app, {
      action: 'tool',
      ids: ['a1', 'b2'],
    });
    const recipe = 'a'.repeat(32);
    await registry.call('launcher.edgeTray.act', app, {
      action: 'recipe',
      recipe,
    });
    // A recipe is named only to run one, and only by its id.
    for (const bad of [
      { action: 'recipe' },
      { action: 'open', recipe },
      { action: 'recipe', recipe: '../x' },
      { action: 'recipe', recipe: 7 },
    ]) {
      const outcome = await registry.call('launcher.edgeTray.act', app, bad);
      assert.ok('error' in outcome, JSON.stringify(bad));
    }
    await registry.call('launcher.edgeTray.remove', app, { ids: ['a1'] });
    assert.deepEqual(calls, [
      {
        name: 'edgeTray.add',
        args: [['/Users/someone/Report.pdf', '/Users/someone/Photos/']],
      },
      { name: 'edgeTray.act', args: ['drag', undefined] },
      { name: 'edgeTray.act', args: ['tool', ['a1', 'b2']] },
      { name: 'edgeTray.act', args: ['recipe', undefined, 'a'.repeat(32)] },
      { name: 'edgeTray.remove', args: [['a1']] },
    ]);
  });

  test('what ⌘Z would undo is the service’s answer, as it gave it', async () => {
    const { registry, calls } = made();
    const outcome = await registry.call('launcher.undoNext', app, undefined);
    assert.deepEqual(outcome, {
      result: { what: 'run', runId: 'r1', until: 1_000_000 },
    });
    assert.deepEqual(calls, [{ name: 'undoNext', args: [] }]);
  });

  test('a failure says its words without a path', async () => {
    const { registry, service } = made();
    service.undo = async () => {
      throw new Error('Couldn’t trash /Users/someone/Movies/clip.mp4');
    };
    const outcome = await registry.call('launcher.undo', app, undefined);
    assert.ok('error' in outcome);
    assert.equal(outcome.error.code, errorCodes.failed);
    assert.equal(outcome.error.message, 'Couldn’t trash clip.mp4');
  });

  test('sub-menus are for a face that asks, while nothing is typed', async () => {
    const { registry, service } = made();
    const tool = (toolId: string, title: string) => ({
      id: 'open-in-tool' as const,
      title,
      group: 'tools' as const,
      toolId,
    });
    const flat = [
      { id: 'open' as const, title: 'Open', group: 'main' as const },
      tool('trim-video', 'Open in Trim Video'),
      tool('video-to-gif', 'Open in Video to GIF'),
    ];
    service.actions = () => flat;
    const ask = async (more: object) => {
      const outcome = await registry.call('launcher.actions', app, {
        itemId: 'file:x',
        ...more,
      });
      assert.ok('result' in outcome);
      return outcome.result as { title: string; submenu?: unknown[] }[];
    };
    // As before, for a face that says nothing of them.
    assert.deepEqual(await ask({}), flat);
    assert.deepEqual(await ask({ submenus: false }), flat);
    const folded = await ask({ submenus: true });
    assert.deepEqual(
      folded.map(({ title, submenu }) => [title, submenu?.length]),
      [
        ['Open', undefined],
        ['Open With', 2],
      ],
    );
    assert.deepEqual(await ask({ submenus: true, filter: ' ' }), folded);
    // Typed, every action is found in one list.
    assert.deepEqual(
      (await ask({ submenus: true, filter: 'gif' })).map(({ title }) => title),
      ['Open in Video to GIF'],
    );
  });

  test('where a held row saves is asked of the service by its id, as ↵ or as ⌘K’s once', async () => {
    const { registry, calls } = made();
    const asked = await registry.call('launcher.saveTargets', app, {
      row: 'held:h1:convert-audio:mp3@audio',
    });
    assert.deepEqual(asked, {
      result: {
        items: [{ input: { held: 0, name: 'a.mp4' }, to: 'beside' }],
        summary: 'beside',
      },
    });
    await registry.call('launcher.saveTargets', app, {
      row: `held:h1:recipe-${'a'.repeat(32)}`,
      elsewhere: true,
    });
    assert.deepEqual(calls, [
      {
        name: 'heldSaveTargets',
        args: ['held:h1:convert-audio:mp3@audio', false],
      },
      {
        name: 'heldSaveTargets',
        args: [`held:h1:recipe-${'a'.repeat(32)}`, true],
      },
    ]);
  });

  test('where a file listed for a tool picked first saves is asked by the tool’s id and the row’s', async () => {
    const { registry, calls } = made();
    const asked = await registry.call('launcher.saveTargets', app, {
      tool: 'compress-video',
      file: 'file:/Users/someone/a.mp4',
    });
    assert.deepEqual(asked, {
      result: {
        items: [{ input: { held: 0, name: 'a.mp4' }, to: 'beside' }],
        summary: 'beside',
      },
    });
    await registry.call('launcher.saveTargets', app, {
      tool: 'compress-video',
      file: 'output:/Users/someone/a small.mp4',
      elsewhere: true,
    });
    assert.deepEqual(calls, [
      {
        name: 'listedSaveTargets',
        args: ['compress-video', 'file:/Users/someone/a.mp4', false],
      },
      {
        name: 'listedSaveTargets',
        args: ['compress-video', 'output:/Users/someone/a small.mp4', true],
      },
    ]);
  });

  test('an item to show is handed to the service by its id, with whether to choose its folder', async () => {
    const { registry, calls } = made();
    const shown = await registry.call('launcher.showItem', app, {
      itemId: `script:${'ab'.repeat(16)}`,
    });
    assert.deepEqual(shown, { result: { shown: true } });
    await registry.call('launcher.showItem', app, {
      itemId: 'quicklink:work',
      chooseFolder: true,
    });
    assert.deepEqual(
      calls.filter((one) => one.name === 'showItem'),
      [
        { name: 'showItem', args: [`script:${'ab'.repeat(16)}`, false] },
        { name: 'showItem', args: ['quicklink:work', true] },
      ],
    );
  });

  test('a link is handed to the service as it came', async () => {
    const { registry, calls } = made();
    const url = 'offlane://run/command:history';
    await registry.call('launcher.deepLink', app, { url });
    assert.deepEqual(
      calls.filter((one) => one.name === 'deepLink'),
      [{ name: 'deepLink', args: [url] }],
    );
  });
});

describe('a run, by the connection that made it', () => {
  test('what launcher.run asks of a screen goes to its caller’s screen, not to one attached after', async () => {
    const fake = fakeLauncherService();
    const asked: { connection: string; request: LauncherScreenRequest }[] = [];
    const screens: LauncherScreens = new LauncherScreens({
      emit: (topic, data, owner) => {
        if (topic !== 'launcher:screen') return;
        const request = data as LauncherScreenRequest;
        const connection = connectionOf(owner);
        asked.push({ connection, request });
        // Only the native panel is showing, and answers.
        if (connection === 'n1' && request.request === 'effects') {
          screens.carriedOut('n1', request.id, true);
        }
      },
      joined: () => {},
      hidden: () => {},
      dropViews: () => {},
      menu: () => {
        throw new Error('Not asked here.');
      },
      settings: () => ({ enabled: true }) as LauncherSettingsState,
      log: () => {},
      info: () => {},
    });
    let hid: boolean | null = null;
    const service = {
      ...fake.service,
      // A run that hides the panel part way, as a snippet that reads the
      // selection does.
      run: async () => {
        hid = await screens.carryOut([{ kind: 'hide' }]);
        return { value: { kind: 'done', hide: true }, effects: [] };
      },
    } as LauncherMethodsService;
    const registry = new Registry({ hidden: ['/Users/someone'] });
    addLauncherMethods(registry, { service, screens });
    const nativeCall: CallContext = {
      ...context({ kind: 'launcher' }),
      owner: ownerKey('n1', 0),
    };
    const appCall: CallContext = { ...app, owner: ownerKey('app1', 0) };
    await registry.call('launcher.attach', nativeCall, undefined);
    await registry.call('launcher.attach', appCall, undefined);
    const outcome = await registry.call(
      'launcher.run',
      nativeCall,
      goodParams['launcher.run'],
    );
    assert.ok('result' in outcome, JSON.stringify(outcome));
    assert.equal(hid, true);
    assert.deepEqual(
      asked
        .filter(({ request }) => request.request === 'effects')
        .map(({ connection, request }) => ({
          connection,
          effects: request.request === 'effects' ? request.effects : null,
        })),
      [{ connection: 'n1', effects: [{ kind: 'hide' }] }],
    );
  });

  test('once the app’s connection detaches, what it asks of a screen goes to the screen of the moment', async () => {
    const asked: { connection: string; request: LauncherScreenRequest }[] = [];
    const screens: LauncherScreens = new LauncherScreens({
      emit: (topic, data, owner) => {
        if (topic !== 'launcher:screen') return;
        const request = data as LauncherScreenRequest;
        const connection = connectionOf(owner);
        asked.push({ connection, request });
        // Only the native panel answers: the app has stood down.
        if (connection === 'n1' && request.request === 'effects') {
          screens.carriedOut('n1', request.id, true);
        }
      },
      joined: () => {},
      hidden: () => {},
      dropViews: () => {},
      menu: () => {
        throw new Error('Not asked here.');
      },
      settings: () => ({ enabled: true }) as LauncherSettingsState,
      log: () => {},
      info: () => {},
      // Not to be waited out: a request to the app would fail the test.
      waits: { effects: 60_000 },
    });
    const fake = fakeLauncherService();
    const service = {
      ...fake.service,
      run: async () => ({
        value: {
          kind: 'done',
          shown: await screens.carryOut([{ kind: 'show' }]),
        },
        effects: [],
      }),
    } as unknown as LauncherMethodsService;
    const registry = new Registry({ hidden: ['/Users/someone'] });
    addLauncherMethods(registry, { service, screens });
    const nativeCall: CallContext = {
      ...context({ kind: 'launcher' }),
      owner: ownerKey('n1', 0),
    };
    const appCall: CallContext = { ...app, owner: ownerKey('app1', 0) };
    await registry.call('launcher.attach', appCall, undefined);
    await registry.call('launcher.attach', nativeCall, undefined);
    const detached = await registry.call('launcher.detach', appCall, undefined);
    assert.ok('result' in detached, JSON.stringify(detached));
    assert.equal(screens.kind(), 'native');
    const outcome = await registry.call(
      'launcher.run',
      appCall,
      goodParams['launcher.run'],
    );
    assert.ok('result' in outcome, JSON.stringify(outcome));
    assert.deepEqual(
      asked
        .filter(({ request }) => request.request === 'effects')
        .map(({ connection }) => connection),
      ['n1'],
    );
  });

  test('detaching is told to the screens with the caller’s connection, outside any run', async () => {
    const { registry, calls } = made();
    await registry.call('launcher.detach', app, undefined);
    assert.deepEqual(calls, [
      { name: 'screens.detachConnection', args: ['app1'] },
    ]);
  });
});
