import assert from 'node:assert/strict';
import type { Dirent } from 'node:fs';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  type FolderFs,
  type FolderScan,
  scanFolder,
} from '../../main/launcher/service/folders';
import { Held } from '../../main/launcher/service/held';
import { runHeldRow } from '../../main/launcher/service/heldRun';
import { Intake } from '../../main/launcher/service/intake';
import type { FileKind } from '../../shared/fileKinds';
import { type ToolInfo, toolsForKinds } from '../../shared/launcher/fileTools';
import {
  checkRunRequest,
  describeActions,
} from '../../shared/launcher/commands';
import {
  EMPTY_FOLDER_NOTE,
  FOLDER_NOTE,
  heldInsideOf,
  heldToolOf,
  type HeldState,
  parseHeldRowId,
} from '../../shared/launcher/held';

// Reached through a link on macOS: the paths found are the real ones.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'offlane-folders-')));
after(() => {
  chmodSync(path.join(root, 'tree', 'locked'), 0o755);
  rmSync(root, { recursive: true, force: true });
});

const touch = (...parts: string[]) => {
  const file = path.join(root, ...parts);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, 'x');
  return file;
};

// A folder of clips, a song and a picture, with what is never taken:
// hidden files, a package, links (one back up, which would loop), and a
// folder no one may read.
const tree = path.join(root, 'tree');
touch('tree', 'clip 10.mov');
touch('tree', 'clip 2.mov');
touch('tree', 'song.mp3');
touch('tree', 'photo.png');
touch('tree', '.hidden.mov');
touch('tree', 'Some.app', 'Contents', 'inside.mov');
touch('tree', 'sub', 'more.mov');
touch('tree', 'sub', 'deeper', 'deepest.mov');
touch('tree', '.secret', 'hidden.mov');
touch('outside', 'elsewhere.mov');
symlinkSync(tree, path.join(tree, 'sub', 'back'));
symlinkSync(path.join(root, 'outside'), path.join(tree, 'linked'));
symlinkSync(
  path.join(root, 'outside', 'elsewhere.mov'),
  path.join(tree, 'link.mov'),
);
mkdirSync(path.join(tree, 'locked'));
writeFileSync(path.join(tree, 'locked', 'shut.mov'), 'x');
chmodSync(path.join(tree, 'locked'), 0o000);

// The folder no one may read is read all the same by root, as in a
// container: what is found there is left out of what is compared.
const names = (scan: FolderScan) =>
  scan.files
    .map((file) => path.relative(tree, file.path))
    .filter((name) => !name.startsWith('locked'));

const levels = (count: number) =>
  ({ levels: count, limit: 1000, ms: 2000 }) as const;

describe('looking inside a folder', () => {
  test('directly inside: files by name, as Finder lists them, and how many folders', async () => {
    const scan = await scanFolder(tree, levels(0));
    assert.deepEqual(names(scan), [
      'clip 2.mov',
      'clip 10.mov',
      'photo.png',
      'song.mp3',
    ]);
    assert.deepEqual(
      scan.files.map(({ kind }) => kind),
      ['video', 'video', 'image', 'audio'],
    );
    // sub and locked: not the package, the hidden one, or the link.
    assert.equal(scan.subfolders, 2);
    assert.equal(scan.more, false);
    assert.equal(scan.stopped, false);
  });

  test('and in subfolders: no link is followed, so a loop ends', async () => {
    const scan = await scanFolder(tree, levels(5));
    assert.deepEqual(names(scan), [
      'clip 2.mov',
      'clip 10.mov',
      'photo.png',
      'song.mp3',
      path.join('sub', 'more.mov'),
      path.join('sub', 'deeper', 'deepest.mov'),
    ]);
    assert.ok(scan.files.every((file) => file.path.startsWith(tree)));
  });

  test(
    'a folder macOS won’t let Offlane read is counted, and the rest go on',
    { skip: process.getuid?.() === 0 && 'root reads every folder' },
    async () => {
      const scan = await scanFolder(tree, levels(5));
      assert.equal(scan.unreadable, 1);
    },
  );

  test('only as many levels as asked', async () => {
    const scan = await scanFolder(tree, levels(1));
    assert.deepEqual(names(scan).slice(4), [path.join('sub', 'more.mov')]);
  });

  test('at most the files it takes: then there are more', async () => {
    const scan = await scanFolder(tree, { ...levels(5), limit: 3 });
    assert.equal(scan.files.length, 3);
    assert.equal(scan.more, true);
    assert.equal(scan.stopped, false);
  });

  test('stopped once its time is up, or when asked', async () => {
    let time = 0;
    const late = await scanFolder(tree, {
      ...levels(5),
      ms: 10,
      now: () => (time += 6),
    });
    assert.equal(late.stopped, true);
    assert.ok(late.files.length < 6);
    const abort = new AbortController();
    abort.abort();
    const asked = await scanFolder(tree, {
      ...levels(5),
      signal: abort.signal,
    });
    assert.equal(asked.stopped, true);
    assert.equal(asked.files.length, 0);
  });

  test('a folder of 100,000 files: only what is taken, in a moment', async () => {
    const dirent = (name: string) =>
      ({
        name,
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
      }) as Dirent;
    const big: FolderFs = {
      stat: (async () => ({
        isDirectory: () => true,
        dev: 1,
        ino: 1,
      })) as unknown as FolderFs['stat'],
      lstat: (async () => {
        throw new Error('not asked');
      }) as unknown as FolderFs['lstat'],
      opendir: async () =>
        (async function* () {
          for (let at = 0; at < 100_000; at += 1) {
            yield dirent(`clip ${at}.mov`);
          }
        })(),
    };
    const started = Date.now();
    const scan = await scanFolder('/big', { ...levels(0), fs: big });
    assert.equal(scan.files.length, 1000);
    assert.equal(scan.more, true);
    assert.deepEqual(
      scan.files.slice(0, 3).map((file) => file.path),
      ['/big/clip 0.mov', '/big/clip 1.mov', '/big/clip 2.mov'],
    );
    // With room to spare: the whole suite may be running beside it.
    assert.ok(Date.now() - started < 15_000);
  });

  test('refused or gone: said, and nothing found', async () => {
    const shut: FolderFs = {
      stat: (async () => ({
        isDirectory: () => true,
        dev: 1,
        ino: 2,
      })) as unknown as FolderFs['stat'],
      lstat: (async () => ({})) as unknown as FolderFs['lstat'],
      opendir: async () => {
        throw Object.assign(new Error('no'), { code: 'EACCES' });
      },
    };
    const scan = await scanFolder('/shut', { ...levels(5), fs: shut });
    assert.deepEqual(scan, {
      files: [],
      subfolders: 0,
      more: false,
      stopped: false,
      unreadable: 1,
    });
    const gone = await scanFolder(path.join(root, 'gone'), levels(5));
    assert.equal(gone.unreadable, 0);
    assert.equal(gone.files.length, 0);
  });
});

const tools: ToolInfo[] = [
  { id: 'compress-video', name: 'Compress Video', accepts: ['video'] },
  { id: 'convert-audio', name: 'Convert Audio', accepts: ['audio'] },
];
const toolsFor = (kinds: FileKind[]) => toolsForKinds(kinds, tools, [], {}, 0);

/** What a folder was found to hold, as a scan says it. */
const scanOf = (
  files: [string, FileKind][],
  more: Partial<FolderScan> = {},
): FolderScan => ({
  files: files.map(([name, kind]) => ({ path: `/f/${name}`, kind })),
  subfolders: 0,
  more: false,
  stopped: false,
  unreadable: 0,
  ...more,
});

/** Every string in what the page is told. */
const told = (state: HeldState | null) => JSON.stringify(state);

function holding(
  top: FolderScan,
  deep: (
    folder: string,
    signal: AbortSignal,
  ) => Promise<FolderScan> = async () => top,
) {
  const pushed: (HeldState | null)[] = [];
  let next = 0;
  const held = new Held({
    toolsFor,
    push: (state) => pushed.push(state),
    newId: () => `h${++next}`,
    scanDeep: deep,
  });
  held.hold(['/f'], 'drop', {
    folders: new Set(['/f']),
    inside: new Map([['/f', top]]),
  });
  return { held, pushed };
}

describe('a folder held on its own', () => {
  test('a row for each kind directly inside, then Open and Reveal', () => {
    const { held } = holding(
      scanOf([
        ['a.mov', 'video'],
        ['b.mov', 'video'],
        ['c.mp3', 'audio'],
        ['notes.txt', 'file'],
      ]),
    );
    const state = held.state();
    assert.deepEqual(
      state?.rows.map(({ title }) => title),
      [
        'Use the 2 videos inside',
        'Use the audio file inside',
        'Use the file inside',
        'Open',
        'Reveal in Finder',
        'Quick Look',
        'Copy File',
        'Copy Path',
      ],
    );
    assert.equal(state?.note, undefined);
    assert.ok(!told(state).includes('/f/'));
    const [first] = state?.rows ?? [];
    assert.equal(heldInsideOf(first.id), 'video');
    assert.equal(heldToolOf(first.id), null);
    assert.deepEqual(parseHeldRowId(first.id), {
      holdId: 'h1',
      key: 'inside-video',
    });
  });

  test('its subfolders are counted after, in place, and nothing moves', async () => {
    let found: (scan: FolderScan) => void = () => {};
    const { held, pushed } = holding(
      scanOf([['a.mov', 'video']], { subfolders: 2 }),
      () => new Promise((resolve) => (found = resolve)),
    );
    const before = held.state();
    const deep = before?.rows[1];
    assert.equal(deep?.title, 'Use what’s inside and in subfolders');
    assert.equal(deep?.blocked?.reason, 'Still looking in its subfolders…');
    found(
      scanOf([
        ['a.mov', 'video'],
        ['s/b.mov', 'video'],
        ['s/c.png', 'image'],
      ]),
    );
    await new Promise((resolve) => setImmediate(resolve));
    const after = held.state();
    assert.equal(pushed.length, 2);
    assert.deepEqual(
      after?.rows.map(({ id }) => id),
      before?.rows.map(({ id }) => id),
    );
    assert.equal(after?.rows[1].detail, '2 videos, 1 image');
    assert.equal(after?.rows[1].blocked, undefined);
    assert.deepEqual(
      held.inside(after!.rows[1]).map(({ path: file }) => file),
      ['/f/a.mov', '/f/s/b.mov', '/f/s/c.png'],
    );
  });

  test('nothing more below: said in place', async () => {
    const top = scanOf([['a.mov', 'video']], { subfolders: 1 });
    const { held } = holding(top, async () => top);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      held.state()?.rows[1].blocked?.reason,
      'Nothing more in its subfolders',
    );
  });

  test('more than can be held at once: the first 1,000', () => {
    const many = Array.from({ length: 1200 }, (_, at): [string, FileKind] => [
      `${at}.mov`,
      'video',
    ]);
    const { held } = holding(scanOf(many));
    const [row] = held.state()?.rows ?? [];
    assert.equal(row.title, 'Use the first 1,000 videos inside');
    assert.equal(held.inside(row).length, 1000);
  });

  test('empty, or with other things: said', () => {
    const { held } = holding(scanOf([]));
    assert.equal(held.state()?.note, EMPTY_FOLDER_NOTE);
    held.hold(['/f', '/g.mov'], 'drop', { folders: new Set(['/f']) });
    assert.equal(held.state()?.note, FOLDER_NOTE);
    assert.ok(held.state()?.rows.every((row) => !row.inside));
  });

  test('refused: the row to where that is changed', () => {
    const { held } = holding(scanOf([], { unreadable: 1 }));
    assert.equal(held.state()?.rows[0].file, 'privacy');
    assert.equal(
      held.state()?.note,
      'macOS won’t let Offlane read this folder.',
    );
  });

  test('looking below stops when it is let go of, or the panel hides', () => {
    const signals: AbortSignal[] = [];
    const { held } = holding(
      scanOf([['a.mov', 'video']], { subfolders: 1 }),
      (_folder, signal) => {
        signals.push(signal);
        return new Promise(() => {});
      },
    );
    held.release();
    assert.equal(signals[0].aborted, true);
  });

  test('its row is only done, and holds those files instead, found by main', async () => {
    const { held } = holding(
      scanOf([
        ['a.mov', 'video'],
        ['b.mp3', 'audio'],
      ]),
    );
    const row = held.state()!.rows[0];
    assert.equal(
      checkRunRequest(
        { itemId: row.id, action: 'adjust', query: '' },
        new Set(),
        { has: () => true },
      ),
      null,
    );
    assert.deepEqual(
      describeActions({ kind: 'held', itemId: row.id }).map(({ id }) => id),
      ['do'],
    );
    const result = await runHeldRow(row.id, 'do', {
      held,
      kindsOf: async (paths: string[]) => paths.map(() => 'video'),
    } as unknown as Parameters<typeof runHeldRow>[2]);
    assert.deepEqual(result, { kind: 'done', hide: false });
    assert.deepEqual(held.paths(), ['/f/a.mov']);
    assert.equal(held.state()?.label, 'a.mov');
    // The row was for the folder: it can't be used again.
    await assert.rejects(
      runHeldRow(row.id, 'do', { held } as unknown as Parameters<
        typeof runHeldRow
      >[2]),
      /offered/,
    );
  });
});

describe('a folder given', () => {
  test('on its own, what is directly inside is looked at first', async () => {
    const pushed: (HeldState | null)[] = [];
    const held = new Held({ toolsFor, push: (state) => pushed.push(state) });
    const looked: string[] = [];
    const intake = new Intake({
      held,
      visible: () => true,
      taken: () => {},
      stat: async () => ({ isDirectory: () => true }),
      kindsOf: async (paths) => paths.map(() => 'file'),
      scanTop: async (folder) => {
        looked.push(folder);
        return scanOf([['a.mov', 'video']]);
      },
    });
    const state = await intake.files(['/f/'], 'drop', false);
    assert.deepEqual(looked, ['/f']);
    assert.equal(state?.rows[0].title, 'Use the video inside');
  });

  test('let go of while looking: nothing is held', async () => {
    const held = new Held({ toolsFor, push: () => {} });
    let finish: (scan: FolderScan) => void = () => {};
    const intake = new Intake({
      held,
      visible: () => true,
      taken: () => {},
      stat: async () => ({ isDirectory: () => true }),
      kindsOf: async (paths) => paths.map(() => 'file'),
      scanTop: () => new Promise((resolve) => (finish = resolve)),
    });
    const given = intake.files(['/f'], 'drop', false);
    await new Promise((resolve) => setImmediate(resolve));
    intake.stop();
    finish(scanOf([['a.mov', 'video']]));
    assert.equal(await given, null);
    assert.deepEqual(held.paths(), []);
  });
});
