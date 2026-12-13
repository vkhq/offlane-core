import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { DEFAULT_EXCLUDED } from '../../shared/launcher/clipboard';
import { LauncherStore } from '../../src/launcher/store';

const dir = mkdtempSync(path.join(tmpdir(), 'launcher-store-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const t0 = Date.UTC(2026, 10, 1);
let file = 0;
const newFile = () => path.join(dir, `launcher-${++file}.json`);

test('records a use, and writes launcher.json on flush', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  store.recordUse('tool:compress-video', 'Comp', 1);
  store.flush();
  const written = JSON.parse(readFileSync(filePath, 'utf8'));
  assert.equal(written.v, 1);
  assert.deepEqual(written.frecency, { 'tool:compress-video': [1, t0] });
  assert.deepEqual(Object.keys(written.affinity), ['c', 'co', 'com', 'comp']);
  assert.deepEqual(written.affinity.c, { 'tool:compress-video': [1, t0] });
  assert.deepEqual(written.settings, {});
});

test('what was written is read back by the next launch', () => {
  const filePath = newFile();
  const first = new LauncherStore(filePath, () => t0);
  first.recordUse('command:history', '', 1);
  first.recordUse('command:history', '', 1);
  first.flush();
  const second = new LauncherStore(filePath, () => t0);
  assert.deepEqual(second.snapshot().frecency, {
    'command:history': [2, t0],
  });
});

test('a file of another version, or a corrupt one, starts fresh', () => {
  for (const contents of [
    JSON.stringify({ v: 2, frecency: { 'tool:a': [5, t0] } }),
    '{ not json',
    '[]',
  ]) {
    const filePath = newFile();
    writeFileSync(filePath, contents);
    const store = new LauncherStore(filePath, () => t0);
    assert.deepEqual(store.snapshot().frecency, {}, contents);
  }
});

test('entries that are not [score, time] are dropped on read', () => {
  const filePath = newFile();
  writeFileSync(
    filePath,
    JSON.stringify({
      v: 1,
      frecency: { 'tool:good': [1, t0], 'tool:bad': 'x', 'tool:neg': [-1, t0] },
      affinity: {
        t: { 'tool:good': [1, t0] },
        toolong: { 'tool:good': [1, t0] },
      },
      settings: {},
    }),
  );
  const data = new LauncherStore(filePath, () => t0).snapshot();
  assert.deepEqual(Object.keys(data.frecency), ['tool:good']);
  assert.deepEqual(Object.keys(data.affinity), ['t']);
});

test('reset forgets everything', () => {
  const store = new LauncherStore(newFile(), () => t0);
  store.recordUse('tool:a', 'a', 1);
  store.reset();
  assert.deepEqual(store.snapshot().frecency, {});
  assert.deepEqual(store.snapshot().affinity, {});
  // Writes now, rather than a second later after the folder is gone.
  store.flush();
});

test('snapshot is a copy', () => {
  const store = new LauncherStore(newFile(), () => t0);
  store.recordUse('tool:a', '', 1);
  store.snapshot().frecency['tool:a'] = [99, t0];
  assert.deepEqual(store.snapshot().frecency['tool:a'], [1, t0]);
  store.flush();
});

test('forget drops one item from frecency and every prefix', () => {
  const store = new LauncherStore(newFile(), () => t0);
  store.recordUse('tool:trim-video', 'trim', 1);
  store.recordUse('tool:trim-audio', 'tri', 1);
  store.forget('tool:trim-video');
  const { frecency, affinity } = store.snapshot();
  assert.deepEqual(Object.keys(frecency), ['tool:trim-audio']);
  // "t", "tr", "tri" still lead to Trim Audio; "trim" led only to Trim
  // Video, so it goes.
  assert.deepEqual(Object.keys(affinity).sort(), ['t', 'tr', 'tri']);
  for (const table of Object.values(affinity)) {
    assert.deepEqual(Object.keys(table), ['tool:trim-audio']);
  }
  store.flush();
});

test('settings default to on and ⌥Space, and keep what is changed', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  assert.deepEqual(store.getSettings(), {
    enabled: true,
    hotkey: 'Alt+Space',
    useFinderSelection: false,
    showInMenuBar: true,
    showOn: 'cursor',
    notifyRuns: true,
    clipboardHistory: {
      enabled: false,
      retentionDays: 30,
      excludedApps: [...DEFAULT_EXCLUDED],
      tidyLinks: false,
      clearAfterMinutes: 0,
      clearOnLock: false,
      persist: 'disk',
    },
    scriptsFolder: null,
    returnOnFile: 'open',
    saveResults: 'folder',
    confirmSeconds: 2,
    justNow: false,
    screenshotFinder: false,
    fileIndex: false,
    fileIndexFullDisk: false,
    fileIndexFolders: [],
    quitAllKeep: [],
    moveKeys: { ctrlNP: true, ctrlJK: false },
    decimalSeparator: 'system',
    windowGap: 0,
    screenEdgeGap: 0,
    gridColumns: 6,
    gridRows: 4,
    returnAfter: 0,
    escapeKey: 'clear-first',
    interfaceSize: 'default',
    slimStart: false,
    matchStrictness: 'default',
    faviconSource: 'none',
    noMatchRows: { order: [], hidden: [] },
    inputSource: null,
    bluetoothOffAsleep: false,
    installFromDiskImages: false,
    menuBarGauges: [],
    systemAlerts: { disk: true, battery: true, cpu: true },
    closeLastWindowQuits: false,
    lastWindowKeep: [],
    dismissNotifications: false,
    activityHistory: true,
    externalBrightness: false,
    speakToType: false,
    speakToTypeKey: null,
    speakToTypeMicrophone: null,
    speakToTypeEngine: null,
    speakToTypeVocabulary: [],
    speakToTypeHistory: true,
    speakToTypeSounds: true,
  });
  store.setSettings({ hotkey: 'Control+Alt+L' });
  store.setSettings({ enabled: false });
  store.setSettings({ useFinderSelection: true });
  store.setSettings({ showInMenuBar: false });
  store.setSettings({ showOn: 'key-window' });
  store.setSettings({ screenshotFinder: true });
  store.setSettings({ fileIndex: true });
  // Each folder kept once, as a clean path: never the whole disk, nor one
  // that isn't absolute.
  store.setSettings({
    fileIndexFolders: [
      '/Volumes/Archive',
      '/Volumes/Archive/',
      '/',
      'Work',
      '/Users/someone/../other',
      '/Users/someone/Work',
    ],
  });
  const excludedApps = [{ bundleId: 'com.example.vault', name: 'Vault' }];
  store.setSettings({
    clipboardHistory: {
      enabled: true,
      retentionDays: 7,
      excludedApps,
      tidyLinks: true,
      clearAfterMinutes: 5,
      clearOnLock: true,
      persist: 'memory',
    },
  });
  store.flush();
  // As the next launch reads them.
  assert.deepEqual(new LauncherStore(filePath, () => t0).getSettings(), {
    enabled: false,
    hotkey: 'Control+Alt+L',
    useFinderSelection: true,
    showInMenuBar: false,
    showOn: 'key-window',
    notifyRuns: true,
    clipboardHistory: {
      enabled: true,
      retentionDays: 7,
      excludedApps,
      tidyLinks: true,
      clearAfterMinutes: 5,
      clearOnLock: true,
      persist: 'memory',
    },
    scriptsFolder: null,
    returnOnFile: 'open',
    saveResults: 'folder',
    confirmSeconds: 2,
    justNow: false,
    screenshotFinder: true,
    fileIndex: true,
    fileIndexFullDisk: false,
    fileIndexFolders: ['/Volumes/Archive', '/Users/someone/Work'],
    quitAllKeep: [],
    moveKeys: { ctrlNP: true, ctrlJK: false },
    decimalSeparator: 'system',
    windowGap: 0,
    screenEdgeGap: 0,
    gridColumns: 6,
    gridRows: 4,
    returnAfter: 0,
    escapeKey: 'clear-first',
    interfaceSize: 'default',
    slimStart: false,
    matchStrictness: 'default',
    faviconSource: 'none',
    noMatchRows: { order: [], hidden: [] },
    inputSource: null,
    bluetoothOffAsleep: false,
    installFromDiskImages: false,
    menuBarGauges: [],
    systemAlerts: { disk: true, battery: true, cpu: true },
    closeLastWindowQuits: false,
    lastWindowKeep: [],
    dismissNotifications: false,
    activityHistory: true,
    externalBrightness: false,
    speakToType: false,
    speakToTypeKey: null,
    speakToTypeMicrophone: null,
    speakToTypeEngine: null,
    speakToTypeVocabulary: [],
    speakToTypeHistory: true,
    speakToTypeSounds: true,
  });
});

test('bad settings on disk fall back to the defaults', () => {
  const filePath = newFile();
  writeFileSync(
    filePath,
    JSON.stringify({
      v: 1,
      frecency: {},
      affinity: {},
      settings: {
        enabled: 'yes',
        hotkey: 'Shift+L',
        useFinderSelection: 1,
        showInMenuBar: 'no',
        screenshotFinder: 'yes',
        fileIndex: 'yes',
        fileIndexFolders: '/Volumes/Archive',
        clipboardHistory: { enabled: 'yes', retentionDays: 7 },
      },
    }),
  );
  assert.deepEqual(new LauncherStore(filePath, () => t0).getSettings(), {
    enabled: true,
    hotkey: 'Alt+Space',
    useFinderSelection: false,
    showInMenuBar: true,
    showOn: 'cursor',
    notifyRuns: true,
    clipboardHistory: {
      enabled: false,
      retentionDays: 30,
      excludedApps: [...DEFAULT_EXCLUDED],
      tidyLinks: false,
      clearAfterMinutes: 0,
      clearOnLock: false,
      persist: 'disk',
    },
    scriptsFolder: null,
    returnOnFile: 'open',
    saveResults: 'folder',
    confirmSeconds: 2,
    justNow: false,
    screenshotFinder: false,
    fileIndex: false,
    fileIndexFullDisk: false,
    fileIndexFolders: [],
    quitAllKeep: [],
    moveKeys: { ctrlNP: true, ctrlJK: false },
    decimalSeparator: 'system',
    windowGap: 0,
    screenEdgeGap: 0,
    gridColumns: 6,
    gridRows: 4,
    returnAfter: 0,
    escapeKey: 'clear-first',
    interfaceSize: 'default',
    slimStart: false,
    matchStrictness: 'default',
    faviconSource: 'none',
    noMatchRows: { order: [], hidden: [] },
    inputSource: null,
    bluetoothOffAsleep: false,
    installFromDiskImages: false,
    menuBarGauges: [],
    systemAlerts: { disk: true, battery: true, cpu: true },
    closeLastWindowQuits: false,
    lastWindowKeep: [],
    dismissNotifications: false,
    activityHistory: true,
    externalBrightness: false,
    speakToType: false,
    speakToTypeKey: null,
    speakToTypeMicrophone: null,
    speakToTypeEngine: null,
    speakToTypeVocabulary: [],
    speakToTypeHistory: true,
    speakToTypeSounds: true,
  });
});

test('clearLearning forgets use but keeps the settings', () => {
  const store = new LauncherStore(newFile(), () => t0);
  store.setSettings({ hotkey: 'Control+Alt+L' });
  store.recordUse('tool:a', 'a', 1);
  store.clearLearning();
  const data = store.snapshot();
  assert.deepEqual(data.frecency, {});
  assert.deepEqual(data.affinity, {});
  assert.equal(store.getSettings().hotkey, 'Control+Alt+L');
  store.flush();
});

test('which tools a kind of file is opened in is kept, and forgotten on Reset', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  store.recordKind('video', 'trim-video');
  store.recordKind('video', 'trim-video');
  store.recordKind('pdf', 'merge-pdfs');
  store.flush();
  const again = new LauncherStore(filePath, () => t0);
  assert.deepEqual(again.kindUse('video'), { 'trim-video': [2, t0] });
  assert.deepEqual(again.kindUse('image'), {});
  again.clearLearning();
  assert.deepEqual(again.kindUse('video'), {});
  again.flush();
});

test('a whole action is learnt beside its tool, and done last is known', () => {
  let now = t0;
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => now);
  store.recordKind('audio', 'convert-audio', 'wav');
  now += 1000;
  store.recordKind('audio', 'trim-audio');
  assert.deepEqual(store.kindUse('audio'), {
    'convert-audio': [1, t0],
    'convert-audio:wav': [1, t0],
    'trim-audio': [1, t0 + 1000],
  });
  assert.equal(store.lastKind('audio'), 'trim-audio');
  now += 1000;
  store.recordKind('audio', 'convert-audio', 'mp3');
  // Both at once: the choice, the more of what was done.
  assert.equal(store.lastKind('audio'), 'convert-audio:mp3');
  assert.equal(store.lastKind('video'), undefined);
  // Never a file's name, nor a kind there isn't.
  store.recordKind('audio', 'convert-audio', '/Users/me/a.wav');
  store.recordKind('files', 'trim-audio');
  assert.ok(
    Object.keys(store.kindUse('audio')).every((key) => !key.includes('/')),
  );
  assert.deepEqual(store.kindUse('files'), {});
  store.flush();
});

test('what was learnt of kinds is checked as it is read', () => {
  const filePath = newFile();
  writeFileSync(
    filePath,
    JSON.stringify({
      v: 1,
      frecency: {},
      affinity: {},
      kindAffinity: {
        audio: {
          'convert-audio:wav': [1, t0],
          'convert-audio:/Users/me/song.wav': [1, t0],
          'Convert Audio': [1, t0],
          'trim-audio': 'often',
        },
        nonsense: { 'trim-audio': [1, t0] },
      },
      settings: {},
    }),
  );
  const store = new LauncherStore(filePath, () => t0);
  assert.deepEqual(store.kindUse('audio'), { 'convert-audio:wav': [1, t0] });
  assert.deepEqual(store.kindUse('nonsense'), {});
});

test('a launcher.json from before kinds were kept still loads', () => {
  const filePath = newFile();
  writeFileSync(
    filePath,
    JSON.stringify({
      v: 1,
      frecency: { 'tool:a': [1, t0] },
      affinity: {},
      settings: {},
    }),
  );
  const store = new LauncherStore(filePath, () => t0);
  assert.deepEqual(store.kindUse('video'), {});
  assert.deepEqual(store.snapshot().frecency, { 'tool:a': [1, t0] });
});

test('reset forgets everything, settings too, at once', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  store.setSettings({ hotkey: 'Control+Alt+L', useFinderSelection: true });
  store.recordUse('tool:a', 'a', 1);
  store.recordKind('video', 'trim-video');
  store.recordColour('#e5432a');
  store.savePins(
    { items: ['tool:a'], actions: { video: ['mute-video'] } },
    { items: ['command:history'], actions: ['trim-video'] },
  );
  store.reset();
  assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), {
    v: 1,
    frecency: {},
    affinity: {},
    kindAffinity: {},
    calcHistory: [],
    quicklinks: [],
    bindings: {},
    jobs: [],
    scriptApprovals: {},
    settings: {},
    pins: { items: [], actions: {} },
    hidden: { items: [], actions: [] },
    hints: { done: [], opens: 0 },
    walkthrough: { done: false, step: 'hotkey', tried: [] },
    translate: { pairs: [] },
    characters: { recents: [], own: {}, tone: null },
    reshapes: [],
    schemes: { chosen: 'offlane', appearance: 'dark', custom: [] },
    displays: [],
    colours: [],
    idleCloser: { minutes: 60, apps: [] },
    workSessions: { lists: [], running: null, history: [] },
    sound: { cycle: [], speakerVolume: null, micsMuted: false, saved: [] },
    windowSets: { layouts: [], commands: [] },
    switches: [],
    services: [],
    held: [],
  });
  assert.deepEqual(store.getSettings(), {
    enabled: true,
    hotkey: 'Alt+Space',
    useFinderSelection: false,
    showInMenuBar: true,
    showOn: 'cursor',
    notifyRuns: true,
    clipboardHistory: {
      enabled: false,
      retentionDays: 30,
      excludedApps: [...DEFAULT_EXCLUDED],
      tidyLinks: false,
      clearAfterMinutes: 0,
      clearOnLock: false,
      persist: 'disk',
    },
    scriptsFolder: null,
    returnOnFile: 'open',
    saveResults: 'folder',
    confirmSeconds: 2,
    justNow: false,
    screenshotFinder: false,
    fileIndex: false,
    fileIndexFullDisk: false,
    fileIndexFolders: [],
    quitAllKeep: [],
    moveKeys: { ctrlNP: true, ctrlJK: false },
    decimalSeparator: 'system',
    windowGap: 0,
    screenEdgeGap: 0,
    gridColumns: 6,
    gridRows: 4,
    returnAfter: 0,
    escapeKey: 'clear-first',
    interfaceSize: 'default',
    slimStart: false,
    matchStrictness: 'default',
    faviconSource: 'none',
    noMatchRows: { order: [], hidden: [] },
    inputSource: null,
    bluetoothOffAsleep: false,
    installFromDiskImages: false,
    menuBarGauges: [],
    systemAlerts: { disk: true, battery: true, cpu: true },
    closeLastWindowQuits: false,
    lastWindowKeep: [],
    dismissNotifications: false,
    activityHistory: true,
    externalBrightness: false,
    speakToType: false,
    speakToTypeKey: null,
    speakToTypeMicrophone: null,
    speakToTypeEngine: null,
    speakToTypeVocabulary: [],
    speakToTypeHistory: true,
    speakToTypeSounds: true,
  });
});

const sum = (n: number) => ({
  result: `${n}`,
  copy: `${n}`,
  expression: `${n} + 0`,
});

test('keeps the last 50 calculations, the latest first, each once', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  for (let n = 1; n <= 60; n += 1) store.recordCalc(sum(n));
  store.recordCalc(sum(30));
  const kept = store.calcHistory();
  assert.equal(kept.length, 50);
  assert.deepEqual(
    kept.slice(0, 3).map(({ result }) => result),
    ['30', '60', '59'],
  );
  assert.equal(kept.filter(({ result }) => result === '30').length, 1);
  assert.equal(new Set(kept.map(({ at }) => at)).size, 50);
  assert.equal(store.calcEntry(`calc:${kept[1].at}`)?.result, '60');
  assert.equal(store.calcEntry('calc:1'), undefined);
  store.flush();
  assert.deepEqual(new LauncherStore(filePath).calcHistory(), kept);
  store.clearLearning();
  assert.deepEqual(store.calcHistory(), []);
  store.flush();
});

test('keeps the colours picked, read back, and forgotten by Reset Learning', () => {
  const filePath = newFile();
  let now = t0;
  const store = new LauncherStore(filePath, () => (now += 1000));
  for (let n = 0; n < 12; n += 1) {
    store.recordColour(`#0000${n.toString(16).padStart(2, '0')}`);
  }
  store.recordColour('#000005');
  store.recordColour('not a colour');
  const kept = store.colours();
  assert.equal(kept.length, 10);
  assert.deepEqual(
    kept.slice(0, 3).map(({ hex }) => hex),
    ['#000005', '#00000b', '#00000a'],
  );
  store.flush();
  assert.deepEqual(new LauncherStore(filePath).colours(), kept);
  store.clearLearning();
  assert.deepEqual(store.colours(), []);
  store.flush();
  assert.deepEqual(new LauncherStore(filePath).colours(), []);
});

test('kept calculations that aren’t are dropped', () => {
  const filePath = newFile();
  const good = { ...sum(4), at: 5 };
  writeFileSync(
    filePath,
    JSON.stringify({
      v: 1,
      calcHistory: [
        'x',
        null,
        good,
        good,
        { ...sum(5) },
        { ...sum(6), at: 'now' },
        { ...sum(7), copy: 'a\nb', at: 7 },
      ],
    }),
  );
  assert.deepEqual(new LauncherStore(filePath).calcHistory(), [good]);
});

test('quicklinks are written at once, read back, and kept by Reset Learning', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  const yt = {
    id: 'a',
    name: 'YouTube',
    template: 'https://e.com/{query}',
    alias: 'yt',
  };
  store.saveQuicklink(yt);
  store.saveQuicklink({ id: 'b', name: 'Home', template: '~/' });
  store.saveQuicklink({ ...yt, name: 'Tube' });
  store.recordUse('quicklink:b', '', 1);
  const kept = new LauncherStore(filePath).quicklinks();
  assert.deepEqual(
    kept.map(({ name }) => name),
    ['Tube', 'Home'],
  );
  store.clearLearning();
  assert.equal(store.quicklinks().length, 2);
  store.recordUse('quicklink:b', 'h', 1);
  store.removeQuicklink('b');
  assert.deepEqual(store.snapshot().frecency, {});
  assert.deepEqual(new LauncherStore(filePath).quicklinks().length, 1);
});

test('quicklinks that aren’t sound are dropped, and a taken alias', () => {
  const filePath = newFile();
  const good = { id: 'a', name: 'A', template: 'https://e.com', alias: 'x' };
  writeFileSync(
    filePath,
    JSON.stringify({
      v: 1,
      quicklinks: [
        null,
        'x',
        good,
        { ...good, name: 'same id' },
        { ...good, id: 'b' },
        { ...good, id: 'c', template: 'javascript:alert(1)' },
        { ...good, id: '../d' },
        { id: 'e', name: 'E', template: '/tmp', openWith: 'relative.app' },
      ],
    }),
  );
  assert.deepEqual(new LauncherStore(filePath).quicklinks(), [
    good,
    { id: 'b', name: 'A', template: 'https://e.com' },
    { id: 'e', name: 'E', template: '/tmp' },
  ]);
});

test('aliases and hotkeys are written at once, read back and made sound', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  store.saveBinding('tool:a', { alias: 'dl', hotkey: 'Control+Alt+G' });
  store.saveBinding('tool:b', { alias: 'x' });
  store.saveBinding('tool:b', {});
  store.clearLearning();
  store.flush();
  assert.deepEqual(new LauncherStore(filePath).bindings(), {
    'tool:a': { alias: 'dl', hotkey: 'Control+Alt+G' },
  });
  writeFileSync(
    filePath,
    JSON.stringify({
      v: 1,
      quicklinks: [
        { id: 'q', name: 'Q', template: 'https://e.com', alias: 'yt' },
      ],
      bindings: {
        'tool:a': { alias: 'ok', hotkey: 'Control+Alt+G' },
        'tool:b': { alias: 'OK', hotkey: 'Control+Alt+G' },
        'tool:c': { alias: 'YT', hotkey: 'Shift+G' },
        'tool:d': { alias: 'f', hotkey: 'Command+C' },
        'tool:e': null,
        'tool:f': { alias: 5, hotkey: 'Alt+1' },
      },
    }),
  );
  assert.deepEqual(new LauncherStore(filePath).bindings(), {
    'tool:a': { alias: 'ok', hotkey: 'Control+Alt+G' },
    'tool:f': { hotkey: 'Alt+1' },
  });
});

test('deleting a quicklink deletes its hotkey', () => {
  const store = new LauncherStore(newFile(), () => t0);
  store.saveQuicklink({ id: 'q', name: 'Q', template: 'https://e.com' });
  store.saveBinding('quicklink:q', { hotkey: 'Alt+1' });
  store.removeQuicklink('q');
  assert.deepEqual(store.bindings(), {});
});

test('a kept time clipboard history doesn’t offer falls back to its default', () => {
  const filePath = newFile();
  writeFileSync(
    filePath,
    JSON.stringify({
      v: 1,
      settings: {
        clipboardHistory: {
          enabled: true,
          retentionDays: 12,
          // Not on or off: off.
          tidyLinks: 'yes',
          clearAfterMinutes: 2,
          clearOnLock: 'yes',
          // Not a place it can be kept: the database.
          persist: 'cloud',
        },
      },
    }),
  );
  assert.deepEqual(
    new LauncherStore(filePath, () => t0).getSettings().clipboardHistory,
    {
      enabled: true,
      retentionDays: 30,
      excludedApps: [...DEFAULT_EXCLUDED],
      tidyLinks: false,
      clearAfterMinutes: 0,
      clearOnLock: false,
      persist: 'disk',
    },
  );
});

test('scripts’ approvals and folder are read back only if sound, and reset forgets them', () => {
  const filePath = newFile();
  const hash = 'a'.repeat(64);
  writeFileSync(
    filePath,
    JSON.stringify({
      v: 1,
      settings: { scriptsFolder: '/Users/someone/Scripts' },
      scriptApprovals: {
        '/Users/someone/Scripts/a.sh': hash,
        'relative.sh': hash,
        '/Users/someone/Scripts/b.sh': 'not a hash',
      },
      scriptKey: 'not a key',
    }),
  );
  const store = new LauncherStore(filePath, () => t0);
  assert.equal(store.getSettings().scriptsFolder, '/Users/someone/Scripts');
  assert.equal(store.scriptApproval('/Users/someone/Scripts/a.sh'), hash);
  assert.equal(store.scriptApproval('relative.sh'), undefined);
  assert.equal(store.scriptApproval('/Users/someone/Scripts/b.sh'), undefined);
  assert.equal(store.scriptApproval('__proto__'), undefined);
  const key = store.scriptKey(() => 'k'.repeat(43) + '=');
  assert.equal(
    store.scriptKey(() => 'other'),
    key,
  );
  store.approveScript('/Users/someone/Scripts/c.sh', 'b'.repeat(64));
  store.reset();
  assert.equal(store.getSettings().scriptsFolder, null);
  assert.equal(store.scriptApproval('/Users/someone/Scripts/a.sh'), undefined);
  assert.equal(store.scriptApproval('/Users/someone/Scripts/c.sh'), undefined);
  assert.notEqual(
    store.scriptKey(() => 'n'.repeat(43) + '='),
    key,
  );
  store.flush();
});

test('forgets the ranking of every item picked, wherever it was learnt', () => {
  const store = new LauncherStore(newFile(), () => t0);
  store.recordUse('snippet:' + 'a'.repeat(32), 'sig', 1);
  store.recordUse('tool:trim-video', 'tr', 1);
  store.forgetWhere((itemId) => itemId.startsWith('snippet:'));
  const { frecency, affinity } = store.snapshot();
  assert.deepEqual(Object.keys(frecency), ['tool:trim-video']);
  assert.equal(JSON.stringify(affinity).includes('snippet:'), false);
  store.flush();
});

test('the apps Quit All Apps keeps are kept, and only what is an app', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  const notes = { bundleId: 'com.apple.Notes', name: 'Notes' };
  store.setSettings({ quitAllKeep: [notes] });
  store.flush();
  assert.deepEqual(
    new LauncherStore(filePath, () => t0).getSettings().quitAllKeep,
    [notes],
  );
  // Written by something else: what isn't an app is dropped.
  const read = JSON.parse(readFileSync(filePath, 'utf8'));
  read.settings.quitAllKeep = [
    notes,
    { bundleId: 'not an id', name: 'Odd' },
    { bundleId: 'com.example.nameless' },
    'com.apple.Safari',
  ];
  writeFileSync(filePath, JSON.stringify(read));
  assert.deepEqual(
    new LauncherStore(filePath, () => t0).getSettings().quitAllKeep,
    [notes],
  );
  read.settings.quitAllKeep = 'everything';
  writeFileSync(filePath, JSON.stringify(read));
  const odd = new LauncherStore(filePath, () => t0);
  assert.deepEqual(odd.getSettings().quitAllKeep, []);
  // A reset forgets them with the rest.
  odd.setSettings({ quitAllKeep: [notes] });
  odd.reset();
  assert.deepEqual(odd.getSettings().quitAllKeep, []);
});

test('the calculator’s decimal sign is kept, and anything else read is not', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  assert.equal(store.getSettings().decimalSeparator, 'system');
  store.setSettings({ decimalSeparator: 'comma' });
  store.flush();
  assert.equal(
    new LauncherStore(filePath, () => t0).getSettings().decimalSeparator,
    'comma',
  );
  for (const bad of [';', 'Comma', 1, null, ['point']]) {
    const other = newFile();
    writeFileSync(
      other,
      JSON.stringify({ v: 1, settings: { decimalSeparator: bad } }),
    );
    assert.equal(
      new LauncherStore(other, () => t0).getSettings().decimalSeparator,
      'system',
      String(bad),
    );
  }
});

test('Bluetooth off during sleep is kept on, and anything else read is off', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  assert.equal(store.getSettings().bluetoothOffAsleep, false);
  store.setSettings({ bluetoothOffAsleep: true });
  store.flush();
  assert.equal(
    new LauncherStore(filePath, () => t0).getSettings().bluetoothOffAsleep,
    true,
  );
  for (const bad of ['true', 1, null, {}]) {
    const other = newFile();
    writeFileSync(
      other,
      JSON.stringify({ v: 1, settings: { bluetoothOffAsleep: bad } }),
    );
    assert.equal(
      new LauncherStore(other, () => t0).getSettings().bluetoothOffAsleep,
      false,
      String(bad),
    );
  }
});

test('installing from disk images is kept on, and anything else read is off', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  assert.equal(store.getSettings().installFromDiskImages, false);
  store.setSettings({ installFromDiskImages: true });
  store.flush();
  assert.equal(
    new LauncherStore(filePath, () => t0).getSettings().installFromDiskImages,
    true,
  );
  for (const bad of ['true', 1, null, {}]) {
    const other = newFile();
    writeFileSync(
      other,
      JSON.stringify({ v: 1, settings: { installFromDiskImages: bad } }),
    );
    assert.equal(
      new LauncherStore(other, () => t0).getSettings().installFromDiskImages,
      false,
      String(bad),
    );
  }
});

test('the gauges shown and the alerts turned off are kept, and anything else read is as it starts', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  store.setSettings({
    menuBarGauges: ['cpu', 'network'],
    systemAlerts: { disk: true, battery: false, cpu: true },
  });
  store.flush();
  const read = new LauncherStore(filePath, () => t0).getSettings();
  assert.deepEqual(read.menuBarGauges, ['cpu', 'network']);
  assert.deepEqual(read.systemAlerts, {
    disk: true,
    battery: false,
    cpu: true,
  });
  const other = newFile();
  writeFileSync(
    other,
    JSON.stringify({
      v: 1,
      settings: {
        menuBarGauges: ['network', 'gpu', 'cpu', 'cpu'],
        systemAlerts: { disk: 'no', fan: false },
      },
    }),
  );
  const odd = new LauncherStore(other, () => t0).getSettings();
  // Those there are, each once, in their order; alerts as they start.
  assert.deepEqual(odd.menuBarGauges, ['cpu', 'network']);
  assert.deepEqual(odd.systemAlerts, { disk: true, battery: true, cpu: true });
  for (const bad of ['cpu', 5, null, {}]) {
    const third = newFile();
    writeFileSync(
      third,
      JSON.stringify({ v: 1, settings: { menuBarGauges: bad } }),
    );
    assert.deepEqual(
      new LauncherStore(third, () => t0).getSettings().menuBarGauges,
      [],
      String(bad),
    );
  }
});

test('the panel’s later settings are kept, and anything else read is as it starts', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  store.setSettings({
    showOn: 'main',
    returnAfter: 'never',
    escapeKey: 'close',
    interfaceSize: 'small',
    slimStart: true,
    matchStrictness: 'loose',
    faviconSource: 'site',
    noMatchRows: { order: ['fallback:maps'], hidden: ['fallback:google'] },
    inputSource: 'com.apple.keylayout.ABC',
  });
  store.flush();
  const read = new LauncherStore(filePath, () => t0);
  const kept = read.getSettings();
  assert.equal(kept.showOn, 'main');
  assert.equal(kept.returnAfter, 'never');
  assert.equal(kept.escapeKey, 'close');
  assert.equal(kept.interfaceSize, 'small');
  assert.equal(kept.slimStart, true);
  assert.equal(kept.matchStrictness, 'loose');
  assert.equal(kept.faviconSource, 'site');
  assert.deepEqual(kept.noMatchRows, {
    order: ['fallback:maps'],
    hidden: ['fallback:google'],
  });
  assert.equal(kept.inputSource, 'com.apple.keylayout.ABC');
  // Ranking in main is as strict as the setting.
  assert.equal(read.learnt().strictness, 'loose');
  assert.equal(
    new LauncherStore(newFile(), () => t0).learnt().strictness,
    'default',
  );
  // What is handed out is a copy: changing it changes nothing kept.
  kept.noMatchRows.hidden.push('fallback:maps');
  assert.deepEqual(read.getSettings().noMatchRows.hidden, ['fallback:google']);

  const other = newFile();
  writeFileSync(
    other,
    JSON.stringify({
      v: 1,
      settings: {
        showOn: 'primary',
        returnAfter: 45,
        escapeKey: 'hide',
        interfaceSize: 2,
        slimStart: 'yes',
        matchStrictness: 'exact',
        faviconSource: 'https://example.com/',
        noMatchRows: { order: ['../etc'], hidden: 'all' },
        inputSource: 'not an id',
      },
    }),
  );
  const odd = new LauncherStore(other, () => t0).getSettings();
  assert.equal(odd.showOn, 'cursor');
  assert.equal(odd.returnAfter, 0);
  assert.equal(odd.escapeKey, 'clear-first');
  assert.equal(odd.interfaceSize, 'default');
  assert.equal(odd.slimStart, false);
  assert.equal(odd.matchStrictness, 'default');
  // Nothing is asked for over the network unless a source was chosen.
  assert.equal(odd.faviconSource, 'none');
  assert.deepEqual(odd.noMatchRows, { order: [], hidden: [] });
  assert.equal(odd.inputSource, null);
  // A source an earlier version offered is no source now: it reads as none,
  // and isn't written back.
  const earlier = newFile();
  writeFileSync(
    earlier,
    JSON.stringify({ v: 1, settings: { faviconSource: 'proxy' } }),
  );
  const before = new LauncherStore(earlier, () => t0);
  assert.equal(before.getSettings().faviconSource, 'none');
  before.setSettings({ slimStart: true });
  before.flush();
  assert.equal(readFileSync(earlier, 'utf8').includes('proxy'), false);
  assert.equal(
    new LauncherStore(earlier, () => t0).getSettings().faviconSource,
    'none',
  );
  // A reset puts each back as it starts.
  read.reset();
  assert.deepEqual(
    read.getSettings(),
    new LauncherStore(newFile(), () => t0).getSettings(),
  );
});

test('the Activity Board’s history starts on, and only off is kept', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  assert.equal(store.getSettings().activityHistory, true);
  store.setSettings({ activityHistory: false });
  store.flush();
  assert.equal(
    new LauncherStore(filePath, () => t0).getSettings().activityHistory,
    false,
  );
  for (const bad of ['false', 0, null, {}]) {
    const other = newFile();
    writeFileSync(
      other,
      JSON.stringify({ v: 1, settings: { activityHistory: bad } }),
    );
    assert.equal(
      new LauncherStore(other, () => t0).getSettings().activityHistory,
      true,
      String(bad),
    );
  }
});

test('External Display Brightness is kept on, and anything else read is off', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  assert.equal(store.getSettings().externalBrightness, false);
  store.setSettings({ externalBrightness: true });
  store.flush();
  assert.equal(
    new LauncherStore(filePath, () => t0).getSettings().externalBrightness,
    true,
  );
  for (const bad of ['true', 1, null, {}]) {
    const other = newFile();
    writeFileSync(
      other,
      JSON.stringify({ v: 1, settings: { externalBrightness: bad } }),
    );
    assert.equal(
      new LauncherStore(other, () => t0).getSettings().externalBrightness,
      false,
      String(bad),
    );
  }
  // A reset turns it off.
  store.reset();
  assert.equal(store.getSettings().externalBrightness, false);
});

test('the two Mac-wide switches and the apps left open are kept, and anything else read is off', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  const keep = [{ bundleId: 'com.example.notes', name: 'Notes' }];
  store.setSettings({
    closeLastWindowQuits: true,
    dismissNotifications: true,
    lastWindowKeep: keep,
  });
  store.flush();
  const read = new LauncherStore(filePath, () => t0).getSettings();
  assert.equal(read.closeLastWindowQuits, true);
  assert.equal(read.dismissNotifications, true);
  assert.deepEqual(read.lastWindowKeep, keep);
  for (const bad of ['true', 1, null, {}]) {
    const other = newFile();
    writeFileSync(
      other,
      JSON.stringify({
        v: 1,
        settings: {
          closeLastWindowQuits: bad,
          dismissNotifications: bad,
          lastWindowKeep: bad,
        },
      }),
    );
    const settings = new LauncherStore(other, () => t0).getSettings();
    assert.equal(settings.closeLastWindowQuits, false, String(bad));
    assert.equal(settings.dismissNotifications, false, String(bad));
    assert.deepEqual(settings.lastWindowKeep, [], String(bad));
  }
  // An app with no bundle id to know it by is passed over.
  const odd = newFile();
  writeFileSync(
    odd,
    JSON.stringify({
      v: 1,
      settings: {
        lastWindowKeep: [{ bundleId: '../x y', name: 'X' }, ...keep],
      },
    }),
  );
  assert.deepEqual(
    new LauncherStore(odd, () => t0).getSettings().lastWindowKeep,
    keep,
  );
});

test('Speak to Type is kept with its key and microphone, and anything else read is as it starts', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  assert.equal(store.getSettings().speakToType, false);
  assert.equal(store.getSettings().speakToTypeKey, null);
  assert.equal(store.getSettings().speakToTypeMicrophone, null);
  store.setSettings({
    speakToType: true,
    speakToTypeKey: 'Control+Alt+K',
    speakToTypeMicrophone: 'USBMic',
  });
  store.flush();
  const read = new LauncherStore(filePath, () => t0).getSettings();
  assert.equal(read.speakToType, true);
  assert.equal(read.speakToTypeKey, 'Control+Alt+K');
  assert.equal(read.speakToTypeMicrophone, 'USBMic');
  for (const bad of [
    {
      speakToType: 'true',
      speakToTypeKey: 'Shift+A',
      speakToTypeMicrophone: '',
    },
    { speakToType: 1, speakToTypeKey: 'F24', speakToTypeMicrophone: 7 },
    { speakToType: null, speakToTypeKey: 5, speakToTypeMicrophone: 'a\nb' },
  ]) {
    const other = newFile();
    writeFileSync(other, JSON.stringify({ v: 1, settings: bad }));
    const settings = new LauncherStore(other, () => t0).getSettings();
    assert.equal(settings.speakToType, false, JSON.stringify(bad));
    assert.equal(settings.speakToTypeKey, null, JSON.stringify(bad));
    assert.equal(settings.speakToTypeMicrophone, null, JSON.stringify(bad));
  }
});

test('Speak to Type’s engine and vocabulary are kept, and anything else read is as it starts', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  store.setSettings({
    speakToTypeEngine: 'whisper-base',
    speakToTypeVocabulary: ['Offlane', 'Siobhán'],
  });
  // What getSettings gives is a copy: changing it changes nothing kept.
  store.getSettings().speakToTypeVocabulary.push('changed');
  store.flush();
  const read = new LauncherStore(filePath, () => t0).getSettings();
  assert.equal(read.speakToTypeEngine, 'whisper-base');
  assert.deepEqual(read.speakToTypeVocabulary, ['Offlane', 'Siobhán']);
  for (const bad of [
    { speakToTypeEngine: 'tesseract', speakToTypeVocabulary: 'Offlane' },
    { speakToTypeEngine: 7, speakToTypeVocabulary: ['a\nb'] },
    { speakToTypeEngine: '', speakToTypeVocabulary: [3] },
  ]) {
    const other = newFile();
    writeFileSync(other, JSON.stringify({ v: 1, settings: bad }));
    const settings = new LauncherStore(other, () => t0).getSettings();
    assert.equal(settings.speakToTypeEngine, null, JSON.stringify(bad));
    assert.deepEqual(settings.speakToTypeVocabulary, [], JSON.stringify(bad));
  }
});

test('Speak to Type’s history and sounds start on, are kept off, and anything else read is on', () => {
  const filePath = newFile();
  const store = new LauncherStore(filePath, () => t0);
  assert.equal(store.getSettings().speakToTypeHistory, true);
  assert.equal(store.getSettings().speakToTypeSounds, true);
  store.setSettings({ speakToTypeHistory: false, speakToTypeSounds: false });
  store.flush();
  const read = new LauncherStore(filePath, () => t0).getSettings();
  assert.equal(read.speakToTypeHistory, false);
  assert.equal(read.speakToTypeSounds, false);
  for (const bad of [
    { speakToTypeHistory: 'false', speakToTypeSounds: 0 },
    { speakToTypeHistory: null, speakToTypeSounds: 'off' },
  ]) {
    const other = newFile();
    writeFileSync(other, JSON.stringify({ v: 1, settings: bad }));
    const settings = new LauncherStore(other, () => t0).getSettings();
    assert.equal(settings.speakToTypeHistory, true, JSON.stringify(bad));
    assert.equal(settings.speakToTypeSounds, true, JSON.stringify(bad));
  }
});
