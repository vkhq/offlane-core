import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { LauncherStore } from '../../main/launcher/store';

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
  });
  store.setSettings({ hotkey: 'Control+Alt+L' });
  store.setSettings({ enabled: false });
  store.setSettings({ useFinderSelection: true });
  store.flush();
  // As the next launch reads them.
  assert.deepEqual(new LauncherStore(filePath, () => t0).getSettings(), {
    enabled: false,
    hotkey: 'Control+Alt+L',
    useFinderSelection: true,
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
      settings: { enabled: 'yes', hotkey: 'Shift+L', useFinderSelection: 1 },
    }),
  );
  assert.deepEqual(new LauncherStore(filePath, () => t0).getSettings(), {
    enabled: true,
    hotkey: 'Alt+Space',
    useFinderSelection: false,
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
  store.reset();
  assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), {
    v: 1,
    frecency: {},
    affinity: {},
    kindAffinity: {},
    settings: {},
  });
  assert.deepEqual(store.getSettings(), {
    enabled: true,
    hotkey: 'Alt+Space',
    useFinderSelection: false,
  });
});
