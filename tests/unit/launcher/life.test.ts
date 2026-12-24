// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's service in the core's own life: what the core says it is
// doing, the menu's background lines, and, put together for real with a
// stand-in for Electron and no face at all, a timer that came due notifying
// once, a copy made kept in clipboard history, and a script still running
// stopped, with what it started, by the core's shutdown.

import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  connectionOf,
  LOCAL_CONNECTION,
  localOwner,
} from '../../../shared/core/owner';
import type { Job } from '../../../shared/launcher/timers';
import type { ToolkitStatus } from '../../../shared/toolkits';
import type { CallContext } from '../../../src/api/method';
import { composeCore, type Core, type ToolModules } from '../../../src/compose';
import type { CoreElectron } from '../../../src/electron/types';
import { LauncherDatabase } from '../../../src/launcher/database';
import { ClipHistory } from '../../../src/launcher/features/clipboard/history';
import {
  activityOf,
  downloadLines,
  jobsLine,
  LauncherLife,
  type LauncherLifeDeps,
} from '../../../src/launcher/life';
import type { LauncherService } from '../../../src/launcher';
import { INDEX_WORKER_FILE } from '../../../src/launcher/fileIndex/client';
import { RecipeStore } from '../../../src/recipes/store';
import { REAL_ENTRY, startIndexChild } from '../../fakes/indexChild';
import { realTools } from '../recipes/tools';

let home = '';
before(async () => {
  // As it really is: macOS's temporary folder is reached through a link.
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-life-')));
});
const cleanups: (() => unknown)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  // A setting changed as a core stopped is still written a second later, and
  // can land while the folder goes: it is tried again until it has.
  await rm(home, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits up to `ms` for `ready`; whether it came. */
async function until(ready: () => boolean, ms = 5000): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 20) {
    if (ready()) return true;
    await wait(20);
  }
  return ready();
}

// --- In words ----------------------------------------------------------------

describe('what the launcher is doing, in words', () => {
  test('clipboard history on or paused, and timers running', () => {
    assert.deepEqual(activityOf({ clipboard: 'on', timers: 0 }), {
      clipboardHistory: 'on',
      timers: 0,
      lines: ['Clipboard history: on'],
    });
    assert.deepEqual(activityOf({ clipboard: 'paused', timers: 1 }).lines, [
      'Clipboard history: paused',
      '1 timer running',
    ]);
    assert.deepEqual(activityOf({ clipboard: 'off', timers: 3 }).lines, [
      '3 timers running',
    ]);
    assert.deepEqual(activityOf({ clipboard: 'off', timers: 0 }).lines, []);
  });

  test('the menu’s jobs line, only with jobs', () => {
    assert.equal(jobsLine(0), null);
    assert.equal(jobsLine(1), 'Background: 1 Job');
    assert.equal(jobsLine(2), 'Background: 2 Jobs');
  });

  test('downloads under way, each on a line; none that failed or is idle', () => {
    const kit = (
      name: string,
      install: ToolkitStatus['install'],
    ): ToolkitStatus => ({
      id: 'media',
      name,
      description: '',
      contents: [],
      planned: false,
      installed: null,
      offers: [],
      updateAvailable: false,
      install,
    });
    assert.deepEqual(
      downloadLines({
        toolkits: [
          kit('Media', { state: 'downloading', received: 40, total: 100 }),
          kit('PDF', { state: 'downloading', received: 40, total: null }),
          kit('OCR', { state: 'extracting' }),
          kit('AI', { state: 'error', message: 'No room' }),
          kit('Other', { state: 'idle' }),
        ],
        engines: {
          'whisper-small': { state: 'downloading', received: 1, total: 8 },
          'whisper-small/fr': { state: 'checking' },
          tesseract: { state: 'error', message: 'Stopped' },
          'not-an-engine': { state: 'checking' },
        },
      }),
      [
        'Media Toolkit: 40%',
        'PDF Toolkit',
        'OCR Toolkit: checking',
        'Whisper Small: 12%',
        'Whisper Small, French: checking',
      ],
    );
  });
});

// --- Its life, with a stand-in service ---------------------------------------

function fakeService() {
  const calls: string[] = [];
  let jobs: Job[] = [];
  const service: LauncherLifeDeps['service'] = {
    start: () => void calls.push('start'),
    screenJoined: () => void calls.push('screenJoined'),
    stop: () => void calls.push('stop'),
    lastWrites: () => ({}),
    store: {
      flush: () => void calls.push('flush'),
      jobs: () => jobs,
    } as unknown as LauncherService['store'],
    menu: (hotkey) => ({
      hotkey,
      outputs: [],
      downloads: [],
      timers: [],
      clipboard: 'on',
    }),
    clipboardState: () => 'paused',
  };
  return {
    service,
    calls,
    setJobs: (list: Job[]) => (jobs = list),
  };
}

describe('the launcher’s life in the core', () => {
  test('starts the service once, and never once the core has stopped', () => {
    const fake = fakeService();
    const life = new LauncherLife({
      service: fake.service,
      jobs: () => 0,
      toolkits: () => [],
      engineDownloads: () => ({}),
    });
    life.start();
    life.start();
    life.stop();
    life.stop();
    life.start();
    assert.deepEqual(fake.calls, ['start', 'stop', 'flush']);

    const never = fakeService();
    const unstarted = new LauncherLife({
      service: never.service,
      jobs: () => 0,
      toolkits: () => [],
      engineDownloads: () => ({}),
    });
    unstarted.stop();
    unstarted.start();
    assert.deepEqual(never.calls, ['stop', 'flush']);
  });

  test('a screen joining starts the service, then tells it of each later one', () => {
    const fake = fakeService();
    const life = new LauncherLife({
      service: fake.service,
      jobs: () => 0,
      toolkits: () => [],
      engineDownloads: () => ({}),
    });
    life.screenJoined();
    life.screenJoined();
    life.stop();
    life.screenJoined();
    assert.deepEqual(fake.calls, ['start', 'screenJoined', 'stop', 'flush']);
  });

  test('writes what was learnt even if stopping fails', () => {
    const fake = fakeService();
    fake.service.stop = () => {
      throw new Error('stuck');
    };
    const life = new LauncherLife({
      service: fake.service,
      jobs: () => 0,
      toolkits: () => [],
      engineDownloads: () => ({}),
    });
    assert.throws(() => life.stop(), /stuck/);
    assert.deepEqual(fake.calls, ['flush']);
  });

  test('says what it does, counting only timers among what waits', () => {
    const fake = fakeService();
    fake.setJobs([
      { id: 'a', at: 1, kind: 'timer', payload: {} },
      { id: 'b', at: 2, kind: 'pomodoro-focus', payload: {} },
      { id: 'c', at: 3, kind: 'clipboard-sweep', payload: {} },
    ]);
    const life = new LauncherLife({
      service: fake.service,
      jobs: () => 0,
      toolkits: () => [],
      engineDownloads: () => ({}),
    });
    assert.deepEqual(life.activity(), {
      clipboardHistory: 'paused',
      timers: 2,
      lines: ['Clipboard history: paused', '2 timers running'],
    });
  });

  test('the menu says what the core does in the background', () => {
    const fake = fakeService();
    const life = new LauncherLife({
      service: fake.service,
      jobs: () => 2,
      toolkits: () => [],
      engineDownloads: () => ({
        'whisper-small': { state: 'downloading', received: 2, total: 5 },
      }),
    });
    const menu = life.menu('Alt+Space');
    assert.equal(menu.hotkey, 'Alt+Space');
    assert.equal(menu.clipboard, 'on');
    assert.deepEqual(menu.background, {
      jobs: 2,
      jobsLine: 'Background: 2 Jobs',
      downloads: ['Whisper Small: 40%'],
    });
  });
});

// --- Put together, with no face ----------------------------------------------

const unused = () => {
  throw new Error('Not part of this test.');
};

/** A sealer that stands in for the Keychain's: what it seals, it opens. */
const sealer = {
  encrypt: async (text: string) => Buffer.from(text, 'utf8').reverse(),
  decrypt: async (data: Buffer) => Buffer.from(data).reverse().toString('utf8'),
};

const noTools: ToolModules = {
  handlers: new Map(),
  options: new Map(),
  names: new Map(),
  groups: new Map(),
  accepts: new Map(),
  needs: new Map(),
  requirements: new Map(),
  readiness: [],
  launches: new Map(),
};

type Headless = {
  core: Core;
  dir: string;
  /** Notifications shown, by title and body. */
  shown: string[];
  /** What is on the clipboard now. */
  clip: { text: string };
  /** Wakes the Mac from sleep. */
  wake: () => void;
};

let made = 0;

/**
 * The core as its own process puts it together: the launcher's service on,
 * with no screen, starting with the core. `prepare` runs before that start;
 * `dir` is another's, to start again on what it kept.
 */
function headless(
  prepare: (core: Core, dir: string) => void,
  dir = path.join(home, `c${(made += 1)}`),
): Headless {
  mkdirSync(path.join(dir, 'userData'), { recursive: true });
  const shown: string[] = [];
  const clip = { text: '' };
  const wakes: (() => void)[] = [];
  const electron: CoreElectron = {
    app: {
      version: () => '0.0.0',
      home: dir,
      downloads: path.join(dir, 'Downloads'),
      logs: path.join(dir, 'logs'),
      appPath: dir,
      resourcesPath: dir,
      locale: () => 'en-GB',
      preferredLanguages: () => ['en-GB'],
      systemVersion: () => '15.0.0',
      appForLink: unused,
      quit: () => {},
    },
    keychain: { available: async () => true, ...sealer },
    // Only the file index's process is started, as a Node child.
    fork: (file) => {
      if (path.basename(file) !== INDEX_WORKER_FILE) return unused();
      return startIndexChild(REAL_ENTRY) as unknown as ReturnType<
        CoreElectron['fork']
      >;
    },
    shell: { trashItem: unused },
    notifier: {
      show: (note) => void shown.push(`${note.title}: ${note.body}`),
      make: unused,
    },
    clipboard: {
      has: async () => false,
      filePaths: () => [],
      readPng: async () => null,
      readText: async () => clip.text,
      // Not told here, as where the native module doesn't load: what is on
      // the clipboard is compared instead.
      changeCount: () => null,
      readImage: async () => null,
    },
    images: {
      thumbnail: unused,
      appIcon: unused,
      clipThumbnail: unused,
      aspectOf: () => null,
    },
    onWake: (fn) => void wakes.push(fn),
  };
  const core = composeCore({
    dataRoot: path.join(dir, 'userData'),
    isPackaged: true,
    target: 'darwin-arm64',
    electron,
    tools: noTools,
    launcher: true,
    launcherAlone: true,
    pageOpen: (owner) => connectionOf(owner) !== LOCAL_CONNECTION,
    tempDir: dir,
    feed: null,
    env: {},
  });
  cleanups.push(() => core.shutdown());
  prepare(core, dir);
  core.start();
  return { core, dir, shown, clip, wake: () => wakes.forEach((fn) => fn()) };
}

const launcherOf = (core: Core) => {
  assert.ok(core.launcher);
  return core.launcher;
};

describe(
  'the launcher’s service with no face connected',
  { timeout: 30_000 },
  () => {
    test('a timer that came due while nothing ran notifies once', async () => {
      const { core, shown } = headless((made) => {
        launcherOf(made).service.store.saveJobs([
          {
            id: 'tea',
            at: Date.now() - 1000,
            kind: 'timer',
            payload: { name: 'Tea', duration: 60_000 },
          },
        ]);
      });
      assert.deepEqual(shown, ['Tea: 1 min is up.']);
      // Gone once it has said so: nothing more is due, however often the
      // waits are looked at again.
      assert.equal(launcherOf(core).activity().timers, 0);
      await wait(50);
      assert.equal(shown.length, 1);
    });

    test('waking after the core has stopped starts no wait again', async () => {
      const { core, shown, wake } = headless(() => {});
      const { store } = launcherOf(core).service;
      const due = {
        id: 'late',
        at: Date.now() - 1000,
        kind: 'timer',
        payload: { name: 'Late', duration: 60_000 },
      };
      // Due while it runs, it is said at the next wake.
      store.saveJobs([due]);
      wake();
      assert.deepEqual(shown, ['Late: 1 min is up.']);
      await core.shutdown();
      store.saveJobs([{ ...due, id: 'later' }]);
      wake();
      assert.equal(shown.length, 1);
    });

    test('the menu bar says the microphones are muted while they are, and only then', () => {
      const { core } = headless((made) => {
        launcherOf(made).service.store.saveSound({
          cycle: [],
          speakerVolume: null,
          micsMuted: true,
          saved: [],
        });
      });
      const { service } = launcherOf(core);
      assert.equal(service.menu(null).micsMuted, true);
      service.store.saveSound({
        cycle: [],
        speakerVolume: null,
        micsMuted: false,
        saved: [],
      });
      assert.ok(!('micsMuted' in service.menu(null)));
    });

    test('says whether its panel shows, and tells who asked as it hides', () => {
      const { core } = headless(() => {});
      const { service } = launcherOf(core);
      // With no screen, nothing shows and nobody listens.
      assert.equal(service.visible(), false);
      assert.equal(service.listening(), false);
      assert.equal(core.work.live(), false);
      let hid = 0;
      const off = service.onHidden(() => {
        hid += 1;
      });
      // One that fails doesn't keep the others from hearing.
      service.onHidden(() => {
        throw new Error('A listener’s mistake.');
      });
      service.hidden();
      assert.equal(hid, 1);
      off();
      service.hidden();
      assert.equal(hid, 1);
    });

    test('the core’s shutdown writes what the launcher learnt at once', async () => {
      const { core, dir } = headless(() => {});
      // Held a second before it is written, as each change is.
      launcherOf(core).service.store.recordUse('calc:1+1', '1+');
      await core.shutdown();
      const kept = JSON.parse(
        readFileSync(path.join(dir, 'userData', 'launcher.json'), 'utf8'),
      ) as { frecency: Record<string, unknown> };
      assert.ok(kept.frecency['calc:1+1']);
    });

    test('clipboard history keeps a copy made with no face connected', async () => {
      const { core, dir, clip } = headless((made) => {
        const { store } = launcherOf(made).service;
        store.setSettings({
          clipboardHistory: {
            ...store.getSettings().clipboardHistory,
            enabled: true,
          },
        });
      });
      clip.text = 'there before';
      const launcher = launcherOf(core);
      assert.ok(
        await until(() => launcher.activity().clipboardHistory === 'on'),
        'clipboard history is on',
      );
      assert.deepEqual(launcher.activity().lines, ['Clipboard history: on']);
      // The first look only notes what was there; then something is copied.
      await wait(300);
      clip.text = 'copied with no face';
      // Looked at once a second here, where changes aren't counted.
      await wait(2500);
      await core.shutdown();
      // The core has let go of the database: it can be opened again.
      const history = new ClipHistory({
        database: new LauncherDatabase({
          dir: path.join(dir, 'userData', 'launcher'),
          sealer,
        }),
      });
      assert.equal(await history.open(), true);
      const texts = history
        .list({ pinned: false, limit: 10 })
        .map((row) => history.body(row.id)?.toString('utf8'));
      history.close();
      assert.deepEqual(texts, ['copied with no face']);
    });

    test('the core’s shutdown stops a script still running, and what it started', async () => {
      const folder = path.join(home, 'scripts');
      mkdirSync(folder, { mode: 0o700 });
      chmodSync(folder, 0o700);
      const file = path.join(folder, 'long.sh');
      writeFileSync(
        file,
        '#!/bin/sh\n# @offlane.title Long Wait\n# @offlane.mode compact\n' +
          'sleep 30 &\necho $! > child.pid\necho $$ > me.pid\nsleep 30\n',
      );
      chmodSync(file, 0o700);
      const { core } = headless((made) =>
        launcherOf(made).service.store.setSettings({ scriptsFolder: folder }),
      );
      const { service } = launcherOf(core);
      const runIt = async () => {
        const found = service
          .search({ requestId: 1, query: 'Long Wait' })
          .items.find(({ item }) => item.title === 'Long Wait');
        assert.ok(found, 'the script is listed');
        return service.run({
          itemId: found.item.id,
          action: 'run-script',
          query: 'Long Wait',
        });
      };
      let listed = false;
      for (let tries = 0; tries < 100 && !listed; tries += 1) {
        listed = service
          .search({ requestId: 1, query: 'Long Wait' })
          .items.some(({ item }) => item.title === 'Long Wait');
        if (!listed) await wait(20);
      }
      assert.ok(listed, 'the script is listed');
      // Approved first, as the person would, then run.
      const first = await runIt();
      assert.equal(first.value.kind === 'done' && first.value.confirm, true);
      const running = runIt();
      const pidFile = path.join(folder, 'me.pid');
      const childFile = path.join(folder, 'child.pid');
      assert.ok(
        await until(() => {
          try {
            readFileSync(pidFile);
            readFileSync(childFile);
            return true;
          } catch {
            return false;
          }
        }),
        'the script started',
      );
      const pids = [pidFile, childFile].map((one) =>
        Number(readFileSync(one, 'utf8')),
      );
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      assert.ok(pids.every(alive));
      await core.shutdown();
      const done = await running;
      assert.equal(done.value.kind, 'done');
      // Both the script and what it left running are gone.
      assert.ok(
        await until(() => pids.every((pid) => !alive(pid) || zombie(pid))),
        'nothing of the script is left running',
      );
    });

    test('warming has the list of apps and clipboard history ready once it resolves', async () => {
      const { core } = headless((made) => {
        const { store } = launcherOf(made).service;
        store.setSettings({
          clipboardHistory: {
            ...store.getSettings().clipboardHistory,
            enabled: true,
          },
        });
      });
      const launcher = launcherOf(core);
      assert.equal(launcher.service.isOn(), true);
      await launcher.service.warm();
      assert.ok(launcher.service.apps());
      // Its database is open, and the watcher keeping copies is running.
      assert.equal(launcher.activity().clipboardHistory, 'on');
      // Warming again changes nothing.
      await launcher.service.warm();
      assert.equal(launcher.activity().clipboardHistory, 'on');
    });

    test('recipes and projects kept are found after any start, not only one at login', async () => {
      const first = headless(() => {});
      await launcherOf(first.core).service.projects.save({
        name: 'Book launch',
      });
      await first.core.shutdown();
      // The core here has no tools, so the recipe is kept with the real ones.
      const recipes = new RecipeStore({
        database: new LauncherDatabase({
          dir: path.join(first.dir, 'userData', 'launcher'),
          sealer,
        }),
        tools: realTools,
      });
      await recipes.save({
        v: 1,
        name: 'Phone videos',
        steps: [{ toolId: 'mute-video', values: {} }],
        end: { save: { folder: first.dir }, name: 'Clip' },
      });
      recipes.stop();
      // Started again as by hand or after an update: never warmed.
      const { core } = headless(() => {}, first.dir);
      const { service } = launcherOf(core);
      const finds = (query: string) =>
        service
          .search({ requestId: 1, query })
          .items.some(({ item }) => item.title === query);
      assert.ok(await until(() => finds('Book launch')), 'the project');
      assert.ok(await until(() => finds('Phone videos')), 'the recipe');
    });

    test('warming a launcher turned off does nothing', async () => {
      const { core } = headless((made) =>
        launcherOf(made).service.store.setSettings({ enabled: false }),
      );
      const { service } = launcherOf(core);
      assert.equal(service.isOn(), false);
      await service.warm();
      assert.equal(service.apps(), null);
      assert.equal(launcherOf(core).activity().clipboardHistory, 'off');
    });

    test('a change to the movement keys reaches the page’s state, and only the set named changes', async () => {
      const { core } = headless(() => {});
      const { service } = launcherOf(core);
      assert.deepEqual(service.state().moveKeys, {
        ctrlNP: true,
        ctrlJK: false,
      });
      const ctx: CallContext = {
        principal: { kind: 'app' },
        scopes: new Set(['launcher']),
        owner: localOwner(1),
        signal: new AbortController().signal,
        audit: () => {},
      };
      const set = await core.registry.call('launcher.settings.set', ctx, {
        moveKeys: { ctrlJK: true },
      });
      assert.ok('result' in set, 'the change answers');
      assert.deepEqual(service.state().moveKeys, {
        ctrlNP: true,
        ctrlJK: true,
      });
      assert.deepEqual(service.store.getSettings().moveKeys, {
        ctrlNP: true,
        ctrlJK: true,
      });
      // One that isn't on or off is refused, with nothing changed.
      const bad = await core.registry.call('launcher.settings.set', ctx, {
        moveKeys: { ctrlNP: 'off' },
      });
      assert.ok('error' in bad, 'the bad change is refused');
      assert.equal(service.state().moveKeys.ctrlNP, true);
    });

    test('the panel’s later settings are kept, reach a face’s state, and refuse what isn’t a choice', async () => {
      const { core } = headless(() => {});
      const { service } = launcherOf(core);
      const ctx: CallContext = {
        principal: { kind: 'app' },
        scopes: new Set(['launcher']),
        owner: localOwner(1),
        signal: new AbortController().signal,
        audit: () => {},
      };
      const set = (patch: unknown) =>
        core.registry.call('launcher.settings.set', ctx, patch);
      // As they start.
      const before = service.state();
      assert.equal(before.escapeKey, 'clear-first');
      assert.equal(before.interfaceSize, 'default');
      assert.equal(before.slimStart, false);
      assert.equal(before.matchStrictness, 'default');
      assert.deepEqual(before.noMatchRows, { order: [], hidden: [] });
      const kept = service.store.getSettings();
      assert.equal(kept.showOn, 'cursor');
      assert.equal(kept.returnAfter, 0);
      assert.equal(kept.faviconSource, 'none');
      assert.equal(kept.inputSource, null);

      const changed = await set({
        showOn: 'main',
        returnAfter: 90,
        escapeKey: 'close',
        interfaceSize: 'large',
        slimStart: true,
        matchStrictness: 'strict',
        faviconSource: 'site',
        noMatchRows: { hidden: ['fallback:google'] },
      });
      assert.ok('result' in changed, 'the change answers');
      const after = service.state();
      assert.equal(after.escapeKey, 'close');
      assert.equal(after.interfaceSize, 'large');
      assert.equal(after.slimStart, true);
      assert.equal(after.matchStrictness, 'strict');
      assert.deepEqual(after.noMatchRows, {
        order: [],
        hidden: ['fallback:google'],
      });
      const now = service.store.getSettings();
      assert.equal(now.showOn, 'main');
      assert.equal(now.returnAfter, 90);
      assert.equal(now.faviconSource, 'site');
      // Only the list named changes.
      await set({ noMatchRows: { order: ['fallback:maps'] } });
      assert.deepEqual(service.state().noMatchRows, {
        order: ['fallback:maps'],
        hidden: ['fallback:google'],
      });
      // Settings is told every row there is, in the order kept.
      const state = await core.registry.call('launcher.settings.get', ctx, {});
      assert.ok('result' in state);
      const { noMatchChoices, inputSources } = state.result as {
        noMatchChoices: { id: string; shown: boolean }[];
        inputSources: unknown[];
      };
      assert.equal(noMatchChoices[0].id, 'fallback:maps');
      assert.deepEqual(
        noMatchChoices.filter(({ shown }) => !shown).map(({ id }) => id),
        ['fallback:google'],
      );
      // No native part here: there are no input sources to choose from.
      assert.deepEqual(inputSources, []);

      // Each refuses what isn't one of its choices, with nothing changed.
      const bad: Record<string, unknown>[] = [
        { showOn: 'primary' },
        { returnAfter: 60 },
        { returnAfter: '30' },
        { escapeKey: 'hide' },
        { interfaceSize: 'huge' },
        { slimStart: 'yes' },
        { matchStrictness: 'exact' },
        { faviconSource: 'https://example.com/' },
        // Offered by an earlier version, and no longer a source.
        { faviconSource: 'proxy' },
        { noMatchRows: ['fallback:google'] },
        { noMatchRows: { hidden: ['tool:compress-video'] } },
        { inputSource: 7 },
        { inputSource: 'not an id' },
        // One this Mac hasn't turned on, or can't switch to.
        { inputSource: 'com.example.keylayout.Nowhere' },
        { bluetoothOffAsleep: 'yes' },
        // No native part here: Bluetooth can't be switched.
        { bluetoothOffAsleep: true },
        { installFromDiskImages: 'yes' },
        { menuBarGauges: ['gpu'] },
        { menuBarGauges: 'cpu' },
        { menuBarGauges: ['cpu', 'cpu', 'cpu', 'cpu', 'cpu'] },
        // No native part here: no gauge can be shown.
        { menuBarGauges: ['cpu'] },
        { systemAlerts: { fan: true } },
        { systemAlerts: { disk: 'off' } },
        { systemAlerts: [true] },
        { activityHistory: 'off' },
        { fileIndex: 'on' },
        { externalBrightness: 'on' },
        // No native part here: no display can be reached.
        { externalBrightness: true },
        { speakToType: 'on' },
        // Not a key a Mac has, not a hotkey at all, or the launcher's own.
        { speakToTypeKey: 'Alt+F24' },
        { speakToTypeKey: 'Shift+A' },
        { speakToTypeKey: 'Alt+Space' },
        { speakToTypeKey: 'Alt+L', hotkey: 'Alt+L' },
        { speakToTypeMicrophone: '' },
        { speakToTypeMicrophone: 7 },
        // An engine for other work, or none at all.
        { speakToTypeEngine: 'tesseract' },
        { speakToTypeEngine: 3 },
        // Words that aren't words on one line, or too many.
        { speakToTypeVocabulary: 'Offlane' },
        { speakToTypeVocabulary: ['a\nb'] },
        { speakToTypeVocabulary: Array(101).fill('word') },
        { speakToTypeHistory: 'off' },
        { speakToTypeSounds: 0 },
      ];
      const settled = JSON.stringify(service.store.getSettings());
      for (const patch of bad) {
        const refused = await set(patch);
        assert.ok('error' in refused, JSON.stringify(patch));
        assert.equal(
          JSON.stringify(service.store.getSettings()),
          settled,
          JSON.stringify(patch),
        );
      }
      // None can always be chosen.
      assert.ok('result' in (await set({ inputSource: null })));
      // Off can always be had, and needs nothing.
      assert.ok('result' in (await set({ bluetoothOffAsleep: false })));
      assert.ok('result' in (await set({ externalBrightness: false })));
      // Speak to Type is turned on and off, with a key and a microphone of
      // its own; in the tests' hidden mode nothing is listened for.
      const speak = await set({
        speakToType: true,
        speakToTypeKey: 'Control+Alt+K',
        speakToTypeMicrophone: 'BuiltInMicrophoneDevice',
      });
      assert.ok('result' in speak);
      assert.equal(service.store.getSettings().speakToTypeKey, 'Control+Alt+K');
      // Its engine and vocabulary: each word kept once, trimmed.
      assert.ok(
        'result' in
          (await set({
            speakToTypeEngine: 'whisper-base',
            speakToTypeVocabulary: [' Offlane ', 'offlane', 'Siobhán'],
          })),
      );
      assert.equal(
        service.store.getSettings().speakToTypeEngine,
        'whisper-base',
      );
      assert.deepEqual(service.store.getSettings().speakToTypeVocabulary, [
        'Offlane',
        'Siobhán',
      ]);
      // Its history and sounds are turned off and on; off, the history is
      // empty.
      assert.ok(
        'result' in
          (await set({ speakToTypeHistory: false, speakToTypeSounds: false })),
      );
      assert.equal(service.store.getSettings().speakToTypeHistory, false);
      assert.equal(service.store.getSettings().speakToTypeSounds, false);
      assert.deepEqual(
        await core.registry.call('launcher.speakToType.history', ctx, {}),
        { result: { entries: [], more: false } },
      );
      assert.ok(
        'result' in
          (await set({ speakToTypeHistory: true, speakToTypeSounds: true })),
      );
      // And the launcher's hotkey can't then be that key.
      const taken = await set({ hotkey: 'Control+Alt+K' });
      assert.ok('result' in taken);
      assert.notEqual(service.store.getSettings().hotkey, 'Control+Alt+K');
      assert.ok(
        'result' in
          (await set({
            speakToType: false,
            speakToTypeKey: null,
            speakToTypeMicrophone: null,
            speakToTypeEngine: null,
            speakToTypeVocabulary: [],
          })),
      );
      // Installing from disk images can be turned on and off; in the tests'
      // hidden mode nothing is watched either way.
      assert.ok('result' in (await set({ installFromDiskImages: true })));
      assert.equal(service.store.getSettings().installFromDiskImages, true);
      assert.ok('result' in (await set({ installFromDiskImages: false })));
      assert.ok('result' in (await set({ menuBarGauges: [] })));
      // The Activity Board's history can be turned off and on; in the
      // tests' hidden mode nothing is read either way, and none is kept.
      assert.ok('result' in (await set({ activityHistory: false })));
      assert.equal(service.store.getSettings().activityHistory, false);
      assert.ok('result' in (await set({ activityHistory: true })));
      const history = await core.registry.call(
        'launcher.activity.history',
        ctx,
        {},
      );
      assert.deepEqual(history, { result: { samples: [], next: null } });
      // Only the alert named changes.
      assert.ok('result' in (await set({ systemAlerts: { cpu: false } })));
      assert.deepEqual(service.store.getSettings().systemAlerts, {
        disk: true,
        battery: true,
        cpu: false,
      });
      const off = await core.registry.call('launcher.settings.get', ctx, {});
      assert.ok('result' in off);
      assert.deepEqual(
        (off.result as { bluetoothAsleep: unknown }).bluetoothAsleep,
        { missing: [] },
      );
      assert.deepEqual(
        (off.result as { displayBrightness: unknown }).displayBrightness,
        {},
      );
      // Off, the menu bar's menu has no displays, and none are listed.
      const menu = await core.registry.call('launcher.menu', ctx, {
        hotkey: null,
      });
      assert.ok('result' in menu);
      assert.equal(
        (menu.result as { brightness?: true }).brightness,
        undefined,
      );
      const lines = await core.registry.call('launcher.brightness', ctx, {});
      assert.deepEqual(lines, { result: [] });
      const refused = await core.registry.call('launcher.setBrightness', ctx, {
        id: '0A1B2C3D-4E5F-6071-8293-A4B5C6D7E8F9',
        brightness: 40,
      });
      assert.ok('error' in refused);
    });

    test('the file index is turned on from Settings, and off leaves nothing of it', async () => {
      const { core, dir } = headless(() => {});
      const { service } = launcherOf(core);
      const ctx: CallContext = {
        principal: { kind: 'app' },
        scopes: new Set(['launcher']),
        owner: localOwner(1),
        signal: new AbortController().signal,
        audit: () => {},
      };
      const set = (patch: unknown) =>
        core.registry.call('launcher.settings.set', ctx, patch);
      const launcherDir = path.join(dir, 'userData', 'launcher');
      const indexFiles = () =>
        readdirSync(launcherDir).filter((name) =>
          name.startsWith('file-index'),
        );
      writeFileSync(path.join(dir, 'Plan for Spring.txt'), 'plan');
      assert.equal(service.settings.state().fileIndexStatus.state, 'off');
      assert.ok('result' in (await set({ fileIndex: true })));
      assert.equal(service.store.getSettings().fileIndex, true);
      assert.ok(
        await until(
          () => service.settings.state().fileIndexStatus.state === 'ready',
        ),
      );
      const status = service.settings.state().fileIndexStatus;
      assert.ok(status.files > 0);
      assert.ok(status.bytes > 0);
      assert.deepEqual(status.folders, [dir]);
      assert.ok(indexFiles().length > 0);
      assert.equal(status.asked, true);
      // Looking again finds a file added since.
      writeFileSync(path.join(dir, 'Notes for Autumn.txt'), 'notes');
      assert.ok(
        'result' in
          (await core.registry.call('launcher.fileIndex.lookAgain', ctx, {})),
      );
      assert.ok(
        await until(
          () => service.settings.state().fileIndexStatus.files > status.files,
        ),
      );
      // Delete Index leaves nothing, and the index is as if never asked for.
      const deleted = await core.registry.call(
        'launcher.fileIndex.delete',
        ctx,
        {},
      );
      assert.ok('result' in deleted);
      assert.deepEqual(indexFiles(), []);
      assert.equal(service.store.getSettings().fileIndex, false);
      assert.equal(service.settings.state().fileIndexStatus.asked, false);
      assert.equal(service.settings.state().fileIndexStatus.files, 0);
      // Whether Offlane had Full Disk Access is the core's to note, never a
      // client's to say.
      await set({ fileIndexFullDisk: true });
      assert.equal(service.store.getSettings().fileIndexFullDisk, false);
      // Asked for again, it is made afresh.
      assert.ok('result' in (await set({ fileIndex: true })));
      assert.ok(
        await until(
          () => service.settings.state().fileIndexStatus.state === 'ready',
        ),
      );
      assert.ok(indexFiles().length > 0);
      // A part that can't be deleted: it stays on, and Settings is told.
      const stuck = path.join(launcherDir, 'file-index.db-shm');
      mkdirSync(stuck);
      writeFileSync(path.join(stuck, 'inside'), '');
      assert.ok('error' in (await set({ fileIndex: false })));
      assert.equal(service.store.getSettings().fileIndex, true);
      assert.ok(
        await until(
          () => service.settings.state().fileIndexStatus.state === 'ready',
        ),
      );
      rmSync(stuck, { recursive: true });
      assert.ok('result' in (await set({ fileIndex: false })));
      assert.equal(service.store.getSettings().fileIndex, false);
      assert.deepEqual(indexFiles(), []);
      assert.equal(service.settings.state().fileIndexStatus.state, 'off');
      assert.equal(service.settings.state().fileIndexStatus.files, 0);
      // A folder added is taken off the list by its path; another is no
      // matter.
      service.store.setSettings({ fileIndexFolders: ['/Volumes/Archive'] });
      const removed = await core.registry.call(
        'launcher.fileIndex.removeFolder',
        ctx,
        { folder: '/Volumes/Other' },
      );
      assert.ok('result' in removed);
      assert.deepEqual(service.store.getSettings().fileIndexFolders, [
        '/Volumes/Archive',
      ]);
      await core.registry.call('launcher.fileIndex.removeFolder', ctx, {
        folder: '/Volumes/Archive',
      });
      assert.deepEqual(service.store.getSettings().fileIndexFolders, []);
    });

    test('the panel keeps its place for as long as Settings says, and is told so as it shows', async () => {
      const { core } = headless(() => {});
      const ctx: CallContext = {
        principal: { kind: 'app' },
        scopes: new Set(['launcher']),
        owner: localOwner(1),
        signal: new AbortController().signal,
        audit: () => {},
      };
      const call = (method: string, params: unknown = {}) =>
        core.registry.call(method, ctx, params);
      const shown = async () => {
        const answer = await call('launcher.shown');
        assert.ok('result' in answer, 'showing answers');
        return (answer.result as { kept: boolean }).kept;
      };
      // At once, as it starts: never kept.
      assert.equal(await shown(), false);
      await call('launcher.hidden');
      assert.equal(await shown(), false);
      // Kept from the next hide on.
      await call('launcher.settings.set', { returnAfter: 'never' });
      await call('launcher.hidden');
      assert.equal(await shown(), true);
      // Showing twice with no hide between keeps nothing new.
      assert.equal(await shown(), false);
      // Another time chosen while hidden loses the place kept by the old.
      await call('launcher.hidden');
      await call('launcher.settings.set', { returnAfter: 30 });
      assert.equal(await shown(), false);
      await call('launcher.hidden');
      assert.equal(await shown(), true);
      // Turned off while hidden, nothing is kept for when it is back on.
      await call('launcher.hidden');
      await call('launcher.settings.set', { enabled: false });
      await call('launcher.settings.set', { enabled: true });
      assert.equal(await shown(), false);
    });

    test('a site’s icon is asked for only for a saved link’s site, and only once a source is chosen', async () => {
      const { core } = headless(() => {});
      const { service } = launcherOf(core);
      service.store.saveQuicklink({
        id: 'q1',
        name: 'Example',
        template: 'https://www.example.com/search?q={query}',
      });
      const key = 'favicon:www.example.com';
      // No source: the link has no such key, and the key is refused.
      assert.equal(service.state().quicklinks[0].iconKey, undefined);
      await assert.rejects(service.icons([key]), /Not a site/);
      await service.settings.set({ faviconSource: 'site' });
      assert.equal(service.state().quicklinks[0].iconKey, key);
      // Nothing here can ask the network, so there is no icon; but asking
      // is allowed, and another site's still isn't.
      assert.deepEqual(await service.icons([key]), {});
      await assert.rejects(
        service.icons(['favicon:elsewhere.example.org']),
        /Not a site/,
      );
      await assert.rejects(service.icons('favicon:www.example.com'), /icons/);
      // An icon picked for the link comes before its site's.
      service.store.saveQuicklink({
        id: 'q1',
        name: 'Example',
        template: 'https://www.example.com/search?q={query}',
        icon: 'globe',
      });
      assert.equal(service.state().quicklinks[0].iconKey, undefined);
      // Turned off again, the key is refused again.
      await service.settings.set({ faviconSource: 'none' });
      await assert.rejects(service.icons([key]), /Not a site/);
    });

    test('the launcher’s methods answer with the service as it is now', async () => {
      const { core } = headless(() => {});
      const { service } = launcherOf(core);
      // A method replaced on the service after the core is made is the one
      // a caller reaches, while the menu still comes from the core itself.
      const replaced = { replaced: true };
      service.state = () =>
        replaced as unknown as ReturnType<typeof service.state>;
      const ctx: CallContext = {
        principal: { kind: 'app' },
        scopes: new Set(['launcher']),
        owner: localOwner(1),
        signal: new AbortController().signal,
        audit: () => {},
      };
      const state = await core.registry.call('launcher.state', ctx, {});
      assert.deepEqual(state, { result: replaced });
      const menu = await core.registry.call('launcher.menu', ctx, {
        hotkey: null,
      });
      assert.ok('result' in menu, 'the menu answers');
    });
  },
);

/** Whether a process has ended but not been reaped yet, as one whose parent
 *  was killed is where nothing reaps it. Only Linux can tell; elsewhere an
 *  ended process is gone. */
function zombie(pid: number): boolean {
  try {
    return /\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}
