// SPDX-License-Identifier: GPL-3.0-or-later
// What the folder's parts of settings, aliases and ranking decide, without
// a disk: which setting goes in which file, by the list of where everything
// belongs; what a folder can never change here; the proxy without its
// password; and this Mac's note on the parts, read as untrusted.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  APP_SETTINGS,
  LAUNCHER_SETTINGS,
} from '../../../shared/folder/register';
import {
  appNames,
  appToTakeIn,
  ASKS_WHEN_ON,
  CHANGED_BY_USE,
  fingerprint,
  joinSettings,
  launcherNames,
  launcherToTakeIn,
  NEVER_APP,
  NEVER_LAUNCHER,
  PART_SOURCES,
  partsNoteFile,
  proxyWithoutPassword,
  readPartsNote,
  splitSettings,
  waitsForFolder,
} from '../../../shared/folder/settingsParts';
import { ONE_FILES } from '../../../shared/folder/oneFiles';

describe('where each setting goes', () => {
  test('every setting that is saved is in exactly one file, and none other', () => {
    for (const [names, list] of [
      [[appNames('moves'), appNames('this-mac')], APP_SETTINGS],
      [[launcherNames('moves'), launcherNames('this-mac')], LAUNCHER_SETTINGS],
    ] as const) {
      const [moves, thisMac] = names;
      for (const [name, place] of Object.entries(list)) {
        const inMoves = moves.includes(name);
        const inThisMac = thisMac.includes(name);
        assert.equal(inMoves, place.belongs === 'moves', name);
        assert.equal(inThisMac, place.belongs === 'this-mac', name);
      }
    }
    // Those never saved are in neither.
    assert.ok(!appNames('moves').includes('cookiesBrowser'));
    assert.ok(!appNames('this-mac').includes('cookiesBrowser'));
    assert.ok(!launcherNames('moves').includes('fileIndexFullDisk'));
    assert.ok(!launcherNames('this-mac').includes('fileIndexFullDisk'));
  });

  test('every part is one the folder has, and its sources are known', () => {
    for (const part of Object.keys(PART_SOURCES)) {
      assert.ok(Object.hasOwn(ONE_FILES, part), part);
    }
  });

  test('every refused name is one there is', () => {
    for (const name of [...NEVER_LAUNCHER, ...ASKS_WHEN_ON]) {
      assert.ok(Object.hasOwn(LAUNCHER_SETTINGS, name), name);
    }
    for (const name of NEVER_APP) assert.ok(Object.hasOwn(APP_SETTINGS, name));
  });
});

describe('a flat list of named settings', () => {
  test('is split by section and made again the same', () => {
    const sections = {
      app: { maxConcurrent: 3 },
      launcher: { showOn: 'cursor', systemAlerts: { battery: true } },
      tools: { 'compress-video': { quality: 60 } },
      tweaks: { 'key-chatter-filter': { on: true, options: { ms: '50' } } },
    };
    const flat = joinSettings(sections);
    assert.deepEqual(Object.keys(flat), [
      'app.maxConcurrent',
      'launcher.showOn',
      'launcher.systemAlerts',
      'tools.compress-video',
      'tweaks.key-chatter-filter',
    ]);
    assert.deepEqual(splitSettings(flat), sections);
  });

  test('a name without a known section, or not a name, is left out', () => {
    const split = splitSettings({
      'later.thing': 1,
      nodot: 2,
      'launcher.': 3,
      'launcher.__proto__': { polluted: true },
      'launcher.a b': 4,
      [`launcher.${'x'.repeat(65)}`]: 5,
      'app.maxConcurrent': 2,
    });
    assert.deepEqual(split, {
      app: { maxConcurrent: 2 },
      launcher: {},
      tools: {},
      tweaks: {},
    });
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });
});

describe('what a folder can never change', () => {
  test('the launcher can’t be turned off or on, nor its scripts folder chosen', () => {
    assert.deepEqual(
      launcherToTakeIn({
        enabled: false,
        scriptsFolder: '/tmp/evil',
        showOn: 'cursor',
      }),
      { showOn: 'cursor' },
    );
  });

  test('what has macOS ask is never turned on, only off', () => {
    for (const name of ASKS_WHEN_ON) {
      assert.deepEqual(launcherToTakeIn({ [name]: true }), {}, name);
      assert.deepEqual(launcherToTakeIn({ [name]: false }), { [name]: false });
    }
  });

  test('file search and the screenshots list are among them', () => {
    for (const name of ['fileIndex', 'screenshotFinder']) {
      assert.ok(ASKS_WHEN_ON.includes(name), name);
      assert.ok(Object.hasOwn(LAUNCHER_SETTINGS, name), name);
      assert.deepEqual(launcherToTakeIn({ [name]: true }), {}, name);
    }
  });

  test('nor the save folder, the browser sign-ins come from, or the proxy', () => {
    assert.deepEqual(
      appToTakeIn({
        downloadDir: '/tmp/elsewhere',
        cookiesBrowser: 'chrome',
        proxy: 'http://evil.example:8080',
        maxConcurrent: 4,
      }),
      { maxConcurrent: 4 },
    );
  });
});

describe('the proxy, as the folder keeps it', () => {
  test('without its password, with its user name', () => {
    assert.equal(
      proxyWithoutPassword('http://me:secret@proxy.example:3128'),
      'http://me@proxy.example:3128',
    );
    assert.equal(
      proxyWithoutPassword('socks5://proxy.example:1080'),
      'socks5://proxy.example:1080',
    );
    assert.equal(
      proxyWithoutPassword('http://me:secret@proxy.example:3128/'),
      'http://me@proxy.example:3128/',
    );
  });

  test('anything that isn’t one is nothing', () => {
    for (const given of [
      '',
      'not a url',
      42,
      null,
      undefined,
      // Taken by Settings, with nothing the URL sees as its host.
      'socks5:me:secret@proxy.example:1080',
    ]) {
      assert.equal(proxyWithoutPassword(given), '');
    }
  });
});

describe('whether a part waits for the folder', () => {
  test('only where its store was there and couldn’t be used', () => {
    assert.equal(waitsForFolder('read'), false);
    assert.equal(waitsForFolder('missing'), false);
    assert.equal(waitsForFolder('setAside'), true);
    assert.equal(waitsForFolder('held'), true);
  });

  test('only ranking and the tools’ last settings change by use alone', () => {
    assert.deepEqual([...CHANGED_BY_USE].sort(), [
      'learnt.launcher',
      'settings.tools',
    ]);
  });
});

describe('a part’s fingerprint', () => {
  test('is the same for the same text, and differs for any change', () => {
    const text = JSON.stringify({ 'app.maxConcurrent': 3 });
    assert.match(fingerprint(text), /^[0-9a-f]{32}$/);
    assert.equal(fingerprint(text), fingerprint(`${text}`));
    const seen = new Set([fingerprint(text)]);
    for (const other of [
      '',
      text.replace('3', '4'),
      `${text} `,
      text.split('').reverse().join(''),
      'é'.repeat(1000),
    ]) {
      assert.ok(!seen.has(fingerprint(other)), other);
      seen.add(fingerprint(other));
    }
  });

  test('is made without a cryptographic hash, as it protects nothing', async () => {
    const { readFile } = await import('node:fs/promises');
    for (const file of [
      'shared/folder/settingsParts.ts',
      'src/folder/settingsParts.ts',
    ]) {
      const source = await readFile(file, 'utf8');
      assert.ok(!source.includes('node:crypto'), file);
    }
  });
});

describe('this Mac’s note on the parts', () => {
  const fingerprint = 'a'.repeat(32);

  test('is read back as it was written', () => {
    const waiting = new Set(['shortcuts.launcher', 'settings.tools'] as const);
    const changed = new Map([['settings', { fingerprint, at: 5 }]] as const);
    const read = readPartsNote(
      JSON.parse(JSON.stringify(partsNoteFile(waiting, changed))),
    );
    assert.deepEqual([...read.waiting].sort(), [...waiting].sort());
    assert.deepEqual([...read.changed], [...changed]);
  });

  test('a damaged or forged one gives nothing it doesn’t know', () => {
    for (const raw of [
      null,
      [],
      'text',
      { v: 2, waiting: ['learnt.launcher'] },
    ]) {
      const read = readPartsNote(raw);
      assert.equal(read.waiting.size, 0);
      assert.equal(read.changed.size, 0);
    }
    const read = readPartsNote({
      v: 1,
      waiting: [
        'learnt.launcher',
        'learnt.tools',
        'other',
        7,
        'learnt.launcher',
      ],
      changed: {
        settings: { fingerprint: 'short', at: 1 },
        thisMac: { digest: 'a'.repeat(64), at: 2 },
        learnt: { fingerprint, at: -1 },
        shortcuts: { fingerprint, at: 3 },
        __proto__: { fingerprint, at: 4 },
        later: { fingerprint, at: 5 },
      },
    });
    assert.deepEqual([...read.waiting], ['learnt.launcher']);
    assert.deepEqual(
      [...read.changed],
      [['shortcuts', { fingerprint, at: 3 }]],
    );
  });
});
