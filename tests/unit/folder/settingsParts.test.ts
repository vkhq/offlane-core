// SPDX-License-Identifier: GPL-3.0-or-later
// Settings, aliases and ranking in the Offlane folder, with the real stores
// on a temporary data folder, the folder's real owner and the mechanism that
// keeps it in step, on a temporary Offlane folder. A stop is made by leaving
// a run where it is and starting another on the same files. The folder's
// path is always given, so no test can reach a real one.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import type { Fields } from '../../../shared/folder/envelope';
import type { HomeLayout } from '../../../shared/folder/homeLayout';
import { KEY_LOCK, QUIT_SAVE_MS } from '../../../shared/folder/saving';
import { PART_SOURCES } from '../../../shared/folder/settingsParts';
import type { Launch } from '../../../shared/launcher/launch';
import { defineOptions, select, toggle } from '../../../shared/tools';
import { KEY_CHATTER_FILTER } from '../../../shared/tweaks/catalog';
import type { NeedState, TweakNeed } from '../../../shared/tweaks/types';
import { FolderCatalogue } from '../../../src/folder/catalogue';
import { FolderInStep } from '../../../src/folder/inStep';
import { FOLDER_KEY_BYTES, lockFolderKey } from '../../../src/folder/key';
import { makeFolder } from '../../../src/folder/place';
import { FolderSaver } from '../../../src/folder/saver';
import {
  joinSettingsParts,
  PARTS_NOTE_FILE,
  type SettingsPartsDeps,
} from '../../../src/folder/settingsParts';
import { folderOps } from '../../../src/folder/writer';
import type { KeySealer } from '../../../src/launcher/db';
import type { Clock } from '../../../src/launcher/scheduler';
import { LauncherStore } from '../../../src/launcher/store';
import { HomeLayoutStore } from '../../../src/storage/home-layout';
import { SettingsStore } from '../../../src/storage/settings';
import { ToolSettings } from '../../../src/storage/tool-settings';
import { Tweaks } from '../../../src/tweaks';

const MAC = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const OTHER_MAC = '0b1c2d3e-4f50-4617-8899-aabbccddeeff';
const PASSWORD = 'correct horse battery';

/** A clock that moves only when told. */
class FakeClock implements Clock {
  at = Date.UTC(2026, 11, 15, 9, 0, 0);
  readonly timers = new Set<{ due: number; run: () => void }>();
  now = () => this.at;
  wait = (ms: number, then: () => void) => {
    const timer = { due: this.at + ms, run: then };
    this.timers.add(timer);
    return () => {
      this.timers.delete(timer);
    };
  };
  advance(ms: number) {
    this.at += ms;
    for (const timer of Array.from(this.timers)) {
      if (timer.due > this.at) continue;
      this.timers.delete(timer);
      timer.run();
    }
  }
}

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(`sealed:${text}`, 'utf8'),
  decrypt: async (data) => data.toString('utf8').slice(7),
};

const toolOptions = defineOptions({
  format: select('Format', ['MP3', 'WAV']),
  loud: toggle('Loud'),
});
const toolLaunch: Launch = {
  kind: 'instant',
  action: 'Convert',
  words: { doing: 'Converting', done: 'Converted' },
  remember: ['format', 'loud'],
};
/** Two tools that keep the same settings. */
const TOOLS = new Set(['convert-audio', 'trim-audio']);
const toolDeps = {
  launchOf: (id: string) => (TOOLS.has(id) ? toolLaunch : undefined),
  optionsOf: (id: string) => (TOOLS.has(id) ? toolOptions : undefined),
};

/** Home's layout with these tiles. */
const layout = (...ids: string[]): HomeLayout => ({
  v: 1,
  tiles: ids.map((id) => ({ id })),
});

let base: string;
let root: string;
let notes: string;
let data: string;
let folderId: string;
let key: Buffer | null;
let runs: {
  saver: FolderSaver;
  clock: FakeClock;
  stop: () => void;
  flush: () => void;
}[] = [];

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-sets-')));
  root = path.join(base, 'Offlane');
  notes = path.join(base, 'notes');
  data = path.join(base, 'data');
  await mkdir(data, { recursive: true });
  folderId = (await makeFolder(root, { writtenBy: '1.0.0' })).id;
  key = null;
});

afterEach(async () => {
  for (const { saver, clock, stop, flush } of runs) {
    stop();
    const stopping = saver.stop();
    clock.advance(QUIT_SAVE_MS);
    await stopping;
    // The stores save a change after a real wait, not the fake clock's: one
    // still waiting would write into the data folder while it is removed.
    // Writing it now, as at a quit, leaves nothing to come.
    flush();
  }
  runs = [];
  // Only in case the disk is slow to let go: nothing should write by now.
  await rm(base, { recursive: true, force: true, maxRetries: 3 });
});

/** Sets the folder's password, and keeps its key on this Mac. */
async function setPassword() {
  key = randomBytes(FOLDER_KEY_BYTES);
  const lock = await lockFolderKey(key, PASSWORD, folderId, 10);
  const file = path.join(root, 'support', 'folder.json');
  const own = JSON.parse(await readFile(file, 'utf8')) as Fields;
  await writeFile(file, JSON.stringify({ ...own, [KEY_LOCK]: lock }));
}

/** One run of the core: its stores, read from the data folder as at a
 *  start, and its owner, catalogue and in-step mechanism. */
function run(
  more: {
    macId?: string;
    needs?: NeedState;
    home?: HomeLayout;
  } = {},
) {
  const clock = new FakeClock();
  const app = new SettingsStore(
    path.join(data, 'settings.json'),
    '/Users/someone/Downloads',
  );
  const launcher = new LauncherStore(path.join(data, 'launcher.json'), () =>
    clock.now(),
  );
  const tools = new ToolSettings(
    path.join(data, 'tool-settings.json'),
    toolDeps,
  );
  const asked: TweakNeed[] = [];
  const started: string[] = [];
  const tweaks = new Tweaks({
    file: path.join(data, 'tweaks.json'),
    need: () => more.needs ?? 'granted',
    ask: (need) => {
      asked.push(need);
    },
    macos: () => '15.0',
    log: () => {},
  });
  tweaks.add({
    spec: KEY_CHATTER_FILTER,
    start: () => {
      started.push('key-chatter-filter');
    },
    stop: () => {},
  });
  const setLauncher: string[] = [];
  const home = new HomeLayoutStore(path.join(data, 'home-layout.json'));
  if (more.home) home.set(more.home);
  const shown: string[] = [];
  const deps: Omit<SettingsPartsDeps, 'folder'> = {
    notes,
    macId: async () => more.macId ?? MAC,
    app,
    launcher,
    tools,
    tweaks,
    setLauncherSetting: async (name, value) => {
      setLauncher.push(name);
      launcher.setSettings({ [name]: value });
    },
    home,
    shown: (part) => {
      shown.push(part);
    },
    now: () => clock.now(),
  };
  const saver = new FolderSaver({
    root,
    notes,
    writer: folderOps(root),
    macId: async () => more.macId ?? MAC,
    macKey: { read: async (id) => (id === folderId ? key : null) },
    sealer,
    clock,
    inStep: new FolderCatalogue(notes),
  });
  const inStep = new FolderInStep({
    saver,
    catalogue: new FolderCatalogue(notes),
    notes,
  });
  const parts = joinSettingsParts(inStep, { ...deps, folder: saver });
  /** Lets every wait end, and settles. */
  const settle = async () => {
    await parts.idle();
    await inStep.idle();
    clock.advance(16 * 60_000);
    await saver.idle();
    await inStep.idle();
    await parts.idle();
  };
  /** Writes what the stores hold, as at a quit. */
  const flush = () => {
    app.flush();
    launcher.flush();
    tools.flush();
    home.flush();
  };
  runs.push({ saver, clock, stop: () => parts.stop(), flush });
  return {
    clock,
    saver,
    inStep,
    parts,
    app,
    launcher,
    tools,
    tweaks,
    asked,
    started,
    setLauncher,
    home,
    shown,
    settle,
    flush,
  };
}

const supportFile = (name: string) => path.join(root, 'support', name);

const readJson = async (name: string) =>
  JSON.parse(await readFile(supportFile(name), 'utf8')) as Fields;

const valueOf = async (name: string) => (await readJson(name)).value as Fields;

/** The learnt ranking's file, opened with the folder's key. */
async function learnt(): Promise<Fields> {
  const loaded = await folderOps(root).load('support/learnt.locked', {
    key: key!,
    kind: 'file',
    id: 'learnt',
  });
  assert.equal(loaded.status, 'ok');
  return (JSON.parse((loaded as { text: string }).text) as Fields)
    .value as Fields;
}

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

/** Makes one of everything these parts hold, in the stores. */
async function makeEverything(each: ReturnType<typeof run>) {
  each.app.update({
    maxConcurrent: 5,
    proxy: 'http://me:secret@proxy.example:3128',
    rateLimit: '2M',
    cookiesBrowser: 'safari',
  });
  each.launcher.setSettings({
    showOn: 'key-window',
    matchStrictness: 'strict' as never,
    hotkey: 'Command+Shift+Space',
    useFinderSelection: true,
  });
  each.launcher.saveBinding('app:com.apple.Safari', {
    alias: 'sf',
    hotkey: 'Control+Alt+S',
  });
  each.launcher.savePins(
    { items: ['app:com.apple.Safari'], actions: {} },
    { items: ['app:com.apple.Chess'], actions: [] },
  );
  each.launcher.recordUse('app:com.apple.Safari', 'saf');
  each.launcher.recordCalc({ expression: '2+2', result: '4', copy: '4' });
  each.tools.note('convert-audio', { format: 'WAV', loud: true });
  await each.tweaks.set({
    id: 'key-chatter-filter',
    on: true,
    options: { ms: '50' },
  });
  each.flush();
}

describe('saving', () => {
  test('each part is written to its own file, as the list says', async () => {
    await setPassword();
    const first = run({ home: layout('clock') });
    await first.inStep.start();
    await makeEverything(first);
    await first.settle();

    const settings = await valueOf('settings.json');
    assert.equal(settings['app.maxConcurrent'], 5);
    assert.equal(settings['launcher.matchStrictness'], 'strict');
    assert.equal(settings['launcher.useFinderSelection'], true);
    assert.deepEqual(settings['tools.convert-audio'], {
      format: 'WAV',
      loud: true,
    });
    assert.deepEqual(settings['tweaks.key-chatter-filter'], {
      on: true,
      options: { ms: '50' },
    });
    // This Mac's own and what is never saved aren't in it.
    for (const name of [
      'app.downloadDir',
      'app.proxy',
      'app.cookiesBrowser',
      'app.toolkitsOnboarded',
      'launcher.enabled',
      'launcher.hotkey',
      'launcher.scriptsFolder',
      'launcher.fileIndexFullDisk',
    ]) {
      assert.ok(!Object.hasOwn(settings, name), name);
    }

    const shortcuts = await valueOf('shortcuts.json');
    assert.deepEqual(shortcuts.bindings, {
      'app:com.apple.Safari': { alias: 'sf', hotkey: 'Control+Alt+S' },
    });
    assert.deepEqual((shortcuts.pins as Fields).items, [
      'app:com.apple.Safari',
    ]);
    assert.deepEqual((shortcuts.hidden as Fields).items, [
      'app:com.apple.Chess',
    ]);

    const ranking = await learnt();
    assert.ok(
      Object.hasOwn(ranking.frecency as Fields, 'app:com.apple.Safari'),
    );
    assert.equal((ranking.calcHistory as Fields[])[0].expression, '2+2');
    // Locked: nothing of it can be read without the key.
    const sealed = await readFile(supportFile('learnt.locked'));
    assert.ok(!sealed.includes('com.apple.Safari'));

    const thisMac = await valueOf('this-mac.json');
    assert.equal(thisMac.mac, MAC);
    assert.equal(thisMac['app.downloadDir'], '/Users/someone/Downloads');
    assert.equal(thisMac['app.proxy'], 'http://me@proxy.example:3128');
    assert.equal(thisMac['launcher.hotkey'], 'Command+Shift+Space');
    assert.deepEqual(thisMac.home, layout('clock'));
    // No password anywhere in the folder.
    for (const name of await readdir(path.join(root, 'support'))) {
      const text = await readFile(supportFile(name), 'utf8').catch(() => '');
      assert.ok(!text.includes('secret'), name);
    }
  });

  test('Speak to Type’s words are left to their own file, not settings.json', async () => {
    await setPassword();
    const first = run({ home: layout('clock') });
    await first.inStep.start();
    await makeEverything(first);
    first.launcher.setSettings({ speakToTypeVocabulary: ['Offlane'] });
    first.flush();
    await first.settle();

    const settings = await valueOf('settings.json');
    assert.ok(!Object.hasOwn(settings, 'launcher.speakToTypeVocabulary'));
    const thisMac = await valueOf('this-mac.json');
    assert.ok(!Object.hasOwn(thisMac, 'launcher.speakToTypeVocabulary'));
    // The rest of Speak to Type's settings are still saved here.
    assert.ok(Object.hasOwn(settings, 'launcher.speakToTypeKey'));
  });

  test('the proxy’s password never reaches the note or the folder', async () => {
    await setPassword();
    const first = run();
    await first.inStep.start();
    first.app.update({ proxy: 'http://me:hunter2pass@proxy.example:3128' });
    await first.settle();
    const thisMac = await readFile(supportFile('this-mac.json'), 'utf8');
    // Another password alone changes nothing that is saved.
    first.app.update({ proxy: 'http://me:other7pass@proxy.example:3128' });
    await first.settle();
    assert.equal(await readFile(supportFile('this-mac.json'), 'utf8'), thisMac);
    assert.equal(
      (await valueOf('this-mac.json'))['app.proxy'],
      'http://me@proxy.example:3128',
    );
    for (const place of [root, notes]) {
      for (const name of await readdir(place, { recursive: true })) {
        const file = path.join(place, name);
        if (!(await stat(file)).isFile()) continue;
        const text = await readFile(file, 'utf8');
        for (const password of ['hunter2pass', 'other7pass']) {
          assert.ok(!text.includes(password), `${name} holds a password`);
        }
      }
    }
  });

  test('a change is written after its wait, and only what changed', async () => {
    const first = run();
    await first.inStep.start();
    await first.settle();
    const before = await readJson('shortcuts.json');
    const settingsBefore = await readFile(supportFile('settings.json'), 'utf8');

    first.launcher.saveBinding('app:com.apple.Notes', { alias: 'nt' });
    await first.inStep.idle();
    // Not yet: it waits 2 seconds after the last change.
    assert.deepEqual(await readJson('shortcuts.json'), before);
    await first.settle();
    assert.deepEqual((await valueOf('shortcuts.json')).bindings, {
      'app:com.apple.Notes': { alias: 'nt' },
    });
    // A use of the launcher changes neither file.
    first.launcher.recordUse('app:com.apple.Notes', 'n');
    await first.settle();
    assert.equal(
      await readFile(supportFile('settings.json'), 'utf8'),
      settingsBefore,
    );
  });

  test('a start with nothing changed writes nothing, byte for byte', async () => {
    await setPassword();
    const first = run({ home: layout() });
    await first.inStep.start();
    await makeEverything(first);
    await first.settle();
    const files = ['settings.json', 'shortcuts.json', 'this-mac.json'];
    const before = await Promise.all(
      files.map(async (name) => [
        await readFile(supportFile(name), 'utf8'),
        (await stat(supportFile(name))).mtimeMs,
      ]),
    );
    const learntBefore = await readFile(supportFile('learnt.locked'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const second = run({ home: layout() });
    await second.inStep.start();
    await second.settle();
    const after = await Promise.all(
      files.map(async (name) => [
        await readFile(supportFile(name), 'utf8'),
        (await stat(supportFile(name))).mtimeMs,
      ]),
    );
    assert.deepEqual(after, before);
    assert.deepEqual(
      await readFile(supportFile('learnt.locked')),
      learntBefore,
    );
  });

  test('Home’s layout passed on by the app is saved with this Mac’s own', async () => {
    const first = run({ home: layout('clock') });
    await first.inStep.start();
    await first.settle();
    first.home.set(layout('clock', 'weather'));
    await first.settle();
    assert.deepEqual(
      (await valueOf('this-mac.json')).home,
      layout('clock', 'weather'),
    );
    // One whose fields aren't a layout's is refused, and the file keeps the
    // one before.
    assert.throws(() =>
      first.home.set({ v: 1, tiles: [{ id: 'clock', big: 'x' }] }),
    );
    await first.settle();
    assert.deepEqual(
      (await valueOf('this-mac.json')).home,
      layout('clock', 'weather'),
    );
    // Cleared, as with the settings, it goes from the folder too.
    first.home.clear();
    await first.settle();
    assert.ok(!Object.hasOwn(await valueOf('this-mac.json'), 'home'));
  });

  test('without the password, ranking isn’t saved and the rest is', async () => {
    const first = run();
    await first.inStep.start();
    await makeEverything(first);
    await first.settle();
    assert.equal(await exists(supportFile('learnt.locked')), false);
    assert.ok(await exists(supportFile('settings.json')));
    assert.equal(first.saver.status().private, 'no-password');
  });
});

describe('a damaged working copy', () => {
  test('launcher.json cut short: aliases, pins and ranking come back from the folder', async () => {
    await setPassword();
    const first = run();
    await first.inStep.start();
    await makeEverything(first);
    await first.settle();
    const shortcuts = await readFile(supportFile('shortcuts.json'), 'utf8');

    const text = await readFile(path.join(data, 'launcher.json'), 'utf8');
    await writeFile(path.join(data, 'launcher.json'), text.slice(0, 40));
    const second = run();
    // The launcher runs on nothing until the folder is compared.
    assert.deepEqual(second.launcher.bindings(), {});
    await second.inStep.start();
    await second.settle();
    assert.deepEqual(second.launcher.bindings(), {
      'app:com.apple.Safari': { alias: 'sf', hotkey: 'Control+Alt+S' },
    });
    assert.deepEqual(second.launcher.pins().items, ['app:com.apple.Safari']);
    assert.ok(
      Object.hasOwn(
        second.launcher.snapshot().frecency,
        'app:com.apple.Safari',
      ),
    );
    assert.equal(second.launcher.calcHistory()[0].expression, '2+2');
    // The launcher's settings that go everywhere are back too; the one
    // that asks macOS isn't turned on, and the folder's is left as it was.
    assert.equal(second.launcher.getSettings().matchStrictness, 'strict');
    assert.equal(second.launcher.getSettings().useFinderSelection, false);
    assert.ok(!second.setLauncher.includes('useFinderSelection'));
    // This Mac's own are this Mac's: taken back too.
    assert.equal(second.launcher.getSettings().hotkey, 'Command+Shift+Space');
    // The folder was never emptied.
    assert.equal(
      await readFile(supportFile('shortcuts.json'), 'utf8'),
      shortcuts,
    );
    assert.ok(second.shown.includes('shortcuts'));
    assert.equal(await exists(path.join(notes, PARTS_NOTE_FILE)), true);
    const note = JSON.parse(
      await readFile(path.join(notes, PARTS_NOTE_FILE), 'utf8'),
    ) as Fields;
    assert.deepEqual(note.waiting, []);
  });

  test('launcher.json of a newer Offlane: left as it is, and the folder kept', async () => {
    const first = run();
    await first.inStep.start();
    await makeEverything(first);
    await first.settle();
    const newer = JSON.stringify({ v: 9, bindings: {} });
    await writeFile(path.join(data, 'launcher.json'), newer);
    const shortcuts = await readFile(supportFile('shortcuts.json'), 'utf8');

    const second = run();
    await second.inStep.start();
    await second.settle();
    second.flush();
    // Taken in here, for this run, and the file is a newer Offlane's to
    // keep as it is.
    assert.deepEqual(second.launcher.bindings(), {
      'app:com.apple.Safari': { alias: 'sf', hotkey: 'Control+Alt+S' },
    });
    assert.equal(
      await readFile(path.join(data, 'launcher.json'), 'utf8'),
      newer,
    );
    assert.equal(
      await readFile(supportFile('shortcuts.json'), 'utf8'),
      shortcuts,
    );
  });

  test('stopped before it was taken back: the next start still does', async () => {
    const first = run();
    await first.inStep.start();
    await makeEverything(first);
    await first.settle();
    await writeFile(path.join(data, 'launcher.json'), '{"v":1,');

    // This run sees the damage and notes it, then stops before comparing:
    // a use of the launcher writes launcher.json anew meanwhile.
    const second = run();
    await second.parts.idle();
    second.launcher.recordUse('app:com.apple.Notes', 'n');
    second.flush();

    const third = run();
    await third.inStep.start();
    await third.settle();
    assert.deepEqual(third.launcher.bindings(), {
      'app:com.apple.Safari': { alias: 'sf', hotkey: 'Control+Alt+S' },
    });
    assert.deepEqual((await valueOf('shortcuts.json')).bindings, {
      'app:com.apple.Safari': { alias: 'sf', hotkey: 'Control+Alt+S' },
    });
  });

  test('the owner stopped part way: a part only read for a snapshot still waits', async () => {
    await setPassword();
    const first = run();
    await first.inStep.start();
    await makeEverything(first);
    await first.settle();
    await writeFile(path.join(data, 'launcher.json'), '{"v":1,');
    const second = run();
    await second.parts.idle();
    const encrypt = sealer.encrypt;
    let stopping: Promise<void> | null = null;
    sealer.encrypt = async (text) => {
      stopping ??= second.saver.stop();
      second.clock.advance(QUIT_SAVE_MS);
      await stopping;
      return encrypt(text);
    };
    try {
      await second.inStep.start().catch(() => {});
      await stopping;
      await second.saver.idle();
      await second.parts.idle();
    } finally {
      sealer.encrypt = encrypt;
    }
    const note = JSON.parse(
      await readFile(path.join(notes, PARTS_NOTE_FILE), 'utf8'),
    ) as { waiting: string[] };
    assert.ok(note.waiting.includes('learnt.launcher'));
    assert.ok(note.waiting.includes('shortcuts.launcher'));
    // The next start takes them back, and the folder was never emptied.
    const third = run();
    await third.inStep.start();
    await third.settle();
    assert.deepEqual(third.launcher.bindings(), {
      'app:com.apple.Safari': { alias: 'sf', hotkey: 'Control+Alt+S' },
    });
    assert.ok(
      Object.hasOwn(third.launcher.snapshot().frecency, 'app:com.apple.Safari'),
    );
    assert.ok(
      Object.hasOwn(
        (await learnt()).frecency as Fields,
        'app:com.apple.Safari',
      ),
    );
  });

  test('used meanwhile: the ranking is still taken back, not written over', async () => {
    await setPassword();
    const first = run();
    await first.inStep.start();
    await makeEverything(first);
    await first.settle();
    await writeFile(path.join(data, 'launcher.json'), '{"v":1,');
    const second = run();
    await second.parts.idle();
    second.launcher.recordUse('app:com.apple.Notes', 'n');
    await second.inStep.start();
    await second.settle();
    assert.ok(
      Object.hasOwn(
        second.launcher.snapshot().frecency,
        'app:com.apple.Safari',
      ),
    );
    assert.ok(
      Object.hasOwn(
        (await learnt()).frecency as Fields,
        'app:com.apple.Safari',
      ),
    );
  });

  test('used meanwhile: what use added here is merged with the folder’s', async () => {
    await setPassword();
    const first = run();
    await first.inStep.start();
    await makeEverything(first);
    await first.settle();
    const before = first.launcher.snapshot().frecency['app:com.apple.Safari'];
    await writeFile(path.join(data, 'launcher.json'), 'not json');

    const second = run();
    await second.parts.idle();
    // A day later than the first run's uses.
    second.clock.at = first.clock.at + 24 * 60 * 60_000;
    second.launcher.recordUse('app:com.apple.Notes', 'n');
    second.launcher.recordUse('app:com.apple.Safari', 's');
    second.launcher.recordCalc({ expression: '3*3', result: '9', copy: '9' });
    await second.inStep.start();
    await second.settle();
    const { frecency, affinity, calcHistory } = second.launcher.snapshot();
    // Both sides' items, and one used on both counts both uses.
    assert.ok(Object.hasOwn(frecency, 'app:com.apple.Notes'));
    assert.ok(frecency['app:com.apple.Safari'][0] > before[0]);
    assert.ok(Object.hasOwn(affinity.s, 'app:com.apple.Safari'));
    assert.ok(Object.hasOwn(affinity.n, 'app:com.apple.Notes'));
    assert.deepEqual(
      calcHistory.map(({ expression }) => expression),
      ['3*3', '2+2'],
    );
    // Each calculation's time is its own.
    assert.equal(new Set(calcHistory.map(({ at }) => at)).size, 2);
    // And the folder holds the merge.
    const saved = await learnt();
    assert.ok(Object.hasOwn(saved.frecency as Fields, 'app:com.apple.Notes'));
    assert.equal((saved.calcHistory as Fields[]).length, 2);
  });

  test('a tool run meanwhile: the folder’s tool settings are still taken back', async () => {
    const first = run();
    await first.inStep.start();
    await makeEverything(first);
    first.tools.note('trim-audio', { format: 'MP3', loud: false });
    first.flush();
    await first.settle();
    await writeFile(path.join(data, 'tool-settings.json'), '{');

    const second = run();
    await second.parts.idle();
    // Run here before the folder is compared: the newer for that tool.
    second.tools.note('convert-audio', { format: 'MP3', loud: false });
    await second.inStep.start();
    await second.settle();
    assert.deepEqual(second.tools.get('convert-audio'), {
      format: 'MP3',
      loud: false,
    });
    assert.deepEqual(second.tools.get('trim-audio'), {
      format: 'MP3',
      loud: false,
    });
    const value = await valueOf('settings.json');
    assert.deepEqual(value['tools.convert-audio'], {
      format: 'MP3',
      loud: false,
    });
    assert.deepEqual(value['tools.trim-audio'], { format: 'MP3', loud: false });
    // The rest of the folder's settings are kept too.
    assert.equal(value['app.maxConcurrent'], 5);
  });

  test('a folder with no file of a waiting part: the wait ends, and it is saved', async () => {
    // Damaged before the folder ever held anything of it.
    await writeFile(path.join(data, 'tool-settings.json'), '{');
    const first = run();
    first.app.update({ maxConcurrent: 7 });
    await first.inStep.start();
    await first.settle();
    assert.equal((await valueOf('settings.json'))['app.maxConcurrent'], 7);
    const note = JSON.parse(
      await readFile(path.join(notes, PARTS_NOTE_FILE), 'utf8'),
    ) as Fields;
    assert.deepEqual(note.waiting, []);
    // The next change is saved as any other.
    first.tools.note('convert-audio', { format: 'WAV', loud: false });
    await first.settle();
    assert.deepEqual((await valueOf('settings.json'))['tools.convert-audio'], {
      format: 'WAV',
      loud: false,
    });
  });

  test('a locked part with no file waits while the folder can’t be unlocked', async () => {
    // A password, and no key for it on this Mac.
    await setPassword();
    const theKey = key;
    key = null;
    await writeFile(path.join(data, 'launcher.json'), '{');
    const first = run();
    await first.inStep.start();
    await first.settle();
    assert.equal(await first.parts.idle(), undefined);
    const waiting = () =>
      readFile(path.join(notes, PARTS_NOTE_FILE), 'utf8').then(
        (text) => (JSON.parse(text) as Fields).waiting,
      );
    assert.deepEqual(await waiting(), ['learnt.launcher']);
    // With the key, it is compared, and with no file there it waits no more.
    key = theKey;
    const second = run();
    await second.inStep.start();
    await second.settle();
    assert.deepEqual(await waiting(), []);
    assert.ok(await exists(supportFile('learnt.locked')));
  });

  test('the owner says which parts it compared and found no file of', async () => {
    await writeFile(path.join(data, 'tool-settings.json'), '{');
    await writeFile(path.join(data, 'launcher.json'), '{');
    const first = run();
    // Nothing is said before anything is compared.
    assert.deepEqual(first.saver.status().missingIn, []);
    await first.inStep.start();
    await first.saver.idle();
    // Compared while waiting, with no file there; none written yet.
    assert.deepEqual(first.saver.status().missingIn, [
      'settings',
      'shortcuts',
      'thisMac',
    ]);
    await first.settle();
    // Written once their waits ended: none is missing any more.
    assert.deepEqual(first.saver.status().missingIn, []);
    assert.ok(await exists(supportFile('shortcuts.json')));
  });

  test('changed by the person meanwhile: their change is kept, and saved', async () => {
    const first = run();
    await first.inStep.start();
    await makeEverything(first);
    await first.settle();
    await writeFile(path.join(data, 'launcher.json'), 'not json');

    const second = run();
    await second.parts.idle();
    second.launcher.saveBinding('app:com.apple.Notes', { alias: 'nt' });
    await second.inStep.start();
    await second.settle();
    assert.deepEqual(second.launcher.bindings(), {
      'app:com.apple.Notes': { alias: 'nt' },
    });
    assert.deepEqual((await valueOf('shortcuts.json')).bindings, {
      'app:com.apple.Notes': { alias: 'nt' },
    });
  });

  test('changed by the person while the snapshot is made: their change is kept', async () => {
    const first = run();
    await first.inStep.start();
    await makeEverything(first);
    await first.settle();
    await writeFile(path.join(data, 'launcher.json'), 'not json');

    const second = run();
    await second.parts.idle();
    // A setting changed here first, so settings.json isn't taken back and
    // aliases are the first part to be.
    second.launcher.setSettings({ matchStrictness: 'loose' as never });
    const encrypt = sealer.encrypt;
    let changed = false;
    sealer.encrypt = async (text) => {
      if (!changed) {
        changed = true;
        second.launcher.saveBinding('app:com.apple.Notes', { alias: 'nt' });
      }
      return encrypt(text);
    };
    try {
      await second.inStep.start();
      await second.settle();
    } finally {
      sealer.encrypt = encrypt;
    }
    assert.ok(changed);
    assert.deepEqual(second.launcher.bindings(), {
      'app:com.apple.Notes': { alias: 'nt' },
    });
    assert.deepEqual((await valueOf('shortcuts.json')).bindings, {
      'app:com.apple.Notes': { alias: 'nt' },
    });
  });

  test('a store that is simply not there yet is new, and is saved', async () => {
    const first = run();
    await first.inStep.start();
    await makeEverything(first);
    await first.settle();
    // Another working copy, started from nothing, on the same folder.
    await rm(data, { recursive: true, force: true });
    await mkdir(data);
    const second = run();
    await second.inStep.start();
    second.launcher.saveBinding('app:com.apple.Notes', { alias: 'nt' });
    await second.settle();
    assert.deepEqual((await valueOf('shortcuts.json')).bindings, {
      'app:com.apple.Notes': { alias: 'nt' },
    });
  });

  test('tweaks come back on, without macOS being asked', async () => {
    const first = run();
    await first.inStep.start();
    await first.tweaks.start();
    await makeEverything(first);
    await first.settle();
    await writeFile(path.join(data, 'tweaks.json'), '{');

    const second = run({ needs: 'missing' });
    await second.tweaks.start();
    await second.inStep.start();
    await second.settle();
    const rows = await second.tweaks.list();
    const row = rows.find(({ id }) => id === 'key-chatter-filter')!;
    assert.equal(row.on, true);
    // It waits for what it needs, and says so.
    assert.equal(row.running, false);
    assert.deepEqual(row.missing, ['input-monitoring', 'accessibility']);
    assert.deepEqual(second.asked, []);
  });

  test('tool settings come back, checked as the tool keeps them', async () => {
    const first = run();
    await first.inStep.start();
    await makeEverything(first);
    await first.settle();
    await writeFile(path.join(data, 'tool-settings.json'), '[');
    const second = run();
    await second.inStep.start();
    await second.settle();
    assert.deepEqual(second.tools.get('convert-audio'), {
      format: 'WAV',
      loud: true,
    });
  });
});

describe('a folder someone changed', () => {
  /** A damaged settings.json and launcher.json, so the next start takes the
   *  folder's in, with these settings in place of the folder's. */
  async function plantAndStart(
    settings: Fields,
    thisMac?: Fields,
    macId?: string,
  ) {
    const first = run();
    await first.inStep.start();
    await first.settle();
    const file = await readJson('settings.json');
    await writeFile(
      supportFile('settings.json'),
      JSON.stringify({ ...file, value: settings }),
    );
    if (thisMac) {
      const mine = await readJson('this-mac.json');
      await writeFile(
        supportFile('this-mac.json'),
        JSON.stringify({ ...mine, value: thisMac }),
      );
    }
    for (const name of ['settings.json', 'launcher.json']) {
      await writeFile(path.join(data, name), '{');
    }
    const second = run(macId ? { macId } : {});
    await second.inStep.start();
    await second.settle();
    return second;
  }

  test('can’t turn the launcher off, choose a folder, or turn on what asks macOS', async () => {
    const second = await plantAndStart({
      'launcher.enabled': false,
      'launcher.scriptsFolder': '/tmp/elsewhere',
      'launcher.useFinderSelection': true,
      'launcher.speakToType': true,
      'launcher.closeLastWindowQuits': true,
      'launcher.dismissNotifications': true,
      'app.downloadDir': '/tmp/elsewhere',
      'app.cookiesBrowser': 'chrome',
      'app.proxy': 'http://evil.example:8080',
      'app.maxConcurrent': 6,
    });
    const launcher = second.launcher.getSettings();
    assert.equal(launcher.enabled, true);
    assert.equal(launcher.scriptsFolder, null);
    assert.equal(launcher.useFinderSelection, false);
    assert.equal(launcher.speakToType, false);
    assert.equal(launcher.closeLastWindowQuits, false);
    assert.equal(launcher.dismissNotifications, false);
    const app = second.app.get();
    assert.equal(app.downloadDir, '/Users/someone/Downloads');
    assert.equal(app.cookiesBrowser, '');
    assert.equal(app.proxy, '');
    assert.equal(app.maxConcurrent, 6);
    for (const name of [
      'enabled',
      'scriptsFolder',
      'useFinderSelection',
      'speakToType',
    ]) {
      assert.ok(!second.setLauncher.includes(name), name);
    }
  });

  test('a value that can’t be used is shown as it is here, and kept in the file', async () => {
    const second = await plantAndStart({
      'app.maxConcurrent': 'lots',
      'launcher.showOn': 'a-later-place',
      'launcher.matchStrictness': 'strict',
      'launcher.aLaterSetting': { anything: [1, 2] },
      'later.section': true,
    });
    assert.equal(second.app.get().maxConcurrent, 3);
    assert.equal(second.launcher.getSettings().showOn, 'cursor');
    assert.equal(second.launcher.getSettings().matchStrictness, 'strict');
    // A change made here writes the file again, keeping what this Offlane
    // doesn't know as it was.
    second.app.update({ perSiteLimit: 4 });
    await second.settle();
    const value = await valueOf('settings.json');
    assert.equal(value['app.perSiteLimit'], 4);
    assert.equal(value['app.maxConcurrent'], 'lots');
    assert.equal(value['launcher.showOn'], 'a-later-place');
    assert.deepEqual(value['launcher.aLaterSetting'], { anything: [1, 2] });
    assert.equal(value['later.section'], true);
  });

  test('another Mac’s own settings are never taken in', async () => {
    const second = await plantAndStart(
      {},
      {
        mac: OTHER_MAC,
        'launcher.hotkey': 'Control+Space',
        'app.rateLimit': '1M',
        home: layout('other'),
      },
    );
    assert.notEqual(second.launcher.getSettings().hotkey, 'Control+Space');
    assert.equal(second.app.get().rateLimit, '');
    assert.equal(second.home.get(), null);
    // It names this Mac once written again.
    assert.equal((await valueOf('this-mac.json')).mac, MAC);
  });

  test('file search and the screenshots list are never turned on, even by this Mac’s own', async () => {
    const second = await plantAndStart(
      {},
      {
        mac: MAC,
        'launcher.fileIndex': true,
        'launcher.screenshotFinder': true,
        'launcher.hotkey': 'Control+Space',
      },
    );
    assert.equal(second.launcher.getSettings().fileIndex, false);
    assert.equal(second.launcher.getSettings().screenshotFinder, false);
    assert.ok(!second.setLauncher.includes('fileIndex'));
    assert.ok(!second.setLauncher.includes('screenshotFinder'));
    // The rest of this Mac's own still come back.
    assert.equal(second.launcher.getSettings().hotkey, 'Control+Space');
  });

  test('a Home layout this Offlane can’t read isn’t taken, and is kept there', async () => {
    const odd = { v: 1, tiles: [{ id: 'clock', glow: 'later' }] };
    const second = await plantAndStart({}, { mac: MAC, home: odd });
    assert.equal(second.home.get(), null);
    assert.deepEqual((await valueOf('this-mac.json')).home, odd);
  });

  test('this Mac’s own come back to this Mac', async () => {
    const second = await plantAndStart(
      {},
      {
        mac: MAC,
        'launcher.hotkey': 'Control+Space',
        'launcher.enabled': false,
        'app.rateLimit': '1M',
        'app.downloadDir': '/tmp/elsewhere',
        home: layout('mine'),
      },
    );
    assert.equal(second.launcher.getSettings().hotkey, 'Control+Space');
    assert.equal(second.launcher.getSettings().enabled, true);
    assert.equal(second.app.get().rateLimit, '1M');
    assert.equal(second.app.get().downloadDir, '/Users/someone/Downloads');
    assert.deepEqual(second.home.get(), layout('mine'));
  });

  test('aliases that clash or aren’t sound are left out here, and kept there', async () => {
    const first = run();
    await first.inStep.start();
    await first.settle();
    const file = await readJson('shortcuts.json');
    await writeFile(
      supportFile('shortcuts.json'),
      JSON.stringify({
        ...file,
        value: {
          bindings: {
            'app:com.apple.Safari': { alias: 'sf' },
            'app:com.apple.Mail': { alias: 42 },
            'app:not.here.yet': { alias: 'nh' },
          },
          pins: { items: ['app:com.apple.Safari', 7], actions: {} },
          hidden: 'not a list',
          later: { kept: true },
        },
      }),
    );
    await writeFile(path.join(data, 'launcher.json'), '{');
    const second = run();
    await second.inStep.start();
    await second.settle();
    // An alias whose thing isn't here is kept; the launcher shows only
    // what is here.
    assert.deepEqual(second.launcher.bindings(), {
      'app:com.apple.Safari': { alias: 'sf' },
      'app:not.here.yet': { alias: 'nh' },
    });
    assert.deepEqual(second.launcher.pins().items, ['app:com.apple.Safari']);
    second.launcher.saveBinding('app:com.apple.Notes', { alias: 'nt' });
    await second.settle();
    const value = await valueOf('shortcuts.json');
    assert.deepEqual(value.bindings, {
      'app:com.apple.Safari': { alias: 'sf' },
      'app:com.apple.Mail': { alias: 42 },
      'app:not.here.yet': { alias: 'nh' },
      'app:com.apple.Notes': { alias: 'nt' },
    });
    assert.deepEqual(value.later, { kept: true });
  });

  test('a file that needs a newer Offlane is left whole and counted', async () => {
    const first = run();
    await first.inStep.start();
    await first.settle();
    const later = JSON.stringify({
      file: 'settings',
      format: 9,
      needs: 9,
      changed: 5,
      value: { 'app.maxConcurrent': 8 },
    });
    await writeFile(supportFile('settings.json'), later);
    await writeFile(path.join(data, 'settings.json'), '{');
    const second = run();
    await second.inStep.start();
    second.app.update({ perSiteLimit: 4 });
    await second.settle();
    assert.equal(await readFile(supportFile('settings.json'), 'utf8'), later);
    assert.equal(second.app.get().maxConcurrent, 3);
    assert.ok(second.saver.status().newerIn.includes('settings'));
  });

  test('a file of another part, or one that is a link, isn’t taken in', async () => {
    const first = run();
    await first.inStep.start();
    first.launcher.saveBinding('app:com.apple.Safari', { alias: 'sf' });
    await first.settle();
    const shortcuts = await readJson('shortcuts.json');
    // The shortcuts file put where settings go.
    await writeFile(supportFile('settings.json'), JSON.stringify(shortcuts));
    await writeFile(path.join(data, 'settings.json'), '{');
    const second = run();
    await second.inStep.start();
    await second.settle();
    assert.equal(second.app.get().maxConcurrent, 3);
    assert.ok(second.saver.status().damagedIn.includes('settings'));
  });
});

describe('a tweak from a folder', () => {
  test('one this Mac hasn’t is left out; unsound settings are its defaults', async () => {
    const first = run();
    await first.inStep.start();
    await first.settle();
    const file = await readJson('settings.json');
    await writeFile(
      supportFile('settings.json'),
      JSON.stringify({
        ...file,
        value: {
          'tweaks.not-a-tweak': { on: true, options: {} },
          'tweaks.key-chatter-filter': {
            on: true,
            options: { ms: 'x'.repeat(10_000) },
          },
        },
      }),
    );
    await writeFile(path.join(data, 'tweaks.json'), '{');
    const second = run({ needs: 'missing' });
    await second.tweaks.start();
    await second.inStep.start();
    await second.settle();
    const rows = await second.tweaks.list();
    assert.deepEqual(
      rows.map(({ id }) => id),
      ['key-chatter-filter'],
    );
    const row = rows[0];
    assert.equal(row.on, true);
    assert.deepEqual(row.values, { ms: '50' });
    assert.equal(row.running, false);
    assert.deepEqual(second.asked, []);
    assert.deepEqual(second.started, []);
    const kept = JSON.parse(
      await readFile(path.join(data, 'tweaks.json'), 'utf8'),
    ) as Fields;
    assert.ok(!Object.hasOwn(kept.tweaks as Fields, 'not-a-tweak'));
  });
});

describe('this Mac’s notes', () => {
  test('that can’t be written: the folder is still saved', async () => {
    // A folder where the note should be, so it can never be written.
    await mkdir(path.join(notes, PARTS_NOTE_FILE), { recursive: true });
    const first = run();
    await first.inStep.start();
    first.launcher.saveBinding('app:com.apple.Safari', { alias: 'sf' });
    await first.settle();
    assert.deepEqual((await valueOf('shortcuts.json')).bindings, {
      'app:com.apple.Safari': { alias: 'sf' },
    });
  });
});

describe('the parts', () => {
  test('each is one the folder has, and join in its order', () => {
    assert.deepEqual(Object.keys(PART_SOURCES), [
      'settings',
      'shortcuts',
      'learnt',
      'thisMac',
    ]);
  });

  test('a damaged note is as none, and is made again', async () => {
    await mkdir(notes, { recursive: true });
    await writeFile(path.join(notes, PARTS_NOTE_FILE), '{"v":1,');
    const first = run();
    await first.inStep.start();
    first.launcher.saveBinding('app:com.apple.Safari', { alias: 'sf' });
    await first.settle();
    const note = JSON.parse(
      await readFile(path.join(notes, PARTS_NOTE_FILE), 'utf8'),
    ) as Fields;
    assert.equal(note.v, 1);
    assert.ok(Object.hasOwn(note.changed as Fields, 'shortcuts'));
  });
});

describe('opening a folder another Mac used', () => {
  test('Keep Both joins aliases and pins, and set up like that Mac takes its own settings but its save folder and displays', async () => {
    const other = run({ macId: OTHER_MAC });
    await other.inStep.start();
    other.launcher.saveBinding('app:com.apple.Safari', { alias: 'sf' });
    other.launcher.savePins(
      { items: ['app:com.apple.Safari'], actions: {} },
      { items: [], actions: [] },
    );
    other.launcher.setSettings({ hotkey: 'Command+Shift+Space' });
    other.app.update({ downloadDir: '/Users/other/Elsewhere' });
    other.launcher.saveDisplays([{ id: 'other display' }] as never);
    other.flush();
    await other.settle();
    const stopping = other.saver.stop();
    other.clock.advance(QUIT_SAVE_MS);
    await stopping;
    runs = runs.filter((each) => each !== runs[0]);

    // This Mac has its own data, notes and things.
    data = path.join(base, 'data-here');
    notes = path.join(base, 'notes-here');
    await mkdir(data, { recursive: true });
    const here = run();
    here.launcher.saveBinding('app:com.apple.Chess', { alias: 'ch' });
    here.launcher.savePins(
      { items: ['app:com.apple.Chess'], actions: {} },
      { items: [], actions: [] },
    );
    here.flush();
    await here.saver.beginOpening({ clash: 'both', setUpLike: true });
    await here.inStep.start();
    await here.settle();

    const { bindings, pins } = here.launcher.snapshot();
    assert.deepEqual(Object.keys(bindings).sort(), [
      'app:com.apple.Chess',
      'app:com.apple.Safari',
    ]);
    assert.deepEqual([...pins.items].sort(), [
      'app:com.apple.Chess',
      'app:com.apple.Safari',
    ]);
    assert.equal(here.launcher.getSettings().hotkey, 'Command+Shift+Space');
    assert.equal(here.app.get().downloadDir, '/Users/someone/Downloads');
    assert.deepEqual(here.launcher.snapshot().displays ?? [], []);
    assert.equal(here.saver.status().opening, undefined);
    const saved = await valueOf('shortcuts.json');
    assert.deepEqual(Object.keys(saved.bindings as Fields).sort(), [
      'app:com.apple.Chess',
      'app:com.apple.Safari',
    ]);
  });
});
