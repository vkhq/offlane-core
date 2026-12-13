// SPDX-License-Identifier: GPL-3.0-or-later
// Biggest Folders: the arguments `du` is given, never following a link or
// leaving its disk, and never going into a folder macOS asks about from
// outside it; what it printed, from fixed texts; a folder's entries read
// without following links; and the view, which opens at once, measures one
// folder at a time after, and stops when it closes. `du` is a fake.
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import type { GridCell, ViewPatch } from '../../../shared/launcher/views';
import {
  duArgs,
  folderCell,
  type FolderEntry,
  folderRows,
  isPartial,
  mayMeasure,
  readDu,
} from '../../../shared/system/bigFolders';
import { BigFolders } from '../../../src/launcher/features/bigFolders';
import { CARDS } from '../../../src/launcher/system/cards';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { readFolderEntries } from '../../../src/system/folderEntries';
import type { RunProgram } from '../../../src/system/processes';
import { Views } from '../../../src/launcher/views';

const HOME = '/Users/someone';

describe('measuring', () => {
  test('du stays on its disk, follows no link, and keeps out of what macOS asks about', () => {
    assert.deepEqual(duArgs(`${HOME}/Library`, HOME), [
      '-s',
      '-k',
      '-x',
      '-P',
      ...[
        'Mobile Documents',
        'CloudStorage',
        'Containers',
        'Group Containers',
        'Daemon Containers',
        'AddressBook',
        'Calendars',
        'Reminders',
      ].flatMap((name) => ['-I', name]),
      `${HOME}/Library`,
    ]);
    assert.ok(
      duArgs(`${HOME}/Pictures`, HOME)?.join(' ').includes('*.photoslibrary'),
    );
    // Nothing is left out of one the person opened, nor where a folder of
    // theirs only shares a name.
    for (const folder of [
      `${HOME}/Documents/Work`,
      `${HOME}/Library/Containers/com.example.app`,
      `${HOME}/Library/Caches`,
      `${HOME}/projects/Containers`,
      `${HOME}/Pictures/Photos Library.photoslibrary`,
    ]) {
      assert.deepEqual(duArgs(folder, HOME), ['-s', '-k', '-x', '-P', folder]);
    }
    assert.equal(duArgs('-x', HOME), null);
    assert.equal(duArgs('relative', HOME), null);
  });

  test('one some of which was left out says so', () => {
    assert.equal(isPartial(`${HOME}/Library`, HOME), true);
    assert.equal(isPartial(`${HOME}/Library/Application Support`, HOME), true);
    assert.equal(isPartial(`${HOME}/Library/Caches`, HOME), false);
    assert.equal(isPartial(`${HOME}/projects`, HOME), false);
    const row = {
      path: `${HOME}/Library`,
      name: 'Library',
      measure: { kind: 'measured', bytes: 5 * 1024 ** 3, atLeast: true },
    } as const;
    assert.match(
      String(folderCell(row, 'id', 1).bar?.columns[0]),
      /^At least 5/,
    );
  });

  test('a folder macOS asks about is measured only once opened', () => {
    assert.equal(mayMeasure(`${HOME}/Library`, HOME, HOME), true);
    assert.equal(mayMeasure(`${HOME}/Desktop`, HOME, HOME), false);
    assert.equal(mayMeasure(`${HOME}/Documents`, HOME, HOME), false);
    assert.equal(
      mayMeasure(`${HOME}/Documents/Work`, `${HOME}/Documents`, HOME),
      true,
    );
    const library = `${HOME}/Library`;
    for (const name of ['Containers', 'Group Containers', 'Calendars']) {
      assert.equal(mayMeasure(`${library}/${name}`, library, HOME), false);
    }
    assert.equal(mayMeasure(`${library}/Caches`, library, HOME), true);
    assert.equal(
      mayMeasure(
        `${library}/Containers/com.example.app`,
        `${library}/Containers`,
        HOME,
      ),
      true,
    );
    const pictures = `${HOME}/Pictures`;
    assert.equal(
      mayMeasure(`${pictures}/Photos Library.photoslibrary`, pictures, HOME),
      false,
    );
  });

  test('what du printed, in bytes, even with some unread', () => {
    assert.equal(readDu(`2048\t${HOME}/Library\n`), 2048 * 1024);
    assert.equal(readDu(''), null);
    assert.equal(readDu('du: x: Permission denied\n'), null);
  });

  test('the biggest first, the files together, the rest by name', () => {
    const entries: FolderEntry[] = [
      { name: 'b', path: '/f/b', kind: 'folder', bytes: 0 },
      { name: 'a', path: '/f/a', kind: 'folder', bytes: 0 },
      { name: 'big', path: '/f/big', kind: 'folder', bytes: 0 },
      { name: 'x.txt', path: '/f/x.txt', kind: 'file', bytes: 500 },
      { name: 'y.txt', path: '/f/y.txt', kind: 'file', bytes: 700 },
      { name: 'link', path: '/f/link', kind: 'other', bytes: 0 },
    ];
    const rows = folderRows(
      entries,
      new Map([['/f/big', { kind: 'measured', bytes: 9000 }]]),
      '/f',
    );
    assert.deepEqual(
      rows.map(({ name, measure }) => [name, measure.kind]),
      [
        ['big', 'measured'],
        ['Files Here', 'measured'],
        ['a', 'waiting'],
        ['b', 'waiting'],
      ],
    );
  });

  test('its phrases are read as its card', () => {
    for (const text of ['big folders', 'du', 'Folder Sizes']) {
      assert.equal(readPhrase(CARDS, text, 'en-GB')?.card, 'big-folders');
    }
  });
});

describe('reading a folder', () => {
  let folder = '';
  before(async () => {
    folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'big-')));
    await mkdir(path.join(folder, 'inner'));
    await writeFile(path.join(folder, 'file.bin'), Buffer.alloc(1234));
    await symlink('/', path.join(folder, 'out'));
  });
  after(() => rm(folder, { recursive: true, force: true }));

  test('a link is neither a folder nor a file', async () => {
    const entries = await readFolderEntries(folder);
    assert.deepEqual(
      entries
        .map(({ name, kind, bytes }) => [name, kind, bytes])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      [
        ['file.bin', 'file', 1234],
        ['inner', 'folder', 0],
        ['out', 'other', 0],
      ],
    );
  });
});

function setup(entries: Record<string, FolderEntry[]>) {
  const patches: ViewPatch[] = [];
  const asked: string[][] = [];
  const signals: AbortSignal[] = [];
  const revealed: string[] = [];
  let hold: Promise<void> | null = null;
  const run: RunProgram = async (file, args, options) => {
    assert.equal(file, '/usr/bin/du');
    asked.push([...args]);
    if (options.signal) signals.push(options.signal);
    if (hold) await hold;
    const folder = args.at(-1) as string;
    return { stdout: `${folder.length}\t${folder}\n`, code: 0 };
  };
  const list = new BigFolders({
    home: HOME,
    entries: async (folder) => {
      const found = entries[folder];
      if (!found) throw new Error('no');
      return found;
    },
    run,
    reveal: async (where) => {
      revealed.push(where);
    },
    views: new Views((patch) => patches.push(patch)),
  });
  return {
    list,
    patches,
    asked,
    signals,
    revealed,
    holdRuns: () => {
      let letGo = () => {};
      hold = new Promise((done) => {
        letGo = done;
      });
      return () => {
        hold = null;
        letGo();
      };
    },
  };
}

const settle = () => new Promise((done) => setImmediate(done));

const cellsOf = (patches: ViewPatch[]): GridCell[] => {
  const last = patches.filter(({ op }) => op === 'set-cells').at(-1);
  assert.ok(last?.op === 'set-cells');
  return last.payload[0]?.cells ?? [];
};

const folder = (name: string, at = HOME): FolderEntry => ({
  name,
  path: `${at}/${name}`,
  kind: 'folder',
  bytes: 0,
});

describe('the view', () => {
  test('opens at once, then measures each folder but those macOS asks about', async () => {
    const one = setup({
      [HOME]: [folder('Library'), folder('Desktop'), folder('Movies')],
    });
    const pushed = one.list.open();
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'grid');
    assert.equal(pushed.view.title, 'Biggest Folders in Your Home Folder');
    assert.equal(pushed.view.empty, 'Reading the folder…');
    for (let at = 0; at < 10; at += 1) await settle();
    assert.deepEqual(
      one.asked.map((args) => args.at(-1)),
      [`${HOME}/Library`, `${HOME}/Movies`],
    );
    const cells = cellsOf(one.patches);
    assert.deepEqual(
      cells.map(({ title, bar }) => [title, bar?.columns[0]]),
      [
        ['Library', 'At least 23 KB'],
        ['Movies', 'At least 22 KB'],
        ['Desktop', 'Open to measure'],
      ],
    );
    for (const cell of cells) assert.match(cell.id, /^process:/);
  });

  test('a folder opened is measured one level down', async () => {
    const one = setup({
      [HOME]: [folder('Documents')],
      [`${HOME}/Documents`]: [folder('Work', `${HOME}/Documents`)],
    });
    one.list.open();
    for (let at = 0; at < 10; at += 1) await settle();
    const [documents] = cellsOf(one.patches);
    const opened = (await one.list.run({
      itemId: documents.id,
      action: 'open',
      query: '',
    } as ProcessRun)) as RunResult;
    assert.equal(opened.kind, 'push');
    for (let at = 0; at < 10; at += 1) await settle();
    assert.deepEqual(one.asked.at(-1), [
      '-s',
      '-k',
      '-x',
      '-P',
      `${HOME}/Documents/Work`,
    ]);
  });

  test('measuring stops when the view is no longer seen', async () => {
    const one = setup({ [HOME]: [folder('Library'), folder('Movies')] });
    const letGo = one.holdRuns();
    one.list.open();
    for (let at = 0; at < 10; at += 1) await settle();
    assert.equal(one.asked.length, 1);
    one.list.stop();
    assert.equal(one.signals[0].aborted, true);
    letGo();
    for (let at = 0; at < 10; at += 1) await settle();
    assert.equal(one.asked.length, 1);
  });

  test('and when the panel hides, after which no cell runs', async () => {
    const one = setup({ [HOME]: [folder('Library')] });
    one.list.open();
    for (let at = 0; at < 10; at += 1) await settle();
    const [library] = cellsOf(one.patches);
    one.list.clear();
    assert.equal(one.list.has(library.id), false);
  });

  test('a folder that can’t be read says so', async () => {
    const one = setup({});
    one.list.open();
    for (let at = 0; at < 10; at += 1) await settle();
    const last = one.patches.at(-1);
    assert.ok(last?.op === 'replace' && last.payload.type === 'grid');
    assert.equal(last.payload.empty, 'This folder couldn’t be read');
  });
});
