// SPDX-License-Identifier: GPL-3.0-or-later
// A file the core keeps is never read as empty and written over. One in a
// newer form is left byte for byte as it was, through a start, a change and
// a quit, and the person is told once; one cut short or empty is set aside
// as it was before anything takes its place. Each store is run as the core
// runs it, on a temporary folder.

import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

import sharp from 'sharp';

import { createAccountService } from '../../src/account';
import { CLOUD_PROJECTS } from '../../src/account/cloud';
import type { RestFetch } from '../../src/account/firebaseRest';
import {
  SESSION_FILE,
  type SessionSealer,
  STATE_FILE,
} from '../../src/account/session';
import { SYNC_FILE } from '../../src/account/sync';
import { AgendaStore } from '../../src/agenda/store';
import { EventAlerts } from '../../src/agenda/alerts';
import { BreakNudges } from '../../src/breaks/nudges';
import { CaptureStore } from '../../src/capture/store';
import { DownloadManager } from '../../src/downloads/manager';
import { ExternalTools } from '../../src/engine/external';
import { GrantStore } from '../../src/grants/store';
import { LauncherDatabase } from '../../src/launcher/database';
import {
  EDGE_TRAY_FILE,
  type KeySealer,
  RECORDING_WORDS_DIR,
  SHELF_FILE,
} from '../../src/launcher/db';
import { Backups } from '../../src/launcher/features/backup';
import type { NoteWindow } from '../../src/launcher/notify';
import { AppIndex } from '../../src/launcher/providers/apps';
import { LauncherStore } from '../../src/launcher/store';
import { Views } from '../../src/launcher/views';
import { MeetingNotesMaker } from '../../src/meetings/notes';
import { NotesFolder } from '../../src/notes/folder';
import { ProjectStore } from '../../src/projects/store';
import { EdgeTrayFile } from '../../src/launcher/edgeTrayFile';
import { ShelfFile } from '../../src/launcher/shelfFile';
import { reencodePng, SignatureStore } from '../../src/pdf/signatures';
import { RecordingsLibrary } from '../../src/recordings/library';
import { SaidIndex } from '../../src/recordings/saidIndex';
import { emptyState, RulesFile } from '../../src/rules/file';
import { Tweaks } from '../../src/tweaks';
import type { TweakModule } from '../../src/tweaks';
import { JsonFile } from '../../src/storage/json-file';
import {
  HELD_CHANGE,
  isAsideOf,
  judgeSealed,
  judgeText,
  judgeValue,
  newerFiles,
  openKeptSync,
  sealedNewer,
  setAside,
  setAsideSync,
} from '../../src/storage/kept';
import { SettingsStore } from '../../src/storage/settings';
import { ToolSettings } from '../../src/storage/tool-settings';
import { ToolQueue } from '../../src/tools/queue';
import { markUsageAsked, readConsent } from '../../src/usage/consent';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'offlane-kept-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => {
  const dir = path.join(root, String((dirs += 1)));
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** Each test starts with nobody told of anything, and notes who is. */
let told = 0;
beforeEach(() => {
  newerFiles.reset();
  told = 0;
  newerFiles.listen(() => {
    told += 1;
  });
});

describe('telling a kept file’s form', () => {
  test('a form it knows is read, a newer one is told apart', () => {
    assert.deepEqual(judgeValue({ v: 1, a: 2 }, { marker: 'v' }), {
      state: 'read',
      value: { v: 1, a: 2 },
    });
    assert.equal(judgeValue({ v: 2 }, { marker: 'v' }).state, 'newer');
    assert.equal(
      judgeValue({ version: 3 }, { marker: 'version' }).state,
      'newer',
    );
    assert.equal(judgeValue({ v: 2 }, { marker: 'v', known: 2 }).state, 'read');
    // Every file can say what a reader must know, numbered or not.
    assert.equal(judgeValue({ needs: 2 }).state, 'newer');
    assert.equal(
      judgeValue({ v: 1, needs: 2 }, { marker: 'v' }).state,
      'newer',
    );
    assert.equal(judgeValue({ needs: 1, a: 1 }).state, 'read');
  });

  test('what isn’t one of its forms can’t be read', () => {
    for (const value of [null, 3, 'text', [], { v: 0 }, { v: '2' }, {}]) {
      assert.equal(
        judgeValue(value, { marker: 'v' }).state,
        'unreadable',
        JSON.stringify(value),
      );
    }
    // Numbers that aren't whole counts say nothing of a form.
    assert.equal(judgeValue({ needs: 2.5 }).state, 'read');
    assert.equal(judgeValue({ needs: -1 }).state, 'read');
    for (const text of ['', ' ', '{"v":1', 'not json', '{"v":1}x']) {
      assert.equal(judgeText(text, { marker: 'v' }).state, 'unreadable', text);
    }
  });

  test('a list is a list, or an object that says it is newer', () => {
    assert.equal(judgeValue([1], { shape: 'list' }).state, 'read');
    assert.equal(judgeValue({ needs: 2 }, { shape: 'list' }).state, 'newer');
    assert.equal(judgeValue({ a: 1 }, { shape: 'list' }).state, 'unreadable');
  });

  test('a sealed file says its sealing in its first byte', () => {
    const unseal = (data: Uint8Array) => Buffer.from(data.subarray(1));
    const sealed = (first: number, text: string) =>
      Buffer.concat([Buffer.of(first), Buffer.from(text)]);
    assert.equal(sealedNewer(sealed(2, '')), true);
    assert.equal(sealedNewer(sealed(1, '')), false);
    // A byte no sealing of ours would start with is damage.
    assert.equal(sealedNewer(Buffer.from('not sealed')), false);
    assert.equal(sealedNewer(Buffer.alloc(0)), false);
    assert.equal(judgeSealed(sealed(2, 'x'), unseal).state, 'newer');
    assert.equal(
      judgeSealed(sealed(1, '{"v":2}'), unseal, { marker: 'v' }).state,
      'newer',
    );
    assert.equal(
      judgeSealed(sealed(1, '{"v":1}'), unseal, { marker: 'v' }).state,
      'read',
    );
    const refused = () => {
      throw new Error('Not sealed content');
    };
    assert.equal(judgeSealed(sealed(1, '{}'), refused).state, 'unreadable');
  });
});

describe('reading a kept file', () => {
  test('a newer one is left as it is, and told of once', () => {
    const dir = newDir();
    const a = path.join(dir, 'a.json');
    const b = path.join(dir, 'b.json');
    writeFileSync(a, '{"v":2}');
    writeFileSync(b, '{"needs":5}');
    assert.equal(openKeptSync(a, { marker: 'v' }).state, 'held');
    assert.equal(openKeptSync(b).state, 'held');
    assert.equal(openKeptSync(a, { marker: 'v' }).state, 'held');
    assert.equal(told, 1);
    assert.equal(newerFiles.list().length, 2);
    assert.deepEqual(readdirSync(dir).sort(), ['a.json', 'b.json']);
  });

  test('those found before anyone listens are told when someone does', () => {
    newerFiles.reset();
    const dir = newDir();
    writeFileSync(path.join(dir, 'a.json'), '{"needs":2}');
    openKeptSync(path.join(dir, 'a.json'));
    let later = 0;
    newerFiles.listen(() => {
      later += 1;
    });
    assert.equal(later, 1);
  });

  test('one that can’t be read is set aside as it was', () => {
    const dir = newDir();
    const file = path.join(dir, 'a.json');
    writeFileSync(file, '{"v":1,"cut');
    assert.equal(
      openKeptSync(file, { marker: 'v' }, () => 42).state,
      'setAside',
    );
    assert.deepEqual(readdirSync(dir), ['a.json.unreadable-42']);
    assert.equal(
      readFileSync(path.join(dir, 'a.json.unreadable-42'), 'utf8'),
      '{"v":1,"cut',
    );
    assert.equal(told, 0);
  });

  test('two set aside in one millisecond are both kept, and no copy is replaced', async () => {
    const dir = newDir();
    const file = path.join(dir, 'a.json');
    const now = () => 42;
    // A copy from before, with the name the first would have.
    writeFileSync(path.join(dir, 'a.json.unreadable-42'), 'from before');
    writeFileSync(file, 'first');
    assert.equal(setAsideSync(file, now).state, 'setAside');
    writeFileSync(file, 'second');
    assert.equal((await setAside(file, now)).state, 'setAside');
    writeFileSync(file, '{"v":1');
    assert.equal(openKeptSync(file, { marker: 'v' }, now).state, 'setAside');
    const copies = Object.fromEntries(
      readdirSync(dir)
        .sort()
        .map((name) => [name, readFileSync(path.join(dir, name), 'utf8')]),
    );
    assert.deepEqual(copies, {
      'a.json.unreadable-42': 'from before',
      'a.json.unreadable-42-2': 'first',
      'a.json.unreadable-42-3': 'second',
      'a.json.unreadable-42-4': '{"v":1',
    });
    for (const name of Object.keys(copies)) {
      assert.equal(isAsideOf(name, 'a.json'), true);
    }
  });

  test('one that isn’t there is missing, and one in a file’s place too', () => {
    const dir = newDir();
    assert.equal(openKeptSync(path.join(dir, 'none.json')).state, 'missing');
    writeFileSync(path.join(dir, 'blocker'), 'x');
    assert.equal(
      openKeptSync(path.join(dir, 'blocker', 'a.json')).state,
      'missing',
    );
  });

  test('one the disk refuses is held, never written over', () => {
    const dir = newDir();
    // A folder where the file should be can't be read as one.
    mkdirSync(path.join(dir, 'a.json'));
    const file = new JsonFile<{ a: number }>(path.join(dir, 'a.json'), 0);
    assert.deepEqual(file.read({ a: 0 }), { a: 0 });
    assert.equal(file.held, true);
    file.write({ a: 1 });
    file.flush();
    assert.deepEqual(readdirSync(path.join(dir, 'a.json')), []);
  });
});

/** A sealer whose sealing is plain to see: tests need no Keychain. */
const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

const noteWindow = (): NoteWindow =>
  ({
    on: () => {},
    show: () => {},
    close: () => {},
  }) as unknown as NoteWindow;

const never = () => ({ stop: () => {} });

/** A picture of a signature: a dark stroke on a clear sheet. */
const signaturePng = () =>
  sharp({
    create: {
      width: 300,
      height: 100,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([
      {
        input: {
          create: {
            width: 150,
            height: 10,
            channels: 4,
            background: { r: 10, g: 20, b: 120, alpha: 1 },
          },
        },
        top: 50,
        left: 75,
      },
    ])
    .png()
    .toBuffer();

/** The account service, signed in through a made-up sign-in service whose
 *  documents are all missing; tests need no network. */
const ACCOUNT_SEALER: SessionSealer = {
  available: async () => true,
  encrypt: async (text) => Buffer.from(Buffer.from(text).toString('hex')),
  decrypt: async (data) => Buffer.from(data.toString(), 'hex').toString(),
};

const accountFetch: RestFetch = async (url) => {
  const answer = (body: unknown, status = 200) => ({
    ok: status < 300,
    status,
    text: async () => JSON.stringify(body),
  });
  const { hostingBase } = CLOUD_PROJECTS.staging;
  if (url === `${hostingBase}/api/exchangeDesktopCode`)
    return answer({ customToken: 'custom-token-Zr8.made-up' });
  if (url.includes('accounts:signInWithCustomToken'))
    return answer({
      idToken: 'id-token-Kp3.made-up',
      refreshToken: 'refresh-Vw5',
      expiresIn: '3600',
    });
  if (url.includes('accounts:lookup'))
    return answer({ users: [{ localId: 'uidOne', emailVerified: true }] });
  if (url.includes('/token'))
    return answer({
      id_token: 'id-token-Kp3.made-up',
      refresh_token: 'refresh-Vw5',
      expires_in: '3600',
      user_id: 'uidOne',
    });
  if (url.endsWith(':commit')) return answer({ writeResults: [{}] });
  if (url.includes('/documents/'))
    return answer({ error: { status: 'NOT_FOUND' } }, 404);
  throw new Error('Not part of this test.');
};

/** A start, a sign-in (or a look, if someone is signed in) and a quit. */
async function accountCycle(dir: string) {
  const service = createAccountService({
    config: { ...CLOUD_PROJECTS.staging, accounts: 'on' },
    dir: path.join(dir, 'account'),
    sealer: ACCOUNT_SEALER,
    fetch: accountFetch,
    device: () => ({
      os: 'macOS 15.4.1',
      arch: 'arm64',
      appVersion: '1.2.3',
      coreVersion: '1.7.0',
    }),
    onState: () => {},
    now: () => 1_800_000_000_000,
    timers: { set: () => 0, clear: () => {} },
  });
  try {
    await service.start();
    await service.settled();
    if (service.state().kind === 'signedIn') {
      await service.refresh();
    } else {
      const { url } = service.signIn();
      const state = new URL(url).searchParams.get('state');
      await service.finishSignIn({ code: 'handback-code-Jq4_made-up', state });
    }
    await service.settled();
  } finally {
    service.stop();
  }
}

/** A recording, as a source offers it to the recording search. */
const spoken = {
  key: 'a',
  source: 'library' as const,
  title: 'A',
  print: 'print-a',
  modified: 1,
  read: async () => [{ at: 0, text: 'words said' }],
};

/** A start, the search turned on and a look, and a quit. */
async function searchCycle(dir: string) {
  const index = new SaidIndex({
    dir,
    database: new LauncherDatabase({ dir, sealer }),
    sources: { look: async () => ({ candidates: [spoken], unread: [] }) },
    log: () => {},
  });
  try {
    await index.start();
    await index.set({ on: true });
    await index.changed();
  } finally {
    index.stop();
  }
}

/** The first file of a recording's words in the search's folder. */
const wordsFile = (dir: string) => {
  const folder = path.join(dir, RECORDING_WORDS_DIR);
  const name = readdirSync(folder).find((one) => /^[0-9a-f]{64}$/.test(one));
  return path.join(folder, name ?? 'none');
};

/** A file written as an earlier run left it, if there is none. */
const seed = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    writeFileSync(file, text, { flag: 'wx' });
  } catch {
    // One is there already, whole or not: it is what is tested.
  }
};

/** A finished run of a tool, as the queue keeps them. */
const run = (id: string) => ({
  job: {
    id,
    toolId: 'trim-video',
    status: 'failed',
    createdAt: Number(id.replace(/\D/g, '')) || 1,
    error: 'It failed.',
  },
  inputs: [],
  outputs: [],
});

const asIs = <T>(value: unknown) => value as T;

/** A kept file, and how the core starts, changes and quits what keeps it. */
interface Kept {
  name: string;
  /** Where the file is, in a store's folder. */
  file: (dir: string) => string;
  /** Its contents as a newer Offlane would save them. */
  newer: string | Buffer;
  /** A start, a change and a quit, as the core does them. */
  cycle: (dir: string) => Promise<void>;
}

const KEPT: Kept[] = [
  {
    name: 'settings.json',
    file: (dir) => path.join(dir, 'settings.json'),
    newer: '{"needs":2,"maxConcurrent":5,"somethingNew":true}',
    cycle: async (dir) => {
      const store = new SettingsStore(path.join(dir, 'settings.json'), dir);
      store.update({ maxConcurrent: 4 });
      store.flush();
    },
  },
  {
    name: 'tool-settings.json',
    file: (dir) => path.join(dir, 'tool-settings.json'),
    newer: '{"v":2,"tools":{"trim-video":{"a":1}}}',
    cycle: async (dir) => {
      const store = new ToolSettings(path.join(dir, 'tool-settings.json'), {
        launchOf: () => undefined,
        optionsOf: () => undefined,
      });
      store.clear();
      store.flush();
    },
  },
  {
    name: 'launcher.json',
    file: (dir) => path.join(dir, 'launcher.json'),
    newer: '{"v":2,"quicklinks":[{"id":"x"}]}',
    cycle: async (dir) => {
      const store = new LauncherStore(path.join(dir, 'launcher.json'));
      store.recordUse('app:com.example.app', 'ex');
      store.flush();
    },
  },
  {
    name: 'core/grants.json',
    file: (dir) => path.join(dir, 'core', 'grants.json'),
    newer: '{"version":2,"grants":[{"id":"x"}]}',
    cycle: async (dir) => {
      const store = new GrantStore({
        file: path.join(dir, 'core', 'grants.json'),
        sweepMs: 0,
      });
      try {
        store.create({
          name: `App ${(dirs += 1)}`,
          scopes: ['catalog.read'],
          tools: [],
          folders: [],
          outputs: 'subfolder',
          expiresAt: null,
        });
      } finally {
        store.close();
      }
    },
  },
  {
    name: 'agenda.json',
    file: (dir) => path.join(dir, 'agenda.json'),
    newer: '{"v":2,"calendars":["A"]}',
    cycle: async (dir) => {
      const store = new AgendaStore(path.join(dir, 'agenda.json'));
      await store.choice();
      await store.setChoice(['B']);
    },
  },
  {
    name: 'agenda-alerts.json',
    file: (dir) => path.join(dir, 'agenda-alerts.json'),
    newer: '{"v":2,"on":true}',
    cycle: async (dir) => {
      const alerts = new EventAlerts({
        file: path.join(dir, 'agenda-alerts.json'),
        agenda: { week: async () => ({ access: 'allowed', events: [] }) },
        make: noteWindow,
        open: async () => {},
        record: () => {},
        every: never,
      } as unknown as ConstructorParameters<typeof EventAlerts>[0]);
      await alerts.start();
      await alerts.set({ on: false, menuBar: false });
      alerts.close();
    },
  },
  {
    name: 'breaks.json',
    file: (dir) => path.join(dir, 'breaks.json'),
    newer: '{"v":2,"on":true}',
    cycle: async (dir) => {
      const nudges = new BreakNudges({
        file: path.join(dir, 'breaks.json'),
        idleMs: () => 0,
        hold: async () => null,
        make: noteWindow,
        every: never,
      });
      await nudges.start();
      await nudges.set({ on: false });
      nudges.close();
    },
  },
  {
    name: 'notes.json',
    file: (dir) => path.join(dir, 'notes.json'),
    newer: '{"v":2,"folder":"/elsewhere"}',
    cycle: async (dir) => {
      const notes = path.join(dir, 'Notes');
      mkdirSync(notes, { recursive: true });
      const folder = new NotesFolder({
        file: path.join(dir, 'notes.json'),
        home: dir,
      });
      await folder.state();
      await folder.choose(notes, null);
    },
  },
  {
    name: 'captures/captures.json',
    file: (dir) => path.join(dir, 'captures', 'captures.json'),
    newer: '{"v":2,"captures":[{"id":"x","file":"x.png"}]}',
    cycle: async (dir) => {
      const store = new CaptureStore(path.join(dir, 'captures'));
      await store.load();
      await store.setLastArea({ display: 1, rect: [0, 0, 10, 10] });
      await store.sweep(Date.now(), new Set());
    },
  },
  {
    name: 'usage/consent.json',
    file: (dir) => path.join(dir, 'usage', 'consent.json'),
    newer: '{"needs":2,"on":true,"asked":true}',
    cycle: async (dir) => {
      const usage = path.join(dir, 'usage');
      await readConsent(usage);
      await markUsageAsked(usage);
    },
  },
  {
    name: 'tweaks.json',
    file: (dir) => path.join(dir, 'tweaks.json'),
    newer: '{"v":2,"tweaks":{"a":{"on":true}}}',
    cycle: async (dir) => {
      const tweaks = new Tweaks({
        file: path.join(dir, 'tweaks.json'),
        need: () => 'granted',
        macos: () => '15.0',
        log: () => {},
      });
      tweaks.add({
        spec: {
          id: 'a',
          group: 'everyday',
          title: 'A Tweak',
          detail: 'Does a thing.',
          needs: [],
        },
        start: () => {},
        stop: () => {},
      } as unknown as TweakModule);
      await tweaks.start();
      await tweaks.set({ id: 'a', on: true });
      await tweaks.stop();
    },
  },
  {
    name: 'launcher/edge-tray (sealed)',
    file: (dir) => path.join(dir, 'edge-tray'),
    newer: Buffer.concat([Buffer.of(2), Buffer.alloc(64, 5)]),
    cycle: async (dir) => {
      const database = new LauncherDatabase({ dir, sealer });
      const file = new EdgeTrayFile({ dir, database });
      const items = await file.read();
      await file.write([
        ...items,
        {
          id: `item${(dirs += 1)}`,
          path: '/Users/someone/a.txt',
          folder: false,
          added: 1_700_000_000_000,
          dev: '1',
          ino: String(dirs),
        },
      ]);
    },
  },
  {
    name: 'signatures/index (sealed)',
    file: (dir) => path.join(dir, 'signatures', 'index'),
    newer: Buffer.concat([Buffer.of(2), Buffer.alloc(64, 3)]),
    cycle: async (dir) => {
      const store = new SignatureStore({
        dir: path.join(dir, 'signatures'),
        sealer: {
          available: async () => true,
          encrypt: async (text) => Buffer.from(text).reverse(),
          decrypt: async (data) => Buffer.from(data).reverse().toString(),
        },
        reencode: reencodePng,
      });
      await store.list();
      await store.add({
        label: 'Me',
        kind: 'drawn',
        png: await signaturePng(),
        keep: true,
      });
    },
  },
  {
    name: 'launcher/folder-rules (sealed)',
    file: (dir) => path.join(dir, 'folder-rules'),
    newer: Buffer.concat([Buffer.of(2), Buffer.alloc(64, 7)]),
    cycle: async (dir) => {
      const database = new LauncherDatabase({ dir, sealer });
      const file = new RulesFile({ dir, database });
      await file.read();
      await file.write({ ...emptyState(), paused: true });
    },
  },
  {
    name: 'launcher/projects (sealed)',
    file: (dir) => path.join(dir, 'projects'),
    newer: Buffer.concat([Buffer.of(3), Buffer.alloc(64, 9)]),
    cycle: async (dir) => {
      const database = new LauncherDatabase({ dir, sealer });
      const store = new ProjectStore({ dir, database });
      await store.list();
      await store.save({ name: `Project ${(dirs += 1)}` });
    },
  },
  {
    name: 'launcher/shelf (sealed)',
    file: (dir) => path.join(dir, SHELF_FILE),
    newer: Buffer.concat([Buffer.of(2), Buffer.alloc(64, 4)]),
    cycle: async (dir) => {
      const database = new LauncherDatabase({ dir, sealer });
      const shelf = new ShelfFile({ dir, database });
      await shelf.read();
      await shelf.write({
        v: 1,
        at: (dirs += 1),
        front: 'com.example.app',
        apps: [
          {
            bundleId: 'com.example.app',
            name: 'Example',
            path: '/Applications/Example.app',
            hidden: false,
            windows: [],
          },
        ],
      });
    },
  },
  {
    name: 'account/state.json',
    file: (dir) => path.join(dir, 'account', STATE_FILE),
    newer: '{"v":2,"state":{"kind":"somethingNew"}}',
    cycle: accountCycle,
  },
  {
    name: 'account/session.bin (sealed)',
    file: (dir) => path.join(dir, 'account', SESSION_FILE),
    newer: Buffer.from(
      Buffer.from('{"v":2,"refreshToken":"x","uid":"uidOne"}').toString('hex'),
    ),
    cycle: accountCycle,
  },
  {
    name: 'account/sync.json',
    file: (dir) => path.join(dir, 'account', SYNC_FILE),
    newer: '{"v":2,"uid":"uidOne","somethingNew":true}',
    cycle: accountCycle,
  },
  {
    name: 'meeting-notes.json',
    file: (dir) => path.join(dir, 'meeting-notes.json'),
    newer: '{"v":2,"on":true}',
    cycle: async (dir) => {
      const maker = new MeetingNotesMaker({
        file: path.join(dir, 'meeting-notes.json'),
        library: asIs({ fileOf: async () => null }),
        engines: null,
        quickAdd: asIs({ add: async () => ({}) }),
        folder: asIs({ add: async () => ({}) }),
        pad: () => null,
        log: () => {},
      });
      const { on } = await maker.state();
      await maker.set(!on);
    },
  },
  {
    name: 'recording search state.json',
    file: (dir) => path.join(dir, RECORDING_WORDS_DIR, 'state.json'),
    newer: '{"needs":2,"on":true}',
    cycle: searchCycle,
  },
  {
    name: 'recording search words (sealed)',
    file: wordsFile,
    newer: Buffer.concat([Buffer.of(2), Buffer.alloc(64, 6)]),
    cycle: searchCycle,
  },
  {
    name: 'automatic backups automatic.json',
    file: (dir) => path.join(dir, 'backups', 'automatic.json'),
    newer: '{"needs":2,"every":"hourly","password":"x","last":null}',
    cycle: async (dir) => {
      const views = new Views(() => {});
      const backups = new Backups(
        asIs({
          dir: path.join(dir, 'backups'),
          sealer,
          views,
          scheduler: { list: () => [], schedule: () => {}, cancel: () => {} },
          now: () => 1_800_000_000_000,
          cost: 10,
        }),
      );
      const opened = (await backups.automaticForm()) as {
        kind: string;
        viewId?: string;
      };
      assert.equal(opened.kind, 'push');
      const result = await views.submit(opened.viewId, {
        every: 'daily',
        password: 'correct horse battery',
      });
      if (result.kind === 'errors') {
        throw new Error(Object.values(result.errors).join(' '));
      }
    },
  },
  {
    name: 'tools/jobs.json',
    file: (dir) => path.join(dir, 'tools', 'jobs.json'),
    newer: '{"needs":2,"runs":[]}',
    cycle: async (dir) => {
      const file = path.join(dir, 'tools', 'jobs.json');
      seed(file, JSON.stringify([run('r2'), run('r1')]));
      const queue = new ToolQueue({
        handlers: new Map(),
        getFfmpeg: () => null,
        getOutputDir: () => dir,
        file,
      });
      const [first] = queue.list();
      if (first) queue.remove(first.id);
      else queue.clearFinished();
    },
  },
  {
    name: 'downloads jobs.json',
    file: (dir) => path.join(dir, 'downloads', 'jobs.json'),
    newer: '{"needs":2,"jobs":[]}',
    cycle: async (dir) => {
      const workDir = path.join(dir, 'downloads');
      seed(
        path.join(workDir, 'jobs.json'),
        JSON.stringify([
          { id: 'd1', url: 'https://example.com/a', status: 'failed' },
          { id: 'd2', url: 'https://example.com/b', status: 'paused' },
          { id: 'd3', url: 'https://example.com/c', status: 'paused' },
        ]),
      );
      const manager = new DownloadManager({
        getBinaries: () => {
          throw new Error('Not part of this test.');
        },
        getSettings: asIs(() => ({})),
        workDir,
      });
      const [first] = manager.list();
      if (first) manager.remove(first.id);
      // A quit writes what is waiting, as shutting down does.
      asIs<{ store: JsonFile<unknown> }>(manager).store.flush();
    },
  },
  {
    name: 'recordings library',
    file: (dir) => path.join(dir, 'recordings-library.json'),
    newer: '{"needs":2,"folder":"/Users/someone/Recordings"}',
    cycle: async (dir) => {
      const library = new RecordingsLibrary({
        file: path.join(dir, 'recordings-library.json'),
        ffmpeg: () => null,
        convert: async () => {},
      } as ConstructorParameters<typeof RecordingsLibrary>[0]);
      library.setFolder(path.join(dir, `Recordings ${(dirs += 1)}`));
      library.flush();
    },
  },
  {
    name: 'external-tools.json',
    file: (dir) => path.join(dir, 'external-tools.json'),
    newer: '{"needs":2,"ytdlpEnabled":true}',
    cycle: async (dir) => {
      const tools = new ExternalTools({
        file: path.join(dir, 'external-tools.json'),
        firstDirs: [],
      });
      // Put back as Settings › Toolkits does: it needs no yt-dlp here.
      tools.reset();
    },
  },
  {
    name: 'apps index',
    file: (dir) => path.join(dir, 'apps.json'),
    newer: '{"v":2,"apps":[{"bundleId":"x"}]}',
    cycle: async (dir) => {
      const index = new AppIndex(path.join(dir, 'apps.json'), {
        roots: [],
        scan: async () => [
          {
            bundleId: 'com.example.app',
            path: `/Applications/Example ${(dirs += 1)}.app`,
            name: 'Example',
            altNames: [],
            mtime: 1,
          },
        ],
      });
      await index.refresh();
      index.close();
    },
  },
];

/** The copies of `file` set aside beside it, by name. */
const asideOf = (file: string) =>
  readdirSync(path.dirname(file)).filter((name) =>
    name.startsWith(`${path.basename(file)}.unreadable-`),
  );

/** Runs a cycle where a change may be refused, as one is while a newer
 *  file is held: what is checked is the disk, not the answer. */
const cycleHeld = (kept: Kept, dir: string) =>
  kept.cycle(dir).catch((error: unknown) => {
    const message = (error as Error).message;
    // Refusals that say why in plain words; anything else is a failure.
    if (message !== HELD_CHANGE && !/connected apps/.test(message)) {
      throw error;
    }
  });

describe('every kept file, through a start, a change and a quit', () => {
  for (const kept of KEPT) {
    describe(kept.name, () => {
      test('a newer one is left byte for byte, and told of once', async () => {
        const dir = newDir();
        // A whole one first, as an earlier run of this Offlane left it.
        await kept.cycle(dir);
        const file = kept.file(dir);
        writeFileSync(file, kept.newer);
        const before = readFileSync(file);
        await cycleHeld(kept, dir);
        await cycleHeld(kept, dir);
        assert.deepEqual(readFileSync(file), before);
        assert.deepEqual(asideOf(file), []);
        assert.equal(told, 1);
      });

      for (const [damage, cut] of [
        ['cut short', (whole: Buffer) => whole.subarray(0, whole.length / 2)],
        ['empty', () => Buffer.alloc(0)],
      ] as const) {
        test(`one ${damage} is set aside as it was before it is written`, async () => {
          const dir = newDir();
          await kept.cycle(dir);
          const file = kept.file(dir);
          const broken = cut(readFileSync(file));
          writeFileSync(file, broken);
          await kept.cycle(dir);
          const aside = asideOf(file);
          assert.equal(aside.length, 1, aside.join());
          assert.deepEqual(
            readFileSync(path.join(path.dirname(file), aside[0])),
            broken,
          );
          assert.equal(told, 0);
        });
      }
    });
  }
});

describe('a kept list', () => {
  test('a newer one is left as it is; one cut short is set aside', () => {
    const dir = newDir();
    const file = path.join(dir, 'jobs.json');
    const cycle = () => {
      const kept = new JsonFile<number[]>(file, 0, { shape: 'list' });
      const list = kept.read([]);
      kept.write([...list, list.length]);
      kept.flush();
      return list;
    };
    cycle();
    assert.deepEqual(cycle(), [0]);
    writeFileSync(file, '{"needs":2,"jobs":[]}');
    assert.deepEqual(cycle(), []);
    assert.equal(readFileSync(file, 'utf8'), '{"needs":2,"jobs":[]}');
    assert.equal(told, 1);
    writeFileSync(file, '[0,');
    assert.deepEqual(cycle(), []);
    assert.deepEqual(asideOf(file).length, 1);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [0]);
  });
});

describe('saved signatures', () => {
  test('one sealed in a newer way keeps every one where it is', async () => {
    const dir = path.join(newDir(), 'signatures');
    const make = () =>
      new SignatureStore({
        dir,
        sealer: {
          available: async () => true,
          encrypt: async (text) => Buffer.from(text).reverse(),
          decrypt: async (data) => Buffer.from(data).reverse().toString(),
        },
        reencode: reencodePng,
      });
    const png = await signaturePng();
    for (const label of ['First', 'Second']) {
      await make().add({ label, kind: 'drawn', png, keep: true });
    }
    const sig = readdirSync(dir).find((name) => name.endsWith('.sig'));
    assert.ok(sig);
    const newer = Buffer.concat([Buffer.of(2), Buffer.alloc(80, 1)]);
    writeFileSync(path.join(dir, sig), newer);
    const before = new Map(
      readdirSync(dir).map((name) => [
        name,
        readFileSync(path.join(dir, name)),
      ]),
    );
    const store = make();
    const listed = await store.list();
    assert.equal(listed.keeps, false);
    await store.add({ label: 'Third', kind: 'drawn', png, keep: true });
    const later = new Map(
      readdirSync(dir).map((name) => [
        name,
        readFileSync(path.join(dir, name)),
      ]),
    );
    assert.deepEqual(later, before);
    assert.equal(told, 1);
  });
});

describe('a newer file the launcher’s reset deleted', () => {
  test('no longer holds back what is kept after it', async () => {
    const dir = newDir();
    const database = new LauncherDatabase({ dir, sealer });
    const shelf = new ShelfFile({ dir, database });
    const tray = new EdgeTrayFile({ dir, database });
    const newer = Buffer.concat([Buffer.of(2), Buffer.alloc(64, 5)]);
    writeFileSync(path.join(dir, SHELF_FILE), newer);
    writeFileSync(path.join(dir, EDGE_TRAY_FILE), newer);
    assert.equal(await shelf.read(), null);
    assert.deepEqual(await tray.read(), []);
    await assert.rejects(
      shelf.write({ v: 1, at: 1, front: '', apps: [] }),
      new RegExp(HELD_CHANGE),
    );
    // Resetting the launcher deletes both, so nothing newer is left to
    // keep: what is put on the shelf or in the tray after it is kept.
    await database.erase();
    await shelf.write({ v: 1, at: 1, front: '', apps: [] });
    // An empty shelf reads as none, so the disk is what says it was kept.
    assert.notDeepEqual(readFileSync(path.join(dir, SHELF_FILE)), newer);
    const item = {
      id: 'item1',
      path: '/Users/someone/a.txt',
      folder: false,
      added: 1_700_000_000_000,
      dev: '1',
      ino: '1',
    };
    await tray.write([item]);
    assert.deepEqual(
      (await tray.read()).map(({ id }) => id),
      ['item1'],
    );
  });
});
