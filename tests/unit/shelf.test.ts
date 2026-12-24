// SPDX-License-Identifier: GPL-3.0-or-later
// Shelve Everything and Restore: which apps are shelved, the shelf's format
// as it is kept and read back, the scripts that read and reopen tabs, which
// tabs and windows go where on restoring, and apps that refuse to quit. The
// Mac is a fake, as are the clock, the waits and every script run: no real
// app is quit or opened. The shelf is kept as it is in the app, sealed in a
// temporary folder beside a launcher database with a fake key.
import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { RunningApp } from '../../shared/launcher/appActions';
import {
  APP_COMMANDS,
  checkItemId,
  mayHaveHotkey,
} from '../../shared/launcher/commands';
import {
  afterQuit,
  appLine,
  browserSettled,
  FORGET_SHELF_COMMAND,
  keepableUrl,
  MAX_REOPEN_BYTES,
  MAX_SHELF_TABS,
  namesLine,
  readShelf,
  readTabs,
  reopenArgs,
  SHELF_COMMANDS,
  SHELF_VERSION,
  type Shelf,
  shelfCandidates,
  shelfOf,
  shelvedLine,
  SHELVE_COMMAND,
  STEADY_LOOKS,
  tabScripts,
  tabsToOpen,
  windowsSettled,
  writeShelf,
} from '../../shared/launcher/shelf';
import type { RunDone, RunResult } from '../../shared/launcher/types';
import type {
  DetailView,
  FormValues,
  FormView,
} from '../../shared/launcher/views';
import type { RunScript } from '../../src/launcher/applescript';
import { LauncherDatabase } from '../../src/launcher/database';
import { type KeySealer, SHELF_FILE } from '../../src/launcher/db';
import {
  LOOK_MS,
  QUIT_WAIT_MS,
  ShelfFeature,
} from '../../src/launcher/features/shelf';
import { ShelfFile } from '../../src/launcher/shelfFile';
import type { SubmitForm } from '../../src/launcher/views';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'shelf-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => path.join(root, String((dirs += 1)));

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

const OWN = 'app.offlane.Offlane';
const SAFARI = 'com.apple.Safari';
const CHROME = 'com.google.Chrome';
const NOTES = 'com.example.notes';
const EDITOR = 'com.example.editor';

const running = (
  pid: number,
  bundleId: string,
  more: Partial<RunningApp> = {},
): RunningApp => ({
  pid,
  bundleId,
  path: `/Applications/${bundleId.split('.').pop()}.app`,
  hidden: false,
  front: false,
  ...more,
});

const frame = (x: number, y: number, width = 800, height = 600) => ({
  x,
  y,
  width,
  height,
});

/** What a read script answers: each tab four fields, each ended by a NUL. */
const tabsOutput = (windows: { shown: number; urls: string[] }[]) =>
  windows
    .flatMap(({ shown, urls }, w) =>
      urls.map((url, t) =>
        [String(w + 1), t === shown ? '1' : '0', url, `Title ${url}`]
          .map((field) => `${field}\0`)
          .join(''),
      ),
    )
    .join('');

// ---- Which apps are shelved

describe('which apps are shelved', () => {
  test('only Dock apps with a bundle id and a bundle, never Finder or Offlane', () => {
    const apps = [
      running(1, NOTES, { front: true }),
      running(2, 'com.apple.finder', {
        path: '/System/Library/CoreServices/Finder.app',
      }),
      running(3, OWN),
      running(4, 'com.example.menubar'),
      running(5, '', { path: '/Applications/Nameless.app' }),
      running(6, 'com.example.tool', { path: '/usr/local/bin/tool' }),
      running(7, EDITOR, { hidden: true }),
    ];
    const regular = new Set([1, 2, 3, 5, 6, 7]);
    const found = shelfCandidates(apps, regular, OWN, (id) =>
      id === NOTES ? 'Notes' : null,
    );
    assert.deepEqual(found, [
      {
        bundleId: NOTES,
        name: 'Notes',
        path: '/Applications/notes.app',
        pids: [1],
        hidden: false,
        front: true,
      },
      {
        bundleId: EDITOR,
        name: 'editor',
        path: '/Applications/editor.app',
        pids: [7],
        hidden: true,
        front: false,
      },
    ]);
  });

  test('an app with several copies is one, with all of them', () => {
    const found = shelfCandidates(
      [
        running(1, EDITOR, { hidden: true }),
        running(2, EDITOR, { front: true }),
      ],
      new Set([1, 2]),
      OWN,
    );
    assert.equal(found.length, 1);
    assert.deepEqual(found[0].pids, [1, 2]);
    assert.equal(found[0].hidden, false);
    assert.equal(found[0].front, true);
  });
});

// ---- The shelf's format

const sampleShelf = (): Shelf =>
  shelfOf(
    [
      {
        bundleId: SAFARI,
        name: 'Safari',
        path: '/Applications/Safari.app',
        pids: [10],
        hidden: false,
        front: true,
      },
      {
        bundleId: NOTES,
        name: 'Notes',
        path: '/Applications/Notes.app',
        pids: [11],
        hidden: true,
        front: false,
      },
      {
        bundleId: EDITOR,
        name: 'Editor',
        path: '/Applications/Editor.app',
        pids: [12],
        hidden: false,
        front: false,
      },
    ],
    {
      windows: [
        { bundleId: SAFARI, title: 'News', frame: frame(0, 25) },
        {
          bundleId: NOTES,
          title: 'Shopping',
          frame: frame(100, 100, 400, 300),
        },
        { bundleId: NOTES, title: 'Ideas', frame: frame(600, 100, 400, 300) },
        { bundleId: EDITOR, title: 'draft.txt — Edited', frame: frame(50, 50) },
      ],
      tabs: new Map([
        [
          SAFARI,
          [
            {
              tabs: [
                { url: 'https://news.example/', title: 'News' },
                { url: 'https://mail.example/inbox', title: 'Inbox' },
              ],
              shown: 1,
            },
          ],
        ],
      ]),
      open: new Map([[EDITOR, 'edited' as const]]),
      at: 1_700_000_000_000,
    },
  );

describe('the shelf’s format', () => {
  test('kept as versioned JSON, and read back the same', () => {
    const shelf = sampleShelf();
    const kept = writeShelf(shelf);
    const parsed = JSON.parse(kept);
    assert.equal(parsed.v, SHELF_VERSION);
    assert.equal(parsed.front, SAFARI);
    assert.deepEqual(readShelf(parsed), shelf);
    assert.deepEqual(
      shelf.apps.map(({ bundleId, open }) => [bundleId, open]),
      [
        [SAFARI, undefined],
        [NOTES, undefined],
        [EDITOR, 'edited'],
      ],
    );
    assert.deepEqual(
      shelf.apps[1].windows.map(({ title }) => title),
      ['Shopping', 'Ideas'],
    );
  });

  test('one of another version, or with no app, is none', () => {
    const shelf = JSON.parse(writeShelf(sampleShelf()));
    for (const bad of [
      null,
      'shelf',
      [],
      { ...shelf, v: 2 },
      { ...shelf, v: undefined },
      { ...shelf, at: -1 },
      { ...shelf, at: 1.5 },
      { ...shelf, apps: 'all' },
      { ...shelf, apps: [] },
      {
        ...shelf,
        apps: [{ bundleId: 'x y', name: 'X', path: '/A.app', windows: [] }],
      },
    ]) {
      assert.equal(readShelf(bad), null, JSON.stringify(bad));
    }
  });

  test('what is misshapen is left out as it is read', () => {
    const shelf = JSON.parse(writeShelf(sampleShelf()));
    shelf.front = 'com.example.gone';
    shelf.apps.push(
      // The same app again.
      { ...shelf.apps[1], name: 'Notes Again' },
      // Not a bundle to open again.
      { ...shelf.apps[1], bundleId: 'com.example.a', path: 'Notes.app' },
      { ...shelf.apps[1], bundleId: 'com.example.b', path: '/A/../B.app' },
      { ...shelf.apps[1], bundleId: 'com.example.c', name: 'Two\nLines' },
      // Tabs kept only for a browser that can be asked again.
      {
        ...shelf.apps[1],
        bundleId: 'com.example.d',
        tabs: [{ tabs: [{ url: 'https://a.example/', title: 'A' }], shown: 0 }],
      },
    );
    shelf.apps[0].windows.push(
      { title: 'No Frame' },
      { title: 3, frame: frame(0, 0) },
    );
    shelf.apps[0].tabs[0].tabs.push(
      { url: 'javascript:alert(1)', title: 'Script' },
      { url: 'chrome://settings', title: 'Settings' },
      { url: 'https://ok.example/', title: 'Bidi ‮evil title' },
    );
    shelf.apps[0].tabs[0].shown = 99;
    shelf.apps[2].open = 'whatever';
    const read = readShelf(shelf);
    assert.ok(read);
    assert.equal(read.front, '');
    assert.deepEqual(
      read.apps.map(({ bundleId }) => bundleId),
      [SAFARI, NOTES, EDITOR, 'com.example.d'],
    );
    assert.equal(read.apps[3].tabs, undefined);
    assert.equal(read.apps[0].windows.length, 1);
    assert.deepEqual(
      read.apps[0].tabs?.[0].tabs.map(({ url, title }) => [url, title]),
      [
        ['https://news.example/', 'News'],
        ['https://mail.example/inbox', 'Inbox'],
        ['https://ok.example/', 'Bidi evil title'],
      ],
    );
    assert.equal(read.apps[0].tabs?.[0].shown, 0);
    assert.equal(read.apps[2].open, undefined);
  });

  test('no more tabs in all than may be kept', () => {
    const shelf = JSON.parse(writeShelf(sampleShelf()));
    const many = Array.from({ length: 400 }, (_, n) => ({
      url: `https://site.example/${n}`,
      title: `${n}`,
    }));
    shelf.apps[0].tabs = Array.from({ length: 8 }, () => ({
      tabs: many,
      shown: 0,
    }));
    const read = readShelf(shelf);
    const count = read?.apps[0].tabs?.reduce(
      (sum, { tabs }) => sum + tabs.length,
      0,
    );
    assert.equal(count, MAX_SHELF_TABS);
  });

  test('only web pages and files are kept as tabs', () => {
    assert.equal(keepableUrl('https://example.com'), 'https://example.com/');
    assert.equal(
      keepableUrl('http://example.com/a?b=c'),
      'http://example.com/a?b=c',
    );
    assert.equal(
      keepableUrl('file:///Users/me/notes.html'),
      'file:///Users/me/notes.html',
    );
    for (const bad of [
      'javascript:alert(1)',
      'chrome://newtab/',
      'about:blank',
      'favorites://',
      'data:text/html,hi',
      'not a url',
      `https://example.com/${'a'.repeat(5000)}`,
      42,
      null,
    ]) {
      assert.equal(keepableUrl(bad), null, String(bad));
    }
  });
});

// ---- The scripts

describe('the scripts that read and reopen tabs', () => {
  test('only for the browsers that can be asked, made from their table', () => {
    assert.equal(tabScripts(NOTES), null);
    assert.equal(tabScripts('com.apple.Safari" to do shell script "x'), null);
    const safari = tabScripts(SAFARI);
    const chrome = tabScripts(CHROME);
    assert.ok(safari && chrome);
    assert.equal(safari.name, 'Safari');
    assert.match(safari.read, /^tell application id "com\.apple\.Safari"/);
    assert.match(safari.read, /current tab of oneWindow/);
    assert.match(chrome.read, /^tell application id "com\.google\.Chrome"/);
    assert.match(chrome.read, /active tab index of oneWindow/);
    // A private window's tabs are never read.
    assert.match(chrome.read, /if mode of oneWindow is not "incognito" then/);
  });

  test('the addresses to reopen are arguments, never in the script', () => {
    for (const id of [SAFARI, CHROME]) {
      const scripts = tabScripts(id);
      assert.ok(scripts);
      assert.match(scripts.reopen, /^on run args\n/);
      assert.match(scripts.reopen, /if value is "window" then/);
      assert.doesNotMatch(scripts.reopen, /https?:/);
    }
    assert.match(
      tabScripts(SAFARI)?.reopen ?? '',
      /make new document with properties \{URL:value\}/,
    );
    assert.match(tabScripts(CHROME)?.reopen ?? '', /set w to make new window/);
  });

  test('what a browser answered, read as windows of tabs', () => {
    const output = tabsOutput([
      {
        shown: 1,
        urls: ['https://a.example/', 'https://b.example/', 'about:blank'],
      },
      { shown: 0, urls: ['chrome://settings/'] },
      {
        shown: 2,
        urls: ['https://c.example/', 'about:blank', 'https://d.example/'],
      },
    ]);
    assert.deepEqual(readTabs(output), [
      {
        tabs: [
          { url: 'https://a.example/', title: 'Title https://a.example/' },
          { url: 'https://b.example/', title: 'Title https://b.example/' },
        ],
        shown: 1,
      },
      {
        tabs: [
          { url: 'https://c.example/', title: 'Title https://c.example/' },
          { url: 'https://d.example/', title: 'Title https://d.example/' },
        ],
        shown: 1,
      },
    ]);
    // The tab in front was one left out: the first is.
    assert.equal(
      readTabs(
        tabsOutput([{ shown: 0, urls: ['about:blank', 'https://a.example/'] }]),
      )[0].shown,
      0,
    );
    assert.deepEqual(readTabs(''), []);
    assert.deepEqual(readTabs('garbage\0with\0no\0window\0'), []);
    assert.deepEqual(readTabs('1\0' + '1\0'), []);
  });

  test('the arguments: each window, the tab in front from 1, its addresses', () => {
    assert.deepEqual(
      reopenArgs([
        { tabs: [{ url: 'https://a.example/', title: '' }], shown: 0 },
        {
          tabs: [
            { url: 'https://b.example/', title: '' },
            { url: 'https://c.example/', title: '' },
          ],
          shown: 1,
        },
      ]),
      [
        'window',
        '1',
        'https://a.example/',
        'window',
        '2',
        'https://b.example/',
        'https://c.example/',
      ],
    );
    assert.deepEqual(reopenArgs([]), []);
  });

  test('no more is passed than a program may be given', () => {
    const long = (n: number) => ({
      url: `https://x.example/${n}/${'a'.repeat(4000)}`,
      title: '',
    });
    const args = reopenArgs([
      { tabs: Array.from({ length: 200 }, (_, n) => long(n)), shown: 199 },
      { tabs: [long(999)], shown: 0 },
    ]);
    const bytes = args.reduce((sum, arg) => sum + arg.length + 1, 0);
    assert.ok(bytes <= MAX_REOPEN_BYTES, String(bytes));
    assert.ok(args.length > 10);
    // The tab in front was cut off: the first is put in front instead.
    assert.equal(args[1], '1');
    assert.equal(args.filter((arg) => arg === 'window').length, 1);
  });
});

// ---- Restoring

describe('which tabs and windows go where on restoring', () => {
  const tab = (url: string) => ({ url, title: url });

  test('tabs a browser put back itself are not opened twice', () => {
    const shelved = [
      {
        tabs: [tab('https://a/'), tab('https://b/'), tab('https://a/')],
        shown: 2,
      },
      { tabs: [tab('https://c/')], shown: 0 },
      { tabs: [tab('https://d/'), tab('https://e/')], shown: 1 },
    ];
    const open = [
      {
        tabs: [tab('https://a/'), tab('https://c/'), tab('https://e/')],
        shown: 0,
      },
    ];
    assert.deepEqual(tabsToOpen(shelved, open), [
      // One "a" was open, so one is opened, and it was the one in front.
      { tabs: [tab('https://b/'), tab('https://a/')], shown: 1 },
      // The tab in front was open already: the first is in front.
      { tabs: [tab('https://d/')], shown: 0 },
    ]);
    assert.deepEqual(tabsToOpen(shelved, shelved), []);
    assert.deepEqual(tabsToOpen(shelved, []), shelved);
  });

  test('an app is ready once it has its windows, or they stop coming', () => {
    assert.equal(windowsSettled(3, 3, 0), true);
    assert.equal(windowsSettled(4, 3, 0), true);
    assert.equal(windowsSettled(2, 3, 0), false);
    assert.equal(windowsSettled(2, 3, STEADY_LOOKS - 1), false);
    assert.equal(windowsSettled(2, 3, STEADY_LOOKS), true);
    // None yet: it is still opening.
    assert.equal(windowsSettled(0, 3, STEADY_LOOKS * 10), false);
    assert.equal(windowsSettled(0, 0, 0), true);
    assert.equal(browserSettled(STEADY_LOOKS - 1), false);
    assert.equal(browserSettled(STEADY_LOOKS), true);
  });

  test('apps asked to quit that still run stay listed, as ones that didn’t', () => {
    const shelf = sampleShelf();
    const settled = afterQuit(shelf, new Set([NOTES, EDITOR]));
    assert.deepEqual(
      settled.apps.map(({ bundleId, open }) => [bundleId, open]),
      [
        [SAFARI, undefined],
        [NOTES, 'refused'],
        // Left open on purpose: it keeps its reason.
        [EDITOR, 'edited'],
      ],
    );
    assert.equal(afterQuit(shelf, new Set()).apps[1], shelf.apps[1]);
  });

  test('what is said', () => {
    assert.equal(namesLine(['A']), 'A');
    assert.equal(namesLine(['A', 'B']), 'A and B');
    assert.equal(namesLine(['A', 'B', 'C']), 'A, B and C');
    assert.equal(namesLine(['A', 'B', 'C', 'D', 'E']), 'A, B and 3 more');
    const shelf = sampleShelf();
    assert.equal(appLine(shelf.apps[0]), '1 window, 2 tabs');
    assert.equal(appLine(shelf.apps[1]), '2 windows');
    assert.equal(
      appLine(shelf.apps[2]),
      '1 window. Left open: it has unsaved changes',
    );
    assert.equal(shelvedLine(shelf), 'Shelved 3 apps. Still open: Editor');
    assert.equal(
      shelvedLine({ ...shelf, apps: [shelf.apps[0]] }),
      'Shelved 1 app',
    );
  });

  test('its commands are listed; those that lose something have no hotkey', () => {
    for (const command of SHELF_COMMANDS) {
      assert.ok(
        APP_COMMANDS.some(({ id }) => id === command.id),
        command.id,
      );
      assert.equal(
        checkItemId(command.id, new Set(), { has: () => false })?.kind,
        'command',
      );
    }
    assert.equal(mayHaveHotkey(SHELVE_COMMAND.id), false);
    assert.equal(mayHaveHotkey(FORGET_SHELF_COMMAND.id), false);
    assert.equal(mayHaveHotkey('command:restore-shelf'), true);
  });
});

// ---- The feature, on a fake Mac

interface FakeWindow {
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Installed {
  bundleId: string;
  name: string;
  /** The windows it opens as it starts. */
  windows: FakeWindow[];
  /** A browser's tabs as it starts, putting its own back. */
  tabs?: { shown: number; urls: string[] }[];
}

function setUp({
  trusted = true,
  hidden = false,
}: { trusted?: boolean; hidden?: boolean } = {}) {
  const dir = newDir();
  const database = new LauncherDatabase({ dir, sealer });
  const file = new ShelfFile({ dir, database });
  const clock = { now: 1_700_000_000_000 };
  const mac = {
    apps: [] as RunningApp[],
    windows: new Map<number, FakeWindow[]>(),
    tabs: new Map<string, { shown: number; urls: string[] }[]>(),
    edited: new Set<number>(),
    /** Apps that won't quit when asked. */
    stubborn: new Set<string>(),
    /** Browsers macOS won't let Offlane ask. */
    refusing: new Set<string>(),
    /** Apps that can't be opened. */
    unopenable: new Set<string>(),
    installed: new Map<string, Installed>(),
    quit: [] as number[],
    opened: [] as string[],
    moved: [] as { pid: number; title: string; frame: FakeWindow }[],
    hidden: [] as number[],
    activated: [] as number[],
    scripts: [] as { script: string; args: readonly string[] }[],
    told: [] as { title: string; body: string }[],
    asked: 0,
    nextPid: 100,
  };
  const launch = (bundleId: string, more: Partial<RunningApp> = {}) => {
    const info = mac.installed.get(bundleId);
    const pid = (mac.nextPid += 1);
    mac.apps.push(running(pid, bundleId, more));
    mac.windows.set(
      pid,
      (info?.windows ?? []).map((one) => ({ ...one })),
    );
    if (info?.tabs) mac.tabs.set(bundleId, structuredClone(info.tabs));
    return pid;
  };
  const run: RunScript = async (script, _timeout, args = []) => {
    mac.scripts.push({ script, args });
    const id = /application id "([^"]+)"/.exec(script)?.[1] ?? '';
    if (mac.refusing.has(id)) {
      return {
        stdout: '',
        failure:
          'execution error: Not authorised to send Apple events. (-1743)',
      };
    }
    if (script.startsWith('on run args')) {
      const windows = mac.tabs.get(id) ?? [];
      for (let at = 0; at < args.length;) {
        const urls: string[] = [];
        const shown = Number(args[at + 1]) - 1;
        at += 2;
        while (at < args.length && args[at] !== 'window')
          urls.push(args[(at += 1) - 1]);
        windows.push({ shown, urls });
      }
      mac.tabs.set(id, windows);
      return { stdout: '', failure: null };
    }
    return { stdout: tabsOutput(mac.tabs.get(id) ?? []), failure: null };
  };
  const native = {
    runningApps: () => mac.apps.map((one) => ({ ...one })),
    regularApps: () => mac.apps.map(({ pid, bundleId }) => ({ pid, bundleId })),
    appWindows: () =>
      mac.apps.map(({ pid, bundleId }) => ({
        pid,
        bundleId,
        name: bundleId,
        windows: (mac.windows.get(pid) ?? []).map((one) => ({
          ...one,
          minimised: false,
          fullScreen: false,
        })),
      })),
    setAppWindowFrame: (
      pid: number,
      index: number,
      title: string,
      to: { x: number; y: number; width: number; height: number },
    ) => {
      const window = mac.windows.get(pid)?.[index];
      if (!window || window.title !== title) return null;
      Object.assign(window, to);
      mac.moved.push({ pid, title, frame: { ...window } });
      return to;
    },
    screens: () => [
      {
        id: 1,
        frame: { x: 0, y: 0, width: 1440, height: 900 },
        visible: { x: 0, y: 25, width: 1440, height: 875 },
      },
    ],
    quitApp: (pid: number) => {
      mac.quit.push(pid);
      const app = mac.apps.find((one) => one.pid === pid);
      if (app && !mac.stubborn.has(app.bundleId)) {
        mac.apps = mac.apps.filter((one) => one.pid !== pid);
        mac.windows.delete(pid);
        mac.tabs.delete(app.bundleId);
      }
      return true;
    },
    editedDocument: (pid: number) => mac.edited.has(pid),
    hideApp: (pid: number) => (mac.hidden.push(pid), true),
    activate: (pid: number) => (mac.activated.push(pid), true),
  };
  const state: { form: { view: FormView; submit: SubmitForm } | null } = {
    form: null,
  };
  const pushed: DetailView[] = [];
  // Everything else here answers at once, but the shelf's file is on a real
  // disk, which a busy machine can keep waiting for any number of turns.
  // What the feature asks of it is remembered until it ends, so the tests
  // wait for that and not for a count of turns.
  const onDisk = new Set<Promise<unknown>>();
  const track = <T>(work: Promise<T>): Promise<T> => {
    onDisk.add(work);
    const done = () => onDisk.delete(work);
    work.then(done, done);
    return work;
  };
  const shelf = new ShelfFeature({
    native: () => native,
    trusted: (ask) => {
      if (ask) mac.asked += 1;
      return trusted;
    },
    views: {
      push: (view) => {
        pushed.push(view as DetailView);
        return { kind: 'push', viewId: 'v', view };
      },
      pushForm: (view, submit) => {
        state.form = { view, submit };
        return { kind: 'push', viewId: 'f', view };
      },
    },
    file: {
      read: () => track(file.read()),
      write: (kept) => track(file.write(kept)),
      remove: () => track(file.remove()),
    },
    openApp: async (where) => {
      mac.opened.push(where);
      const bundleId = [...mac.installed.keys()].find((id) =>
        where.endsWith(`/${id.split('.').pop()}.app`),
      );
      if (!bundleId || mac.unopenable.has(bundleId)) {
        throw new Error('It couldn’t be opened');
      }
      launch(bundleId);
    },
    hidePanel: async () => {},
    tell: (title, body) => mac.told.push({ title, body }),
    ownBundleId: OWN,
    hidden,
    run,
    locale: () => 'en-GB',
    timeZone: () => 'UTC',
    now: () => clock.now,
    wait: async (ms) => {
      clock.now += ms;
    },
  });
  /** Lets what goes on after an answer finish: each turn lets the fakes
   *  answer, and while work is still under way it can only be waiting on
   *  the disk, so that is waited for, however long it takes. */
  const settled = async () => {
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));
      if (!shelf.underWay()) return;
      assert.ok(onDisk.size > 0, 'under way, but waiting on nothing');
      await Promise.allSettled(onDisk);
    }
  };
  /** Shelves, asked for twice. */
  const shelveTwice = async (): Promise<RunResult> => {
    const first = (await shelf.shelve()) as RunDone;
    assert.equal(first.confirm, true);
    return shelf.shelve();
  };
  const install = (info: Installed) => mac.installed.set(info.bundleId, info);
  return {
    dir,
    database,
    file,
    clock,
    mac,
    launch,
    shelf,
    state,
    pushed,
    settled,
    shelveTwice,
    install,
  };
}

/** A Mac with a browser, a notes app with two windows and an editor. */
function desk() {
  const set = setUp();
  const { install, launch, mac } = set;
  install({
    bundleId: SAFARI,
    name: 'Safari',
    windows: [{ title: 'News', ...frame(0, 25) }],
    tabs: [
      {
        shown: 1,
        urls: ['https://news.example/', 'https://mail.example/inbox'],
      },
    ],
  });
  install({
    bundleId: NOTES,
    name: 'Notes',
    windows: [
      { title: 'Shopping', ...frame(100, 100, 400, 300) },
      { title: 'Ideas', ...frame(600, 100, 400, 300) },
    ],
  });
  install({
    bundleId: EDITOR,
    name: 'Editor',
    windows: [{ title: 'draft.txt', ...frame(50, 50) }],
  });
  const safari = launch(SAFARI, { front: true });
  const notes = launch(NOTES, { hidden: true });
  const editor = launch(EDITOR);
  // Finder and Offlane run too, and are never shelved.
  launch('com.apple.finder');
  launch(OWN);
  // The browser has more tabs open than it starts with.
  mac.tabs
    .get(SAFARI)
    ?.push({ shown: 0, urls: ['https://docs.example/a', 'about:blank'] });
  return { ...set, safari, notes, editor };
}

describe('Shelve Everything', () => {
  test('is asked for twice, and the first time nothing is done', async () => {
    const { shelf, mac, file } = desk();
    const first = (await shelf.shelve()) as RunDone;
    assert.equal(first.confirm, true);
    assert.equal(first.toast, 'Press ↵ again to quit 3 apps and shelve them');
    assert.equal(mac.quit.length, 0);
    assert.equal(await file.read(), null);
  });

  test('keeps every app, its windows and its tabs, then asks each to quit', async () => {
    const { mac, file, settled, shelveTwice, safari, notes, editor, dir } =
      desk();
    const done = (await shelveTwice()) as RunDone;
    assert.deepEqual(done, { kind: 'done', hide: true });
    await settled();
    assert.deepEqual(mac.quit.sort(), [safari, notes, editor].sort());
    assert.deepEqual(
      mac.apps.map(({ bundleId }) => bundleId),
      ['com.apple.finder', OWN],
    );
    const kept = await file.read();
    assert.ok(kept);
    assert.equal(kept.front, SAFARI);
    assert.deepEqual(
      kept.apps.map(({ bundleId, hidden, open }) => [bundleId, hidden, open]),
      [
        [SAFARI, false, undefined],
        [NOTES, true, undefined],
        [EDITOR, false, undefined],
      ],
    );
    assert.deepEqual(kept.apps[1].windows, [
      { title: 'Shopping', frame: frame(100, 100, 400, 300) },
      { title: 'Ideas', frame: frame(600, 100, 400, 300) },
    ]);
    assert.deepEqual(
      kept.apps[0].tabs?.map(({ tabs, shown }) => [
        tabs.map(({ url }) => url),
        shown,
      ]),
      [
        [['https://news.example/', 'https://mail.example/inbox'], 1],
        [['https://docs.example/a'], 0],
      ],
    );
    assert.deepEqual(mac.told, [
      { title: 'Shelve Everything', body: 'Shelved 3 apps' },
    ]);
    // Sealed: nothing of it can be read on disk.
    const sealed = readFileSync(path.join(dir, SHELF_FILE));
    for (const secret of ['news.example', 'Shopping', 'Safari']) {
      assert.equal(sealed.includes(secret), false, secret);
    }
  });

  test('apps that refuse to quit stay listed, as ones that didn’t', async () => {
    const { shelf, mac, file, settled, shelveTwice, clock } = desk();
    mac.stubborn.add(NOTES);
    const started = clock.now;
    await shelveTwice();
    await settled();
    // Given their time, and no more.
    assert.ok(clock.now - started >= QUIT_WAIT_MS);
    assert.ok(clock.now - started <= QUIT_WAIT_MS + LOOK_MS);
    const kept = await file.read();
    assert.deepEqual(
      kept?.apps.map(({ bundleId, open }) => [bundleId, open]),
      [
        [SAFARI, undefined],
        [NOTES, 'refused'],
        [EDITOR, undefined],
      ],
    );
    assert.deepEqual(mac.told.at(-1), {
      title: 'Shelve Everything',
      body: 'Shelved 3 apps. Still open: notes',
    });
    // The view lists it too.
    await shelf.view();
  });

  test('apps with unsaved changes are asked about first', async () => {
    const { mac, file, state, settled, shelveTwice, editor, notes } = desk();
    mac.edited.add(editor);
    mac.edited.add(notes);
    const asked = await shelveTwice();
    assert.equal(asked.kind, 'push');
    assert.equal(mac.quit.length, 0);
    assert.equal(await file.read(), null);
    const form = state.form;
    assert.ok(form);
    assert.deepEqual(
      form.view.fields.map(({ id, label, kind }) => [id, label, kind]),
      [
        [`app:${NOTES}`, 'notes', 'checkbox'],
        [`app:${EDITOR}`, 'editor', 'checkbox'],
      ],
    );
    // Notes is ticked, so asked to quit too; Editor stays open.
    const values: FormValues = {
      [`app:${NOTES}`]: true,
      [`app:${EDITOR}`]: false,
    };
    const result = (await form.submit(values)) as RunDone;
    assert.equal(result.pop, true);
    await settled();
    assert.equal(mac.quit.includes(editor), false);
    assert.equal(mac.quit.includes(notes), true);
    const kept = await file.read();
    assert.deepEqual(
      kept?.apps.map(({ bundleId, open }) => [bundleId, open]),
      [
        [SAFARI, undefined],
        [NOTES, undefined],
        [EDITOR, 'edited'],
      ],
    );
  });

  test('a browser whose tabs can’t be read is left open rather than lose them', async () => {
    const { mac, file, settled, shelveTwice, safari } = desk();
    mac.refusing.add(SAFARI);
    await shelveTwice();
    await settled();
    assert.equal(mac.quit.includes(safari), false);
    const kept = await file.read();
    assert.equal(kept?.apps[0].open, 'tabs');
    assert.equal(kept?.apps[0].tabs, undefined);
  });

  test('without Accessibility nothing is read or quit, and macOS is asked', async () => {
    const { shelf, mac, file } = setUp({ trusted: false });
    mac.apps.push(running(1, NOTES));
    await assert.rejects(() => shelf.shelve(), /needs Accessibility/);
    assert.equal(mac.asked, 1);
    assert.equal(mac.quit.length, 0);
    assert.equal(await file.read(), null);
    await assert.rejects(() => shelf.restore(), /needs Accessibility/);
  });

  test('never in the tests’ hidden mode', async () => {
    const { shelf, mac } = setUp({ hidden: true });
    mac.apps.push(running(1, NOTES));
    await assert.rejects(() => shelf.shelve(), /can’t be shelved on this Mac/);
    assert.equal(mac.quit.length, 0);
  });

  test('with nothing to shelve, nothing is asked', async () => {
    const { shelf, launch } = setUp();
    launch('com.apple.finder');
    launch(OWN);
    assert.deepEqual(await shelf.shelve(), {
      kind: 'done',
      hide: false,
      toast: 'There are no apps to shelve',
    });
  });

  test('a second time asks to replace what was shelved before', async () => {
    const { shelf, settled, shelveTwice, launch, clock } = desk();
    await shelveTwice();
    await settled();
    launch(NOTES);
    clock.now += 60_000;
    const first = (await shelf.shelve()) as RunDone;
    assert.match(first.toast ?? '', /in place of the session shelved before/);
  });
});

describe('Restore Shelved Session', () => {
  test('with nothing shelved, says so', async () => {
    const { shelf, mac } = setUp();
    assert.deepEqual(await shelf.restore(), {
      kind: 'done',
      hide: false,
      toast: 'Nothing is shelved',
    });
    assert.deepEqual(mac.opened, []);
  });

  test('opens every app again, reopens only the missing tabs, and puts windows back', async () => {
    const { shelf, mac, file, settled, shelveTwice } = desk();
    await shelveTwice();
    await settled();
    mac.told.length = 0;
    mac.scripts.length = 0;
    // The notes app comes back with its windows elsewhere, in another order.
    mac.installed.get(NOTES)!.windows = [
      { title: 'Ideas', ...frame(0, 25, 300, 200) },
      { title: 'Shopping', ...frame(0, 25, 300, 200) },
    ];
    // Safari puts its first window back itself.
    const done = await shelf.restore();
    assert.deepEqual(done, { kind: 'done', hide: true });
    await settled();
    assert.deepEqual(mac.opened, [
      '/Applications/Safari.app',
      '/Applications/notes.app',
      '/Applications/editor.app',
    ]);
    // Only the window Safari didn't put back is opened, as arguments.
    const reopened = mac.scripts.filter(({ script }) =>
      script.startsWith('on run args'),
    );
    assert.equal(reopened.length, 1);
    assert.deepEqual(reopened[0].args, [
      'window',
      '1',
      'https://docs.example/a',
    ]);
    // Each window of the notes app is put back by its title.
    const notesPid = mac.apps.find(({ bundleId }) => bundleId === NOTES)?.pid;
    const placed = mac.windows.get(notesPid ?? -1);
    assert.deepEqual(
      placed?.map(({ title, x, y, width, height }) => [
        title,
        x,
        y,
        width,
        height,
      ]),
      [
        ['Ideas', 600, 100, 400, 300],
        ['Shopping', 100, 100, 400, 300],
      ],
    );
    // Hidden again, and the app in front is in front again.
    assert.deepEqual(mac.hidden, [notesPid]);
    assert.deepEqual(mac.activated, [
      mac.apps.find(({ bundleId }) => bundleId === SAFARI)?.pid,
    ]);
    assert.deepEqual(mac.told, [
      { title: 'Restore Shelved Session', body: 'Restored 3 apps' },
    ]);
    // Used up: nothing is left of it.
    assert.equal(await file.read(), null);
  });

  test('an app that still runs is not opened twice', async () => {
    const { shelf, mac, settled, shelveTwice } = desk();
    mac.stubborn.add(NOTES);
    await shelveTwice();
    await settled();
    await shelf.restore();
    await settled();
    assert.equal(mac.opened.includes('/Applications/notes.app'), false);
    assert.equal(
      mac.apps.filter(({ bundleId }) => bundleId === NOTES).length,
      1,
    );
  });

  test('an app that can’t be opened is said, and the shelf is kept', async () => {
    const { shelf, mac, file, settled, shelveTwice } = desk();
    await shelveTwice();
    await settled();
    mac.unopenable.add(EDITOR);
    await shelf.restore();
    await settled();
    assert.deepEqual(mac.told.at(-1), {
      title: 'Restore Shelved Session',
      body: 'Restored 2 of 3 apps. editor couldn’t be opened, so the shelf is kept',
    });
    assert.ok(await file.read());
  });

  test('stopped part way, it says nothing and keeps the shelf', async () => {
    const { shelf, mac, file, settled, shelveTwice } = desk();
    await shelveTwice();
    await settled();
    mac.told.length = 0;
    await shelf.restore();
    shelf.stop();
    await settled();
    assert.deepEqual(mac.told, []);
    assert.ok(await file.read());
  });
});

describe('Shelved Session and Forget Shelved Session', () => {
  test('the view lists each app, and says so when nothing is shelved', async () => {
    const { shelf, pushed, settled, shelveTwice } = desk();
    await shelf.view();
    assert.match(pushed[0].markdown, /^Nothing is shelved/);
    await shelveTwice();
    await settled();
    await shelf.view();
    const view = pushed[1];
    assert.equal(view.title, 'Shelved Session');
    assert.deepEqual(view.metadata, [
      { label: 'Shelved', value: '14 Nov, 22:13' },
      { label: 'In All', value: '3 apps, 4 windows, 3 tabs' },
      { label: 'Safari', value: '1 window, 3 tabs' },
      { label: 'notes', value: '2 windows' },
      { label: 'editor', value: '1 window' },
    ]);
  });

  test('forgetting is asked for twice, and leaves no file behind', async () => {
    const { shelf, dir, settled, shelveTwice } = desk();
    await shelveTwice();
    await settled();
    const first = await shelf.forget();
    assert.equal(first.confirm, true);
    assert.ok(existsSync(path.join(dir, SHELF_FILE)));
    assert.deepEqual(await shelf.forget(), {
      kind: 'done',
      hide: false,
      toast: 'Shelved session forgotten',
    });
    assert.equal(existsSync(path.join(dir, SHELF_FILE)), false);
    assert.deepEqual(await shelf.forget(), {
      kind: 'done',
      hide: false,
      toast: 'Nothing is shelved',
    });
  });
});

describe('where the shelf is kept', () => {
  test('erasing the launcher’s database takes the shelf with it', async () => {
    const { database, file, dir } = setUp();
    await file.write(sampleShelf());
    assert.ok(existsSync(path.join(dir, SHELF_FILE)));
    await database.erase();
    assert.equal(existsSync(path.join(dir, SHELF_FILE)), false);
    assert.equal(await file.read(), null);
  });

  test('one still being kept as it is erased doesn’t come back', async () => {
    const { database, file, dir } = setUp();
    await file.write(sampleShelf());
    const writes = [file.write(sampleShelf()), file.write(sampleShelf())];
    const over = Promise.allSettled(writes);
    await database.erase();
    // Neither is said to be kept: the apps in it would be closed for it.
    assert.deepEqual(
      (await over).map(({ status }) => status),
      ['rejected', 'rejected'],
    );
    assert.equal(existsSync(path.join(dir, SHELF_FILE)), false);
    assert.equal(await file.read(), null);
  });

  test('one that can’t be read with the key there is now is deleted', async () => {
    const { file, dir } = setUp();
    await file.write(sampleShelf());
    writeFileSync(path.join(dir, SHELF_FILE), Buffer.from('not sealed'));
    assert.equal(await file.read(), null);
    assert.equal(existsSync(path.join(dir, SHELF_FILE)), false);
  });

  test('one left with no database beside it is deleted', async () => {
    const { file, dir } = setUp();
    const other = setUp();
    await other.file.write(sampleShelf());
    // Copied where there is no database: no key could read it.
    mkdirSync(dir, { recursive: true });
    copyFileSync(path.join(other.dir, SHELF_FILE), path.join(dir, SHELF_FILE));
    assert.equal(await file.read(), null);
    assert.equal(existsSync(path.join(dir, SHELF_FILE)), false);
  });

  test('a key that can’t be read now keeps the shelf for when it can', async () => {
    const dir = newDir();
    const good = new ShelfFile({
      dir,
      database: new LauncherDatabase({ dir, sealer }),
    });
    await good.write(sampleShelf());
    const broken = new ShelfFile({
      dir,
      database: new LauncherDatabase({
        dir,
        sealer: {
          encrypt: sealer.encrypt,
          decrypt: async () => {
            throw new Error('Keychain says no');
          },
        },
      }),
    });
    await assert.rejects(() => broken.read(), /couldn’t be decrypted/);
    assert.ok(existsSync(path.join(dir, SHELF_FILE)));
    assert.ok(await good.read());
  });
});
