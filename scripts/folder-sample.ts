// SPDX-License-Identifier: GPL-3.0-or-later
// Makes a sample Offlane folder, as this version writes one: one of every
// kind of thing and every part, written by the folder's real owner from
// values made by each kind's own writers, and the settings parts from the
// real stores on a temporary data folder. A copy of it is kept in the
// repository from every release that changes a form, and never edited, so
// that each later version can be made to open it (scripts/folder-forms.ts).
//
// Everything in it is made up. Its locked files are locked with
// SAMPLE_PASSWORD, which is no secret: it is only for opening samples in
// tests. It is always made in the folder it is given, with no default.
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { Fields } from '../shared/folder/envelope';
import { dayToSave } from '../shared/folder/history';
import type { Kind } from '../shared/folder/kinds';
import {
  choiceFiles,
  type LauncherPlace,
  quicklinkFile,
  schemeFile,
  windowSetFile,
  workListFile,
} from '../shared/folder/launcherItems';
import {
  padPageFields,
  padPictureFields,
  recipeFields,
  ruleFields,
  signatureFields,
  snippetFields,
} from '../shared/folder/lockedItems';
import { KEY_LOCK, QUIT_SAVE_MS } from '../shared/folder/saving';
import { BUILT_IN_SCHEMES } from '../shared/launcher/schemeBuiltIns';
import type { Launch } from '../shared/launcher/launch';
import { RECIPE_VERSION } from '../shared/recipes/types';
import { RULE_VERSION } from '../shared/rules/types';
import { defineOptions, select, toggle } from '../shared/tools';
import { KEY_CHATTER_FILTER } from '../shared/tweaks/catalog';
import { FolderCatalogue } from '../src/folder/catalogue';
import { FolderInStep } from '../src/folder/inStep';
import { lockFolderKey, makeFolderKey } from '../src/folder/key';
import { workListId } from '../src/folder/launcherKinds';
import { makeFolder } from '../src/folder/place';
import {
  type FolderKind,
  FolderSaver,
  type WorkingItem,
} from '../src/folder/saver';
import { joinSettingsParts } from '../src/folder/settingsParts';
import { folderOps } from '../src/folder/writer';
import type { KeySealer } from '../src/launcher/db';
import type { Clock } from '../src/launcher/scheduler';
import { LauncherStore } from '../src/launcher/store';
import { HomeLayoutStore } from '../src/storage/home-layout';
import { SettingsStore } from '../src/storage/settings';
import { ToolSettings } from '../src/storage/tool-settings';
import { Tweaks } from '../src/tweaks';

/** What a sample's locked files are locked with: only for tests. */
export const SAMPLE_PASSWORD = 'sample folder password';
/** The made-up Mac that wrote every sample. */
export const SAMPLE_MAC = '5a3c0f1e-2b4d-4e6f-8a9b-0c1d2e3f4a5b';
/** The name the Mac that made the sample goes by. */
export const SAMPLE_MAC_NAME = 'Sample Mac';
/** The made-up home folder its paths were saved from. */
export const SAMPLE_HOME = '/Users/sample';
/** The scrypt cost a sample's key is locked at: the least there is, as a
 *  sample guards nothing. */
const SAMPLE_COST = 10;
/** When every sample was made: a fixed time, so two are alike. */
const MADE = Date.UTC(2026, 11, 13, 9, 0, 0);

/** A PNG of one transparent pixel, as base64. */
const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** A clock that moves only when told. */
class StillClock implements Clock {
  at = MADE;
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

/** Snapshots aren't made in a new folder; this only has to work. */
const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text, 'utf8'),
  decrypt: async (data) => data.toString('utf8'),
};

/** One kind's working copy, held in memory, as its own writers made it. */
class SampleKind implements FolderKind {
  readonly items = new Map<string, WorkingItem>();
  constructor(readonly kind: Kind) {}
  async list() {
    return [...this.items.keys()];
  }
  async read(id: string) {
    return this.items.get(id) ?? null;
  }
  check(): Fields | null {
    return null;
  }
  async takeIn() {}
  put(id: string, value: Fields) {
    this.items.set(id, { value, changed: MADE });
  }
}

const hex = (seed: string) => seed.repeat(32).slice(0, 32);

/** One of every kind of thing, made by each kind's own writers, from the
 *  Offlane folder at `folder`. */
export function sampleItems(folder: string): Map<Kind, Map<string, Fields>> {
  const roots = { home: SAMPLE_HOME, folder };
  const here: LauncherPlace = {
    roots,
    appPath: () => null,
    bundleOf: (at) =>
      at === '/Applications/Safari.app' ? 'com.apple.Safari' : null,
  };
  const items = new Map<Kind, Map<string, Fields>>();
  const add = (kind: Kind, id: string, value: Fields) => {
    const each = items.get(kind) ?? new Map<string, Fields>();
    each.set(id, value);
    items.set(kind, each);
  };

  add(
    'quicklink',
    'ql-search',
    quicklinkFile(
      {
        id: 'ql-search',
        name: 'Search Docs',
        template: 'https://example.com/search?q={query}',
        openWith: '/Applications/Safari.app',
        alias: 'docs',
        tags: ['work'],
      },
      here,
    ),
  );
  add(
    'quicklink',
    'ql-movies',
    quicklinkFile(
      { id: 'ql-movies', name: 'Movies', template: `${SAMPLE_HOME}/Movies` },
      here,
    ),
  );
  const [scheme] = BUILT_IN_SCHEMES;
  add('scheme', 'my-scheme', schemeFile({ ...scheme, id: 'my-scheme' }));
  add(
    'layout',
    'desk0001',
    windowSetFile({
      of: 'layout',
      layout: {
        id: 'desk0001',
        name: 'Desk',
        windows: [
          {
            bundleId: 'com.example.Editor',
            app: 'Editor',
            title: 'Notes',
            frame: { x: 0, y: 0, width: 800, height: 600 },
          },
        ],
      },
    }),
  );
  add(
    'layout',
    'leftthird',
    windowSetFile({
      of: 'command',
      command: {
        id: 'leftthird',
        name: 'Left Third',
        part: { x: 0, y: 0, width: 1 / 3, height: 1 },
      },
    }),
  );
  add(
    'session',
    workListId('Focus'),
    workListFile({
      name: 'Focus',
      mode: 'block',
      apps: [{ bundleId: 'com.example.Chat', name: 'Chat' }],
      sites: ['example.com', '*.example.org'],
    }),
  );
  for (const [id, value] of choiceFiles({
    translate: { to: 'de', pairs: [{ from: 'en', to: 'de' }] },
    characters: { recents: ['é'], own: { é: ['accent'] }, tone: null },
    words: ['Offlane'],
    schemes: { chosen: 'my-scheme', appearance: 'light' },
  })) {
    add('choice', id, value);
  }

  add(
    'snippet',
    'sn-address',
    snippetFields({
      name: 'Address',
      text: '1 Sample Street',
      keyword: ';addr',
      tags: ['home'],
      format: 'plain',
      created: MADE,
    }),
  );
  add(
    'snippet',
    'sn-plain',
    snippetFields({
      name: 'Thanks',
      text: 'Thank you!',
      keyword: null,
      tags: [],
      format: 'plain',
      created: MADE,
    }),
  );
  const page = hex('a1');
  add(
    'pad',
    page,
    padPageFields({
      title: 'A Page',
      text: 'A Page\n\nWith a line.',
      created: MADE,
      pinned: true,
      binned: null,
    }),
  );
  add(
    'padPicture',
    hex('b2'),
    padPictureFields({
      page,
      type: 'image/png',
      bytes: PIXEL,
      created: MADE,
    }),
  );
  add(
    'signature',
    hex('c3'),
    signatureFields({
      label: 'Signature',
      kind: 'drawn',
      made: MADE,
      width: 1,
      height: 1,
      png: PIXEL,
    }),
  );
  const recipe = hex('d4');
  add(
    'recipe',
    recipe,
    recipeFields(
      {
        v: RECIPE_VERSION,
        id: recipe,
        name: 'To MP3',
        accepts: ['audio'],
        steps: [
          { toolId: 'convert-audio', values: { format: 'MP3' }, ask: [] },
        ],
        end: {
          save: { folder: `${SAMPLE_HOME}/Music` },
          // A recipe's own field, never awaited.
          // oxlint-disable-next-line unicorn/no-thenable
          then: ['reveal'],
        },
      },
      MADE,
      roots,
    ),
  );
  const rule = ruleFields(
    {
      v: RULE_VERSION,
      id: hex('e5'),
      on: true,
      folder: `${SAMPLE_HOME}/Downloads`,
      match: { kinds: ['audio'], name: '*.wav', olderThanDays: 1 },
      recipeId: recipe,
      original: { moveTo: `${SAMPLE_HOME}/Done` },
    },
    roots,
  );
  if (!rule) throw new Error('The sample rule could not be saved.');
  add('rule', hex('e5'), rule);
  const day = dayToSave(
    [
      {
        id: '0b9e2c5a-4f1d-4c3e-9a8b-7c6d5e4f3a2b',
        toolId: 'convert-audio',
        title: 'Song.wav',
        summary: 'Converted to MP3',
        meta: { files: 1 },
        state: JSON.stringify({ files: ['ftok-1'] }),
        createdAt: MADE,
        updatedAt: MADE,
        results: { 'job-1': [`${folder}/data/Song.mp3`] },
      },
    ],
    [
      {
        token: 'ftok-1',
        path: `${SAMPLE_HOME}/Music/Song.wav`,
        name: 'Song.wav',
        size: 1024,
        type: 'audio/wav',
      },
    ],
    roots,
  );
  if (!day) throw new Error('The sample day could not be saved.');
  add('history', '2026-12-13', day.value);
  return items;
}

/** The tools the sample's settings are kept for. */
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

/**
 * Makes a sample Offlane folder at `root`, which must not exist yet,
 * written by `writtenBy`. Its working copy is made in a temporary folder of
 * its own, and taken away after.
 */
export async function makeSample(
  root: string,
  writtenBy: string,
): Promise<void> {
  const work = await realpath(
    await mkdtemp(path.join(tmpdir(), 'offlane-sample-')),
  );
  const data = path.join(work, 'data');
  const notes = path.join(work, 'notes');
  await mkdir(data, { recursive: true });
  const clock = new StillClock();
  const { id } = await makeFolder(root, { writtenBy, now: () => MADE });
  const key = makeFolderKey();
  const lock = await lockFolderKey(key, SAMPLE_PASSWORD, id, SAMPLE_COST);
  const writer = folderOps(root);
  const made = await writer.load('support/folder.json');
  if (made.status !== 'ok') throw new Error('The sample folder wasn’t made.');
  const own = JSON.parse(made.text) as Fields;
  await writer.save(
    'support/folder.json',
    `${JSON.stringify({ ...own, [KEY_LOCK]: lock }, null, 2)}\n`,
  );

  const app = new SettingsStore(
    path.join(data, 'settings.json'),
    `${SAMPLE_HOME}/Downloads`,
  );
  const launcher = new LauncherStore(path.join(data, 'launcher.json'), () =>
    clock.now(),
  );
  const tools = new ToolSettings(path.join(data, 'tool-settings.json'), {
    launchOf: (tool) => (tool === 'convert-audio' ? toolLaunch : undefined),
    optionsOf: (tool) => (tool === 'convert-audio' ? toolOptions : undefined),
  });
  const tweaks = new Tweaks({
    file: path.join(data, 'tweaks.json'),
    need: () => 'granted',
    ask: () => {},
    macos: () => '15.0',
    log: () => {},
  });
  tweaks.add({ spec: KEY_CHATTER_FILTER, start: () => {}, stop: () => {} });
  const home = new HomeLayoutStore(path.join(data, 'home-layout.json'));
  home.set({ v: 1, tiles: [{ id: 'clock' }] });

  app.update({ maxConcurrent: 3 });
  launcher.setSettings({ showOn: 'key-window' });
  launcher.saveBinding('app:com.apple.Safari', {
    alias: 'sf',
    hotkey: 'Control+Alt+S',
  });
  launcher.savePins(
    { items: ['app:com.apple.Safari'], actions: {} },
    { items: ['app:com.apple.Chess'], actions: [] },
  );
  launcher.recordUse('app:com.apple.Safari', 'saf');
  launcher.recordCalc({ expression: '2+2', result: '4', copy: '4' });
  tools.note('convert-audio', { format: 'WAV', loud: true });
  await tweaks.set({
    id: 'key-chatter-filter',
    on: true,
    options: { ms: '50' },
  });

  const catalogue = new FolderCatalogue(notes);
  const saver = new FolderSaver({
    root,
    notes,
    writer,
    macId: async () => SAMPLE_MAC,
    macName: async () => SAMPLE_MAC_NAME,
    macKey: { read: async (folder) => (folder === id ? key : null) },
    sealer,
    clock,
    inStep: catalogue,
    log: () => {},
  });
  const kinds = new Map<Kind, SampleKind>();
  for (const [kind, each] of sampleItems(root)) {
    const part = new SampleKind(kind);
    for (const [itemId, value] of each) part.put(itemId, value);
    kinds.set(kind, part);
    saver.join(part);
  }
  const inStep = new FolderInStep({ saver, catalogue, notes });
  const parts = joinSettingsParts(inStep, {
    folder: saver,
    notes,
    macId: async () => SAMPLE_MAC,
    app,
    launcher,
    tools,
    tweaks,
    setLauncherSetting: async () => {},
    home,
    now: () => clock.now(),
  });
  try {
    await inStep.start();
    for (const [kind, part] of kinds) {
      for (const itemId of part.items.keys()) saver.changed(kind, itemId);
    }
    await parts.idle();
    await inStep.idle();
    clock.advance(16 * 60_000);
    await saver.idle();
    await inStep.idle();
    await parts.idle();
    await saver.saveNow();
  } finally {
    parts.stop();
    const stopping = saver.stop();
    clock.advance(QUIT_SAVE_MS);
    await stopping;
    // The stores write their files a moment after a change: written now,
    // before their folder is taken away.
    app.flush();
    launcher.flush();
    tools.flush();
    home.flush();
    await rm(work, { recursive: true, force: true });
  }
}
