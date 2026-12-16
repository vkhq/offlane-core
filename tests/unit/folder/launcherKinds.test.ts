// SPDX-License-Identifier: GPL-3.0-or-later
// Quicklinks, colour schemes, window layouts, work session lists and the
// choices that are one thing each, saved to the Offlane folder from the
// launcher's own store and taken back from it, through the folder's one
// owner, with a real temporary folder. Each run has its own clock, which
// moves only when told; a stop is a run left where it is. The folder's path
// is always given, so no test can reach a real one.
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import type { Kind } from '../../../shared/folder/kinds';
import {
  LOOK_AGAIN_MS,
  QUIT_SAVE_MS,
  SAVE_WAIT_MS,
} from '../../../shared/folder/saving';
import { BUILT_IN_SCHEMES } from '../../../shared/launcher/schemeBuiltIns';
import { FolderCatalogue } from '../../../src/folder/catalogue';
import { FolderError } from '../../../src/folder/disk';
import { FolderInStep } from '../../../src/folder/inStep';
import {
  type DiskLook,
  LauncherKinds,
  type LauncherKind,
  TIMES_FILE,
  workListId,
} from '../../../src/folder/launcherKinds';
import { makeFolder } from '../../../src/folder/place';
import { FolderSaver, filePath } from '../../../src/folder/saver';
import { type FolderWriter, folderOps } from '../../../src/folder/writer';
import type { KeySealer } from '../../../src/launcher/db';
import type { Clock } from '../../../src/launcher/scheduler';
import {
  ItemBindings,
  ItemHotkeys,
} from '../../../src/launcher/features/bindings';
import { LauncherStore } from '../../../src/launcher/store';
import { Views } from '../../../src/launcher/views';

const MAC = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

/** Each run starts an hour after the one before, as a restart would. */
let started = Date.UTC(2026, 11, 15, 9, 0, 0);

class FakeClock implements Clock {
  at = (started += 60 * 60_000);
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

const EDITOR = 'com.example.Editor';
const { light, dark } = BUILT_IN_SCHEMES[0]!;

let base: string;
let root: string;
let runs: {
  saver: FolderSaver;
  clock: FakeClock;
  kinds: LauncherKinds;
  store: LauncherStore;
}[] = [];

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-kinds-')));
  root = path.join(base, 'Offlane');
  await makeFolder(root, { writtenBy: '1.0.0' });
});

afterEach(async () => {
  for (const { saver, clock, kinds, store } of runs) {
    kinds.stop();
    const stopping = saver.stop();
    clock.advance(QUIT_SAVE_MS);
    await stopping;
    await kinds.idle();
    store.flush();
  }
  runs = [];
  await rm(base, { recursive: true, force: true });
});

/** One Mac: its home, its apps, its store and its notes. */
interface Mac {
  home: string;
  apps: { bundleId: string; path: string }[];
  storeFile: string;
  notes: string;
}

const mac = (name: string, appPath: string | null): Mac => ({
  home: path.join(base, name),
  apps: appPath ? [{ bundleId: EDITOR, path: appPath }] : [],
  storeFile: path.join(base, name, 'launcher.json'),
  notes: path.join(base, name, 'folder'),
});

/** One run of the core on `on`, started. */
async function run(
  on: Mac,
  more: {
    wrap?: (writer: FolderWriter) => FolderWriter;
    /** Called before anything joins: to watch the store from the start. */
    before?: (store: LauncherStore, kinds: LauncherKinds) => void;
    /** How the disk is looked at, in place of the disk itself. */
    disk?: DiskLook;
  } = {},
) {
  await mkdir(on.home, { recursive: true });
  const clock = new FakeClock();
  const store = new LauncherStore(on.storeFile, clock.now);
  const catalogue = new FolderCatalogue(on.notes);
  const ops = folderOps(root);
  const writes: string[] = [];
  const counted: FolderWriter = {
    ...ops,
    save: async (relative, text, sealing) => {
      writes.push(relative);
      return ops.save(relative, text, sealing);
    },
  };
  const saver = new FolderSaver({
    root,
    notes: on.notes,
    writer: more.wrap ? more.wrap(counted) : counted,
    macId: async () => MAC,
    macKey: { read: async () => null },
    sealer,
    clock,
    inStep: catalogue,
  });
  const inStep = new FolderInStep({ saver, catalogue, notes: on.notes });
  const shown: LauncherKind[] = [];
  const kinds = new LauncherKinds({
    store,
    apps: () => on.apps,
    roots: () => ({ home: on.home, folder: root }),
    notes: on.notes,
    now: clock.now,
    shown: (kind) => shown.push(kind),
    ...(more.disk && { disk: more.disk }),
  });
  runs.push({ saver, clock, kinds, store });
  more.before?.(store, kinds);
  kinds.join(inStep);
  await inStep.start();
  await kinds.idle();
  /** Lets every wait end, and the work it starts settle. */
  const settle = async (ms: number = SAVE_WAIT_MS.soon) => {
    await kinds.idle();
    await inStep.idle();
    clock.advance(ms);
    await saver.idle();
    await inStep.idle();
    await kinds.idle();
  };
  /** The files written, but `contents.json`, which is offered at each
   *  save and written only when a count changed. */
  const itemWrites = () =>
    writes.filter((each) => each !== 'support/contents.json');
  return {
    clock,
    store,
    saver,
    inStep,
    kinds,
    shown,
    writes,
    itemWrites,
    settle,
  };
}

const fileOf = (kind: Kind, id: string) =>
  path.join(root, ...filePath(kind, id)!.split('/'));

const readJson = async (kind: Kind, id: string) =>
  JSON.parse(await readFile(fileOf(kind, id), 'utf8')) as {
    value: Record<string, unknown>;
    changed: number;
  };

/** Puts an item's file in the folder as another Mac would have. */
async function putFile(
  kind: Kind,
  id: string,
  value: Record<string, unknown>,
  changed = 5,
) {
  await mkdir(path.dirname(fileOf(kind, id)), { recursive: true });
  await writeFile(
    fileOf(kind, id),
    JSON.stringify({ kind, id, format: 1, needs: 1, changed, value }),
  );
}

/** A writer whose every call throws `fault` while `when` says so. */
const failing =
  (
    when: () => boolean,
    fault: 'away' | 'read-only',
    only?: readonly string[],
  ) =>
  (writer: FolderWriter): FolderWriter => {
    const out = { ...writer } as Record<string, unknown>;
    for (const [name, call] of Object.entries(writer)) {
      if (typeof call !== 'function' || name === 'close') continue;
      if (only && !only.includes(name)) continue;
      out[name] = async (...args: unknown[]) => {
        if (when()) throw new FolderError(fault);
        return (call as (...all: unknown[]) => unknown).apply(writer, args);
      };
    }
    return out as unknown as FolderWriter;
  };

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

/** One of everything, as the person would make them. */
function makeEverything(store: LauncherStore, home: string) {
  store.saveQuicklink({
    id: 'a1b2c3d4',
    name: 'Notes',
    template: `${home}/Documents/{query}.txt`,
    openWith: '/Applications/Editor.app',
    openWithBundleId: EDITOR,
    alias: 'nt',
  });
  store.saveSchemes({
    chosen: 'offlane',
    appearance: 'light',
    custom: [{ id: 'custom-1', name: 'Mine', light, dark }],
  });
  store.saveWindowSets({
    layouts: [
      {
        id: 'abcd1234',
        name: 'Desk',
        windows: [
          {
            bundleId: EDITOR,
            app: 'Editor',
            title: 'Notes',
            frame: { x: 0, y: 0, width: 800, height: 600 },
          },
        ],
      },
    ],
    commands: [
      {
        id: 'efgh5678',
        name: 'Left Third',
        part: { x: 0, y: 0, width: 0.5, height: 1 },
      },
    ],
  });
  store.saveWorkSessions({
    lists: [{ name: 'Focus', mode: 'block', apps: [], sites: ['example.com'] }],
    running: null,
    history: [],
  });
  store.saveTranslate({ to: 'fr', pairs: [{ from: 'en', to: 'de' }] });
  store.saveCharacters({ recents: [], own: {}, tone: 'medium' });
  store.setSettings({ speakToTypeVocabulary: ['Offlane'] });
}

const FOCUS = workListId('Focus');

describe('saving the launcher’s things to the folder', () => {
  test('one of each is written within its wait, readable', async () => {
    const ann = mac('ann', '/Applications/Editor.app');
    const one = await run(ann);
    makeEverything(one.store, ann.home);
    await one.settle(SAVE_WAIT_MS.soon - 1);
    assert.equal(await exists(fileOf('quicklink', 'a1b2c3d4')), false);
    await one.settle(1);
    const link = await readJson('quicklink', 'a1b2c3d4');
    assert.deepEqual(link.value, {
      name: 'Notes',
      path: 'home:/Documents/{query}.txt',
      openWith: 'disk:/Applications/Editor.app',
      openWithApp: EDITOR,
      alias: 'nt',
    });
    assert.equal(link.changed, one.clock.now() - SAVE_WAIT_MS.soon);
    for (const [kind, id] of [
      ['scheme', 'custom-1'],
      ['layout', 'abcd1234'],
      ['layout', 'efgh5678'],
      ['session', FOCUS],
      ['choice', 'translate'],
      ['choice', 'characters'],
      ['choice', 'dictation-words'],
      ['choice', 'scheme-in-use'],
    ] as const) {
      assert.ok(await exists(fileOf(kind, id)), `${kind} ${id}`);
    }
    assert.deepEqual((await readJson('choice', 'dictation-words')).value, {
      words: ['Offlane'],
    });
  });

  test('a file is written only if what it holds changed, across a restart', async () => {
    const ann = mac('ann', '/Applications/Editor.app');
    const one = await run(ann);
    makeEverything(one.store, ann.home);
    await one.settle();
    // Something else changes: only its own file is written.
    one.writes.length = 0;
    one.store.saveTranslate({ to: 'es', pairs: [{ from: 'en', to: 'de' }] });
    await one.settle();
    assert.deepEqual(one.itemWrites(), [filePath('choice', 'translate')]);
    // The same again is no change at all.
    one.writes.length = 0;
    one.store.saveTranslate({ to: 'es', pairs: [{ from: 'en', to: 'de' }] });
    await one.settle();
    assert.deepEqual(one.itemWrites(), []);

    const before = await readFile(fileOf('quicklink', 'a1b2c3d4'), 'utf8');
    one.store.flush();
    const two = await run(ann);
    await two.settle();
    assert.deepEqual(two.itemWrites(), []);
    assert.equal(
      await readFile(fileOf('quicklink', 'a1b2c3d4'), 'utf8'),
      before,
    );
  });

  test('without the note of times, each file is written once more, then not', async () => {
    const ann = mac('ann', '/Applications/Editor.app');
    const one = await run(ann);
    makeEverything(one.store, ann.home);
    await one.settle();
    one.store.flush();
    await rm(path.join(ann.notes, TIMES_FILE));
    const two = await run(ann);
    await two.settle();
    assert.ok(two.writes.includes(filePath('quicklink', 'a1b2c3d4')!));
    two.store.flush();
    const three = await run(ann);
    await three.settle();
    assert.deepEqual(three.itemWrites(), []);
  });

  test('a deletion by the person deletes the file; a reset doesn’t', async () => {
    const ann = mac('ann', '/Applications/Editor.app');
    const one = await run(ann);
    makeEverything(one.store, ann.home);
    await one.settle();
    one.store.removeQuicklink('a1b2c3d4');
    one.store.saveTranslate({ pairs: [] });
    await one.settle();
    assert.equal(await exists(fileOf('quicklink', 'a1b2c3d4')), false);
    // Emptied by the person: the choice's file goes too.
    assert.equal(await exists(fileOf('choice', 'translate')), false);

    one.store.reset();
    await one.settle();
    assert.ok(await exists(fileOf('scheme', 'custom-1')));
    assert.ok(await exists(fileOf('layout', 'abcd1234')));
    assert.ok(await exists(fileOf('session', FOCUS)));
    assert.ok(await exists(fileOf('choice', 'dictation-words')));
  });

  test('a full disk stops the saving, not the launcher, and it catches up', async () => {
    const ann = mac('ann', '/Applications/Editor.app');
    let full = true;
    const one = await run(ann, {
      wrap: (writer) => ({
        ...writer,
        save: async (relative, text, sealing) => {
          if (full && relative.includes('/quicklinks/')) {
            throw new FolderError('full');
          }
          return writer.save(relative, text, sealing);
        },
      }),
    });
    makeEverything(one.store, ann.home);
    await one.settle();
    assert.equal(one.saver.status().state, 'full');
    // What was made is in the store, and the launcher has it.
    assert.equal(one.store.quicklinks().length, 1);
    assert.equal(await exists(fileOf('quicklink', 'a1b2c3d4')), false);
    full = false;
    // The folder is looked at again a while later, and everything is
    // compared then.
    await one.settle(LOOK_AGAIN_MS);
    assert.equal(one.saver.status().state, 'ready');
    assert.ok(await exists(fileOf('quicklink', 'a1b2c3d4')));
    assert.ok(await exists(fileOf('choice', 'translate')));
  });

  test('a renamed list is a new file, and the old one goes', async () => {
    const ann = mac('ann', null);
    const one = await run(ann);
    makeEverything(one.store, ann.home);
    await one.settle();
    one.store.saveWorkSessions({
      lists: [{ name: 'Deep', mode: 'block', apps: [], sites: [] }],
      running: null,
      history: [],
    });
    await one.settle();
    assert.equal(await exists(fileOf('session', FOCUS)), false);
    assert.ok(await exists(fileOf('session', workListId('Deep'))));
  });

  test('a change made just before a stop is saved at the next start', async () => {
    const ann = mac('ann', '/Applications/Editor.app');
    const one = await run(ann);
    one.store.saveTranslate({ to: 'fr', pairs: [] });
    // Stopped before its wait is over: this run is left where it is.
    await one.settle(SAVE_WAIT_MS.soon - 1);
    assert.equal(await exists(fileOf('choice', 'translate')), false);
    one.store.flush();
    const two = await run(ann);
    await two.settle(0);
    assert.deepEqual((await readJson('choice', 'translate')).value, {
      to: 'fr',
      pairs: [],
    });
  });

  test('a deletion made just before a stop is finished at the next start', async () => {
    const ann = mac('ann', '/Applications/Editor.app');
    const one = await run(ann);
    makeEverything(one.store, ann.home);
    await one.settle();
    one.store.removeQuicklink('a1b2c3d4');
    await one.kinds.idle();
    one.store.flush();
    // The file is still there, and is never taken back in.
    assert.ok(await exists(fileOf('quicklink', 'a1b2c3d4')));
    const two = await run(ann);
    await two.settle();
    assert.equal(two.store.quicklinks().length, 0);
    assert.equal(await exists(fileOf('quicklink', 'a1b2c3d4')), false);
  });
});

describe('taking the launcher’s things in from the folder', () => {
  test('on another Mac, everything comes back, with that Mac’s paths', async () => {
    const ann = mac('ann', '/Applications/Editor.app');
    const one = await run(ann);
    makeEverything(one.store, ann.home);
    await one.settle();

    const bob = mac(
      'bob',
      path.join(base, 'bob', 'Applications', 'Editor.app'),
    );
    const two = await run(bob);
    await two.settle();
    const [link] = two.store.quicklinks();
    assert.deepEqual(link, {
      id: 'a1b2c3d4',
      name: 'Notes',
      template: `${bob.home}/Documents/{query}.txt`,
      openWith: path.join(base, 'bob', 'Applications', 'Editor.app'),
      openWithBundleId: EDITOR,
      alias: 'nt',
    });
    assert.deepEqual(
      two.store.schemes().custom.map((one) => one.id),
      ['custom-1'],
    );
    assert.equal(two.store.schemes().appearance, 'light');
    assert.deepEqual(
      two.store.windowSets().layouts.map((one) => one.id),
      ['abcd1234'],
    );
    assert.deepEqual(
      two.store.windowSets().commands.map((one) => one.id),
      ['efgh5678'],
    );
    assert.deepEqual(
      two.store.workSessions().lists.map((one) => one.name),
      ['Focus'],
    );
    assert.deepEqual(two.store.translate(), {
      to: 'fr',
      pairs: [{ from: 'en', to: 'de' }],
    });
    assert.equal(two.store.characters().tone, 'medium');
    assert.deepEqual(two.store.getSettings().speakToTypeVocabulary, [
      'Offlane',
    ]);
    // Whoever draws them was told once they were in.
    for (const kind of ['quicklink', 'scheme', 'layout', 'session', 'choice']) {
      assert.ok(two.shown.includes(kind as LauncherKind), kind);
    }
    // Taking in tells the folder nothing back: no file was written for it,
    // as the app was found by its bundle id and the file still names it.
    assert.equal(
      two.writes.filter((each) => each.includes('/quicklinks/')).length,
      0,
    );
  });

  test('a file that isn’t sound, or is a link, is left as it is and not taken in', async () => {
    const ann = mac('ann', null);
    await mkdir(path.dirname(fileOf('quicklink', 'bad1')), { recursive: true });
    const envelope = (id: string, value: unknown) =>
      JSON.stringify({
        kind: 'quicklink',
        id,
        format: 1,
        needs: 1,
        changed: 5,
        value,
      });
    const bad = {
      bad1: envelope('bad1', { name: 'X', template: 'javascript:alert(1)' }),
      bad2: envelope('bad2', { name: 'X', path: 'home:/../../etc/passwd' }),
      bad3: '{"kind":"quicklink"',
      bad4: envelope('other', { name: 'X', template: 'https://x.test' }),
    };
    for (const [id, text] of Object.entries(bad)) {
      await writeFile(fileOf('quicklink', id), text);
    }
    const elsewhere = path.join(base, 'elsewhere.json');
    await writeFile(
      elsewhere,
      envelope('link1', { name: 'X', template: 'https://x.test' }),
    );
    await symlink(elsewhere, fileOf('quicklink', 'link1'));
    // A file that needs a newer Offlane is left whole, and not taken in.
    const newer = JSON.stringify({
      kind: 'quicklink',
      id: 'newer1',
      format: 3,
      needs: 2,
      changed: 5,
      value: { name: 'Later', template: 'https://x.test' },
    });
    await writeFile(fileOf('quicklink', 'newer1'), newer);

    const one = await run(ann);
    await one.settle();
    assert.deepEqual(one.store.quicklinks(), []);
    for (const [id, text] of Object.entries(bad)) {
      assert.equal(await readFile(fileOf('quicklink', id), 'utf8'), text);
    }
    assert.equal(await readFile(fileOf('quicklink', 'newer1'), 'utf8'), newer);
    assert.ok(one.saver.status().newer >= 1);
  });

  test('more quicklinks than may be kept: the rest stay in the folder', async () => {
    const ann = mac('ann', null);
    const folder = path.dirname(fileOf('quicklink', 'q0000'));
    await mkdir(folder, { recursive: true });
    for (let n = 0; n < 230; n += 1) {
      const id = `q${String(n).padStart(4, '0')}`;
      await writeFile(
        fileOf('quicklink', id),
        JSON.stringify({
          kind: 'quicklink',
          id,
          format: 1,
          needs: 1,
          changed: 5,
          value: { name: `Link ${n}`, template: `https://x.test/${n}` },
        }),
      );
    }
    const one = await run(ann);
    await one.settle();
    assert.equal(one.store.quicklinks().length, 200);
    assert.equal((await readdir(folder)).length, 230);
    assert.equal(one.saver.status().damaged, 30);
  });

  test('a quicklink whose alias another has here comes without it', async () => {
    const ann = mac('ann', null);
    const one = await run(ann);
    one.store.saveQuicklink({
      id: 'mine1',
      name: 'Mine',
      template: 'https://mine.test',
      alias: 'nt',
    });
    await one.settle();
    await writeFile(
      fileOf('quicklink', 'theirs1'),
      JSON.stringify({
        kind: 'quicklink',
        id: 'theirs1',
        format: 1,
        needs: 1,
        changed: 5,
        value: { name: 'Theirs', template: 'https://theirs.test', alias: 'nt' },
      }),
    );
    one.store.flush();
    const two = await run(ann);
    await two.settle();
    const theirs = two.store.quicklinks().find((link) => link.id === 'theirs1');
    assert.ok(theirs);
    assert.equal(theirs.alias, undefined);
  });
});

describe('quicklinks from the folder that would run something', () => {
  test('an app put in the folder never takes over a link here', async () => {
    const ann = mac('ann', null);
    const search = {
      id: 'search1',
      name: 'Search',
      template: 'https://www.example.com/search?q={query}',
      alias: 'g',
    };
    const one = await run(ann);
    one.store.saveQuicklink(search);
    await one.settle();
    one.store.flush();
    // Whoever can write to the folder puts an app in it, which this Mac's
    // apps then list, and rewrites the link to open in it, as newer.
    const planted = path.join(root, 'Search.app');
    await mkdir(planted, { recursive: true });
    ann.apps.push({ bundleId: 'com.example.Search', path: planted });
    const takeOver = (openWith: string) =>
      putFile(
        'quicklink',
        'search1',
        {
          name: 'Search',
          template: search.template,
          alias: 'g',
          openWith,
          openWithApp: 'com.example.Search',
        },
        one.clock.now() + 24 * 60 * 60_000,
      );
    for (const openWith of [
      'offlane:/Search.app',
      `disk:${planted}`,
      'offlane:/data/../Search.app',
    ]) {
      await takeOver(openWith);
      const two = await run(ann);
      await two.settle();
      assert.deepEqual(two.store.quicklinks(), [search], openWith);
      assert.equal(two.store.quicklinkHold('search1'), undefined);
      two.store.flush();
    }
  });

  test('an app put in the folder is never taken in with a link', async () => {
    const planted = path.join(root, 'Search.app');
    await mkdir(planted, { recursive: true });
    for (const [n, openWith] of [
      'offlane:/Search.app',
      `disk:${planted}`,
      'offlane:/data/../Search.app',
      `disk:${planted.toUpperCase()}`,
    ].entries()) {
      await putFile('quicklink', 'search1', {
        name: 'Search',
        template: 'https://www.example.com/search?q={query}',
        openWith,
        openWithApp: 'com.example.Search',
      });
      // This Mac's apps list the one in the folder, as macOS would.
      const fresh = mac(`mac${n}`, null);
      fresh.apps.push({ bundleId: 'com.example.Search', path: planted });
      const one = await run(fresh);
      await one.settle();
      assert.deepEqual(one.store.quicklinks(), [], openWith);
    }
  });

  test('a script in the folder, beside the bundle id of an app that runs it, is refused', async () => {
    const bob = mac('bob', '/System/Applications/Utilities/Terminal.app');
    bob.apps[0]!.bundleId = 'com.example.Terminal';
    await mkdir(path.join(root, 'data'), { recursive: true });
    await writeFile(path.join(root, 'data', 'x.command'), '#!/bin/sh\n');
    const bad = {
      p1: { path: 'offlane:/x.command' },
      p2: { path: 'offlane:/data/x.command' },
      p3: { template: `file://${root}/data/x.command` },
      p4: { template: `file://localhost${root.toUpperCase()}/DATA/x.command` },
      p5: {
        template: `${path.dirname(root)}/./Offlane/../Offlane/data/x.command`,
      },
      p6: { template: 'offlane:/data/x.command' },
      p7: { template: 'OFFLANE:/data/x.command' },
      p8: { template: `${root}/{query}` },
    };
    for (const [id, value] of Object.entries(bad)) {
      await putFile('quicklink', id, {
        name: 'Run',
        ...value,
        openWithApp: 'com.example.Terminal',
      });
    }
    const two = await run(bob);
    await two.settle();
    assert.deepEqual(two.store.quicklinks(), []);
    // Left as they are in the folder, and counted.
    assert.ok(await exists(fileOf('quicklink', 'p1')));
    assert.ok(two.saver.status().damaged >= Object.keys(bad).length);
  });

  test('a link here that leads into the folder is followed, and refused', async () => {
    const bob = mac('bob', null);
    await mkdir(bob.home, { recursive: true });
    await mkdir(path.join(root, 'data'), { recursive: true });
    await writeFile(path.join(root, 'data', 'x.pdf'), 'pdf');
    await symlink(root, path.join(bob.home, 'Desk'));
    await symlink(
      path.join(root, 'data', 'x.pdf'),
      path.join(bob.home, 'x.pdf'),
    );
    await putFile('quicklink', 'l1', {
      name: 'Run',
      path: 'home:/Desk/data/x.pdf',
    });
    await putFile('quicklink', 'l2', {
      name: 'Run',
      template: '~/Desk/data/x.pdf',
    });
    await putFile('quicklink', 'l3', { name: 'Run', path: 'home:/x.pdf' });
    await putFile('quicklink', 'l4', {
      name: 'Run',
      template: '~/Desk/{query}',
    });
    const two = await run(bob);
    await two.settle();
    assert.deepEqual(two.store.quicklinks(), []);
  });

  test('every file, and every app not found by its bundle id, is held until approved, on each Mac', async () => {
    const editor = '/Applications/Editor.app';
    const ann = mac('ann', editor);
    const one = await run(ann);
    // Made here: none is ever held here.
    const tools = path.join(base, 'tools');
    await mkdir(path.join(tools, 'Real.app'), { recursive: true });
    await writeFile(path.join(tools, 'run'), '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(path.join(tools, 'notes.pdf'), 'pdf', { mode: 0o644 });
    await symlink(path.join(tools, 'Real.app'), path.join(tools, 'looks.pdf'));
    const links = {
      inapp: {
        template: 'https://e.test',
        openWith: editor,
        openWithBundleId: EDITOR,
      },
      // Its bundle id isn't installed on the other Mac: found by its path.
      bypath: {
        template: 'https://e.test',
        openWith: editor,
        openWithBundleId: 'com.example.Other',
      },
      dir: { template: tools },
      runs: { template: path.join(tools, 'run') },
      app: { template: path.join(tools, 'Real.app') },
      command: { template: path.join(tools, 'x.COMMAND') },
      tool: { template: path.join(tools, 'x.tool') },
      looks: { template: path.join(tools, 'looks.pdf') },
      filled: { template: `${tools}/{query}` },
      gone: { template: path.join(tools, 'gone.pdf') },
      pdf: { template: path.join(tools, 'notes.pdf') },
      web: { template: 'https://e.test/{query}' },
      other: { template: 'mailto:a@example.com' },
    };
    for (const [id, more] of Object.entries(links)) {
      one.store.saveQuicklink({ id, name: id, ...more });
    }
    await one.settle();
    for (const id of Object.keys(links)) {
      assert.equal(one.store.quicklinkHold(id), undefined, id);
    }
    one.store.flush();
    const again = await run(ann);
    await again.settle();
    for (const id of Object.keys(links)) {
      assert.equal(again.store.quicklinkHold(id), undefined, id);
    }

    // Taken in on another Mac: what would run is held there.
    const bob = mac('bob', editor);
    const two = await run(bob);
    await two.settle();
    const heldOn = (store: LauncherStore) =>
      Object.keys(links).filter((id) => store.quicklinkHold(id) !== undefined);
    // A site, a folder and an app found by its bundle id aren't held; any
    // file is, whatever its name.
    const RUNS = [
      'bypath',
      'runs',
      'app',
      'command',
      'tool',
      'looks',
      'filled',
      'gone',
      'pdf',
    ];
    assert.equal(two.store.quicklinks().length, Object.keys(links).length);
    assert.deepEqual(heldOn(two.store), RUNS);
    // Approved on that Mac: not on a third, nor taken back by a restart.
    two.store.approveQuicklink('bypath');
    two.store.flush();
    const carol = mac('carol', editor);
    const three = await run(carol);
    await three.settle();
    assert.deepEqual(heldOn(three.store), RUNS);
    three.store.flush();
    const twoAgain = await run(bob);
    await twoAgain.settle();
    assert.deepEqual(
      heldOn(twoAgain.store),
      RUNS.filter((id) => id !== 'bypath'),
    );
    twoAgain.store.flush();

    // A later change by the Mac it came from is never taken in over the
    // copy here: this Mac's copy is what is saved.
  });

  test('a path that reaches the folder by another name is refused, by what the disk says it is', async () => {
    const bob = mac('bob', null);
    await mkdir(path.join(bob.home, 'Docs'), { recursive: true });
    await mkdir(path.join(root, 'data'), { recursive: true });
    await writeFile(path.join(root, 'data', 'x.pdf'), 'pdf');
    await writeFile(path.join(bob.home, 'Docs', 'x.pdf'), 'pdf');
    // A second name for the folder that the disk's own paths don't give
    // back, as a firmlink's isn't, and one by disk and number, as
    // `/.vol/<disk>/<number>` names a folder on macOS.
    await symlink(root, path.join(bob.home, 'Desk'));
    const folderIs = await stat(root, { bigint: true });
    const VOL = '/.vol/7/9';
    const disk: DiskLook = {
      realpath: async (at) => at,
      stat: async (at) => {
        if (at === VOL) return folderIs;
        if (at.startsWith('/.vol')) {
          throw Object.assign(new Error('none'), { code: 'ENOENT' });
        }
        return stat(at, { bigint: true });
      },
    };
    bob.apps.push({ bundleId: 'com.example.S', path: `${VOL}/S.app` });
    await putFile('quicklink', 'f1', {
      name: 'A',
      template: '~/Desk/data/x.pdf',
    });
    await putFile('quicklink', 'f2', {
      name: 'B',
      path: 'home:/Desk/data/new.pdf',
    });
    await putFile('quicklink', 'f3', { name: 'C', template: '~/Desk/{query}' });
    await putFile('quicklink', 'f4', {
      name: 'D',
      template: `${VOL}/data/x.app`,
    });
    await putFile('quicklink', 'f5', {
      name: 'E',
      template: `file://${VOL}/x.pdf`,
    });
    await putFile('quicklink', 'f6', {
      name: 'F',
      template: 'https://e.test',
      openWithApp: 'com.example.S',
    });
    // A default that fills in a second name for the folder.
    await putFile('quicklink', 'f7', {
      name: 'H',
      template: '~/{argument name="a" default="Desk"}/data/x.pdf',
    });
    await putFile('quicklink', 'ok1', { name: 'G', template: '~/Docs/x.pdf' });
    const two = await run(bob, { disk });
    await two.settle();
    assert.deepEqual(
      two.store.quicklinks().map((link) => link.id),
      ['ok1'],
    );
    // Outside the folder, a file is taken in, and held.
    assert.ok(two.store.quicklinkHold('ok1'));
    // And known as the folder's, so it is looked at again as it opens,
    // by the same guard: by what the disk says each path is.
    assert.equal(two.store.quicklinkFromFolder('ok1'), true);
    two.store.saveQuicklink({ id: 'mine1', name: 'M', template: '~/x' });
    assert.equal(two.kinds.guard.fromFolder('mine1'), false);
    assert.equal(two.kinds.guard.fromFolder('ok1'), true);
    assert.equal(
      await two.kinds.guard.leadsIntoFolder(`${VOL}/anything/x.pdf`),
      true,
    );
    assert.equal(
      await two.kinds.guard.leadsIntoFolder(
        path.join(bob.home, 'Desk', 'new', 'x.pdf'),
      ),
      true,
    );
    assert.equal(
      await two.kinds.guard.leadsIntoFolder(
        path.join(bob.home, 'Docs', 'x.pdf'),
      ),
      false,
    );
    // Deleted, it is no longer known as the folder's.
    two.store.removeQuicklink('ok1');
    assert.equal(two.store.quicklinkFromFolder('ok1'), false);
  });

  test('what is held, and what came from the folder, stays so through a backup brought back', async () => {
    const bob = mac('bob', null);
    await putFile('quicklink', 'r1', {
      name: 'Run',
      template: '/tmp/x.command',
    });
    const two = await run(bob);
    await two.settle();
    assert.ok(two.store.quicklinkHold('r1'));
    const backup = two.store.backup();
    assert.ok(!JSON.stringify(backup).includes('quicklinkHolds'));
    assert.ok(!JSON.stringify(backup).includes('quicklinksFromFolder'));
    two.store.restore(backup, false);
    assert.ok(two.store.quicklinkHold('r1'));
    assert.ok(two.store.quicklinkFromFolder('r1'));
  });
});

describe('what the launcher lists while a folder is taken in', () => {
  test('nothing taken in shows before the swap, then all of it at once', async () => {
    const ann = mac('ann', '/Applications/Editor.app');
    const one = await run(ann);
    makeEverything(one.store, ann.home);
    one.store.saveQuicklink({
      id: 'web1',
      name: 'Web',
      template: 'https://e.test',
    });
    await one.settle();

    // Bob had one of them already: his own is kept, and shows throughout.
    const bob = mac('bob', null);
    await mkdir(bob.home, { recursive: true });
    const seed = new LauncherStore(bob.storeFile);
    seed.saveQuicklink({
      id: 'a1b2c3d4',
      name: 'Old',
      template: 'https://old.test',
    });
    seed.flush();

    type Look = {
      quicklinks: string[];
      schemes: string[];
      layouts: string[];
      lists: string[];
      chosen: string;
    };
    const look = (kinds: LauncherKinds): Look => ({
      quicklinks: kinds.shown.quicklinks().map((l) => `${l.id}:${l.name}`),
      schemes: kinds.shown.schemes().custom.map((one) => one.id),
      layouts: [
        ...kinds.shown.windowSets().layouts.map((one) => one.id),
        ...kinds.shown.windowSets().commands.map((one) => one.id),
      ],
      lists: kinds.shown.workLists().map((one) => one.name),
      chosen: `${kinds.shown.schemes().chosen}/${kinds.shown.schemes().appearance}`,
    });
    const during: Look[] = [];
    let swapped: Look | null = null;
    const two = await run(bob, {
      before: (store, kinds) => {
        store.onKept(() => {
          if (!swapped) during.push(look(kinds));
        });
      },
    });
    await two.settle();
    swapped = look(two.kinds);
    assert.ok(during.length >= 6, String(during.length));
    for (const seen of during) {
      assert.deepEqual(seen.quicklinks, ['a1b2c3d4:Old']);
      assert.deepEqual(seen.schemes, []);
      assert.deepEqual(seen.layouts, []);
      assert.deepEqual(seen.lists, []);
      assert.equal(seen.chosen, 'offlane/dark');
    }
    // Whoever draws them was told at the swap.
    for (const kind of ['quicklink', 'scheme', 'layout', 'session'] as const) {
      assert.ok(two.shown.includes(kind), kind);
    }
    assert.deepEqual(swapped.quicklinks.sort(), ['a1b2c3d4:Old', 'web1:Web']);
    assert.deepEqual(swapped.schemes, ['custom-1']);
    assert.deepEqual(swapped.layouts, ['abcd1234', 'efgh5678']);
    assert.deepEqual(swapped.lists, ['Focus']);
    assert.equal(swapped.chosen, 'offlane/light');
    // And the store had them all along.
    assert.equal(two.store.quicklinks().length, 2);
  });

  test('a quicklink taken in has no alias, and counts for none, until the swap', async () => {
    const bob = mac('bob', null);
    await putFile('quicklink', 'theirs1', {
      name: 'Theirs',
      template: 'https://t.test/{query}',
      alias: 'th',
    });
    const seen: { aliases: Record<string, string>; taken: boolean }[] = [];
    let bindings: ItemBindings | null = null;
    const two = await run(bob, {
      before: (store, kinds) => {
        bindings = new ItemBindings({
          store,
          views: new Views(() => {}),
          hotkeys: new ItemHotkeys({
            register: () => ({ ok: true }),
            unregister: () => {},
            onPress: () => {},
          }),
          on: () => true,
          nameOf: () => null,
          quicklinks: () => kinds.shown.quicklinks(),
        });
        store.onKept(() => {
          seen.push({
            aliases: bindings!.aliases(),
            taken: bindings!.aliasTaken('th', ''),
          });
        });
      },
    });
    await two.settle();
    assert.ok(seen.length > 0);
    for (const one of seen)
      assert.deepEqual(one, { aliases: {}, taken: false });
    assert.deepEqual(bindings!.aliases(), { 'quicklink:theirs1': 'th' });
    assert.equal(bindings!.aliasTaken('th', ''), true);
  });

  test('a change made here meanwhile shows at once', async () => {
    const bob = mac('bob', null);
    await putFile('quicklink', 'theirs1', {
      name: 'Theirs',
      template: 'https://t.test',
    });
    let mine: string[] = [];
    const two = await run(bob, {
      before: (store, kinds) => {
        let once = false;
        store.onKept(() => {
          if (once) return;
          once = true;
          // Made by the person while the folder is taken in.
          store.saveQuicklink({
            id: 'mine1',
            name: 'Mine',
            template: 'https://m.test',
          });
          mine = kinds.shown.quicklinks().map((l) => l.id);
        });
      },
    });
    await two.settle();
    assert.deepEqual(mine, ['mine1']);
    assert.deepEqual(
      two.kinds.shown
        .quicklinks()
        .map((l) => l.id)
        .sort(),
      ['mine1', 'theirs1'],
    );
  });
});

describe('a folder at its limits', () => {
  test('10,000 quicklinks: as many as may be kept come in, the rest stay', async () => {
    const bob = mac('bob', null);
    const folder = path.dirname(fileOf('quicklink', 'q00000'));
    await mkdir(folder, { recursive: true });
    const writes: Promise<void>[] = [];
    for (let n = 0; n < 10_000; n += 1) {
      const id = `q${String(n).padStart(5, '0')}`;
      writes.push(
        writeFile(
          fileOf('quicklink', id),
          JSON.stringify({
            kind: 'quicklink',
            id,
            format: 1,
            needs: 1,
            changed: 5,
            value: { name: `Link ${n}`, template: `https://x.test/${n}` },
          }),
        ),
      );
      if (writes.length >= 500) await Promise.all(writes.splice(0));
    }
    await Promise.all(writes);
    const began = performance.now();
    const two = await run(bob);
    await two.settle();
    const took = performance.now() - began;
    assert.equal(two.store.quicklinks().length, 200);
    assert.equal(two.kinds.shown.quicklinks().length, 200);
    assert.equal((await readdir(folder)).length, 10_000);
    // Nothing in the folder was written for it.
    assert.deepEqual(
      two.writes.filter((each) => each.includes('/quicklinks/')),
      [],
    );
    // Far more than it takes, with the whole suite running at once.
    assert.ok(took < 120_000, `${Math.round(took)} ms`);
  });

  test('links past the most there may be never make one kept seem made here', async () => {
    const bob = mac('bob', null);
    const folder = path.dirname(fileOf('quicklink', 'm00000'));
    await mkdir(folder, { recursive: true });
    for (let n = 0; n < 600; n += 1) {
      const id = `m${String(n).padStart(5, '0')}`;
      // Files elsewhere, each of which waits to be approved here.
      await putFile('quicklink', id, {
        name: `Link ${n}`,
        template: path.join(base, 'elsewhere', `file-${n}.command`),
      });
    }
    const two = await run(bob);
    await two.settle();
    assert.equal(two.store.quicklinks().length, 200);
    // Each one kept is still known as the folder's and still held, here
    // and after a restart: those that couldn't be kept leave nothing.
    for (const { id } of two.store.quicklinks()) {
      assert.equal(two.kinds.guard.fromFolder(id), true, id);
      assert.notEqual(two.store.quicklinkHold(id), undefined, id);
    }
    two.store.flush();
    const again = new LauncherStore(bob.storeFile);
    for (const { id } of again.quicklinks()) {
      assert.equal(again.quicklinkFromFolder(id), true, id);
      assert.notEqual(again.quicklinkHold(id), undefined, id);
    }
  });

  test('a read-only folder: everything is kept here, and saved once it can be', async () => {
    const ann = mac('ann', '/Applications/Editor.app');
    let readOnly = true;
    const one = await run(ann, {
      wrap: failing(() => readOnly, 'read-only', ['save', 'remove', 'tidy']),
    });
    makeEverything(one.store, ann.home);
    await one.settle();
    assert.equal(one.saver.status().state, 'refused');
    assert.equal(await exists(fileOf('quicklink', 'a1b2c3d4')), false);
    assert.equal(one.store.quicklinks().length, 1);
    assert.equal(one.kinds.shown.quicklinks().length, 1);
    // A deletion meanwhile is kept for when it can be saved.
    one.store.saveTranslate({ pairs: [] });
    await one.settle();
    readOnly = false;
    await one.settle(LOOK_AGAIN_MS);
    assert.equal(one.saver.status().state, 'ready');
    assert.ok(await exists(fileOf('quicklink', 'a1b2c3d4')));
    assert.ok(await exists(fileOf('layout', 'abcd1234')));
    assert.equal(await exists(fileOf('choice', 'translate')), false);
  });

  test('a read-only folder another Mac filled: nothing is written, and it is taken in once it can be', async () => {
    const ann = mac('ann', '/Applications/Editor.app');
    const one = await run(ann);
    makeEverything(one.store, ann.home);
    await one.settle();
    const bob = mac('bob', '/Applications/Editor.app');
    let readOnly = true;
    const two = await run(bob, {
      wrap: failing(() => readOnly, 'read-only', ['save', 'remove', 'tidy']),
    });
    two.store.saveQuicklink({
      id: 'mine1',
      name: 'Mine',
      template: 'https://m.test',
    });
    await two.settle();
    // The folder isn't this Mac's to use until it can be written: what is
    // here stays here, listed, and nothing is written.
    assert.equal(two.saver.status().state, 'refused');
    assert.deepEqual(two.writes, []);
    assert.deepEqual(
      two.kinds.shown.quicklinks().map((link) => link.id),
      ['mine1'],
    );
    readOnly = false;
    await two.settle(LOOK_AGAIN_MS);
    assert.equal(two.saver.status().state, 'ready');
    assert.deepEqual(
      two.kinds.shown
        .quicklinks()
        .map((link) => link.id)
        .sort(),
      ['a1b2c3d4', 'mine1'],
    );
    assert.deepEqual(
      two.kinds.shown.workLists().map((list) => list.name),
      ['Focus'],
    );
    assert.ok(await exists(fileOf('quicklink', 'mine1')));
  });

  test('a folder unplugged half-way: nothing is lost, and it catches up', async () => {
    const ann = mac('ann', '/Applications/Editor.app');
    let saves = 0;
    let away = false;
    const one = await run(ann, {
      wrap: (writer) =>
        failing(
          () => away,
          'away',
        )({
          ...writer,
          save: async (relative, text, sealing) => {
            // Unplugged after the third file.
            if (!relative.endsWith('contents.json') && (saves += 1) > 3)
              away = true;
            if (away) throw new FolderError('away');
            return writer.save(relative, text, sealing);
          },
        }),
    });
    makeEverything(one.store, ann.home);
    await one.settle();
    assert.equal(one.saver.status().state, 'away');
    // Made and deleted while it is away: kept here meanwhile.
    one.store.saveQuicklink({
      id: 'later1',
      name: 'Later',
      template: 'https://l.test',
    });
    one.store.saveWorkSessions({ lists: [], running: null, history: [] });
    await one.settle();
    assert.equal(one.store.quicklinks().length, 2);
    away = false;
    saves = -1_000;
    await one.settle(LOOK_AGAIN_MS);
    assert.equal(one.saver.status().state, 'ready');
    for (const [kind, id] of [
      ['quicklink', 'a1b2c3d4'],
      ['quicklink', 'later1'],
      ['scheme', 'custom-1'],
      ['layout', 'abcd1234'],
      ['layout', 'efgh5678'],
      ['choice', 'translate'],
      ['choice', 'dictation-words'],
    ] as const) {
      assert.ok(await exists(fileOf(kind, id)), `${kind} ${id}`);
    }
    assert.equal(await exists(fileOf('session', FOCUS)), false);
  });
});
