// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  FolderScripts,
  formerScriptIds,
  moveScripts,
  type MovedScript,
  scriptIdOfPlace,
  type ScriptsKept,
  ScriptsNotMoved,
} from '../../../src/folder/scripts';
import { LauncherStore } from '../../../src/launcher/store';

// Everything here is in a temporary folder that goes when the tests are
// done: never a real Offlane folder or home. As it really is, as macOS's
// is reached through a link.
const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'folder-scripts-')));
after(() => rmSync(base, { recursive: true, force: true }));
let made = 0;
const uid = process.getuid?.() ?? 0;

/** A home with an Offlane folder in it, and Offlane's own scripts folder. */
function setUp() {
  const home = path.join(base, String((made += 1)), 'home');
  const root = path.join(home, 'Offlane');
  const support = path.join(root, 'support');
  const inFolder = path.join(support, 'scripts');
  const own = path.join(home, 'Library', 'Offlane', 'Scripts');
  mkdirSync(inFolder, { recursive: true, mode: 0o700 });
  mkdirSync(own, { recursive: true, mode: 0o700 });
  chmodSync(inFolder, 0o700);
  chmodSync(own, 0o700);
  return { home, root, inFolder, own };
}

const write = (folder: string, name: string, text: string, mode = 0o700) => {
  const file = path.join(folder, name);
  writeFileSync(file, text);
  chmodSync(file, mode);
  return file;
};

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describe('a script’s id comes from its place', () => {
  test('the same on a Mac with another user name, and wherever the folder is', () => {
    const here = scriptIdOfPlace('/Users/sam/Offlane/support/scripts/a.sh', {
      home: '/Users/sam',
      folder: '/Users/sam/Offlane',
    });
    const there = scriptIdOfPlace(
      '/Volumes/Work/Offlane/support/scripts/a.sh',
      { home: '/Users/alex', folder: '/Volumes/Work/Offlane' },
    );
    assert.equal(here, there);
    assert.match(here, /^[0-9a-f]{32}$/);
    // In the home folder, whatever the person is called.
    assert.equal(
      scriptIdOfPlace('/Users/sam/bin/a.sh', {
        home: '/Users/sam',
        folder: null,
      }),
      scriptIdOfPlace('/Users/alex/bin/a.sh', {
        home: '/Users/alex',
        folder: null,
      }),
    );
    // Another script, or the same name elsewhere, is another id.
    assert.notEqual(
      here,
      scriptIdOfPlace('/Users/sam/Offlane/support/scripts/b.sh', {
        home: '/Users/sam',
        folder: '/Users/sam/Offlane',
      }),
    );
    assert.notEqual(
      here,
      scriptIdOfPlace('/Users/sam/support/scripts/a.sh', {
        home: '/Users/sam',
        folder: null,
      }),
    );
  });

  test('names are the same however their accents were written', () => {
    const roots = { home: '/Users/sam', folder: null };
    assert.equal(
      scriptIdOfPlace('/Users/sam/bin/café.sh', roots),
      scriptIdOfPlace('/Users/sam/bin/café.sh', roots),
    );
  });

  test('the ids it may have had: a keyed hash of its path, and its place before a folder', () => {
    const file = '/Users/sam/Offlane/support/scripts/a.sh';
    const key = `${'k'.repeat(43)}=`;
    const ids = formerScriptIds(file, { key, home: '/Users/sam' });
    assert.deepEqual(ids, [
      scriptIdOfPlace(file, { home: '/Users/sam', folder: null }),
      createHmac('sha256', key).update(file).digest('hex').slice(0, 32),
    ]);
    assert.equal(
      formerScriptIds(file, { key: undefined, home: '/Users/sam' }).length,
      1,
    );
  });
});

describe('moving scripts into the Offlane folder', () => {
  test('each is written whole, then switched to, then taken out of the old folder', async () => {
    const { own, inFolder } = setUp();
    write(own, 'tidy.sh', '#!/bin/sh\necho tidy\n');
    write(own, 'helper.txt', 'notes\n', 0o600);
    let seen: readonly MovedScript[] = [];
    const { moved, left } = await moveScripts({
      from: own,
      to: inFolder,
      uid,
      removeFolder: true,
      switched: (each) => {
        seen = each;
        // Both copies are there while the launcher switches.
        assert.equal(existsSync(path.join(own, 'tidy.sh')), true);
        assert.equal(existsSync(path.join(inFolder, 'tidy.sh')), true);
      },
    });
    assert.equal(left, 0);
    assert.deepEqual(seen, moved);
    assert.deepEqual(
      moved.map(({ from, to, hash }) => [
        path.basename(from),
        path.basename(to),
        hash,
      ]),
      [
        ['helper.txt', 'helper.txt', sha('notes\n')],
        ['tidy.sh', 'tidy.sh', sha('#!/bin/sh\necho tidy\n')],
      ],
    );
    assert.equal(
      readFileSync(path.join(inFolder, 'tidy.sh'), 'utf8'),
      '#!/bin/sh\necho tidy\n',
    );
    // Its mark is kept; nothing more than the person had.
    assert.equal(statSync(path.join(inFolder, 'tidy.sh')).mode & 0o777, 0o700);
    assert.equal(
      statSync(path.join(inFolder, 'helper.txt')).mode & 0o777,
      0o600,
    );
    // The old folder went, as it was Offlane's own and is empty.
    assert.equal(existsSync(own), false);
  });

  test('never over a file that is there: the next free name instead', async () => {
    const { own, inFolder } = setUp();
    write(own, 'tidy.sh', 'old one\n');
    write(inFolder, 'tidy.sh', 'already here\n');
    write(inFolder, 'tidy-2.sh', 'also here\n');
    const { moved } = await moveScripts({
      from: own,
      to: inFolder,
      uid,
      switched: () => {},
    });
    assert.equal(path.basename(moved[0]!.to), 'tidy-3.sh');
    assert.equal(
      readFileSync(path.join(inFolder, 'tidy.sh'), 'utf8'),
      'already here\n',
    );
    assert.equal(
      readFileSync(path.join(inFolder, 'tidy-3.sh'), 'utf8'),
      'old one\n',
    );
  });

  test('stopped before the old one was taken out, the next move finishes it with no second copy', async () => {
    const { own, inFolder } = setUp();
    write(own, 'tidy.sh', 'same\n');
    // As a move a stop cut short leaves it: in both places.
    write(inFolder, 'tidy.sh', 'same\n');
    const { moved } = await moveScripts({
      from: own,
      to: inFolder,
      uid,
      switched: () => {},
    });
    assert.equal(path.basename(moved[0]!.to), 'tidy.sh');
    assert.deepEqual(readdirSync(inFolder), ['tidy.sh']);
    assert.deepEqual(readdirSync(own), []);
  });

  test('if switching fails, what was written goes again and the old folder is untouched', async () => {
    const { own, inFolder } = setUp();
    write(own, 'a.sh', 'a\n');
    write(own, 'b.sh', 'b\n');
    write(inFolder, 'mine.sh', 'mine\n');
    await assert.rejects(
      moveScripts({
        from: own,
        to: inFolder,
        uid,
        switched: () => {
          throw new Error('no room');
        },
      }),
      (error: unknown) =>
        error instanceof ScriptsNotMoved &&
        !error.message.includes(own) &&
        /Nothing was changed/.test(error.message),
    );
    assert.deepEqual(readdirSync(inFolder), ['mine.sh']);
    assert.deepEqual(readdirSync(own).sort(), ['a.sh', 'b.sh']);
  });

  test('one changed in the old folder meanwhile is left there, as the newer copy', async () => {
    const { own, inFolder } = setUp();
    const file = write(own, 'a.sh', 'first\n');
    const { left } = await moveScripts({
      from: own,
      to: inFolder,
      uid,
      switched: () => writeFileSync(file, 'changed\n'),
    });
    assert.equal(left, 1);
    assert.equal(readFileSync(file, 'utf8'), 'changed\n');
    assert.equal(readFileSync(path.join(inFolder, 'a.sh'), 'utf8'), 'first\n');
  });

  test('links, folders, hidden files and files too large to be scripts are left', async () => {
    const { own, inFolder, home } = setUp();
    const outside = write(home, 'secret.txt', 'not a script\n', 0o600);
    symlinkSync(outside, path.join(own, 'link.sh'));
    mkdirSync(path.join(own, 'folder'));
    write(own, '.hidden.sh', 'hidden\n');
    writeFileSync(path.join(own, 'big.bin'), Buffer.alloc(1024 * 1024 + 1));
    write(own, 'ok.sh', 'ok\n');
    const { moved, left } = await moveScripts({
      from: own,
      to: inFolder,
      uid,
      removeFolder: true,
      switched: () => {},
    });
    assert.deepEqual(
      moved.map(({ to }) => path.basename(to)),
      ['ok.sh'],
    );
    assert.equal(left, 3);
    assert.deepEqual(readdirSync(inFolder), ['ok.sh']);
    // Not empty, so the old folder stays with what is left in it.
    assert.deepEqual(readdirSync(own).sort(), [
      '.hidden.sh',
      'big.bin',
      'folder',
      'link.sh',
    ]);
  });

  test('refused: a scripts folder others can change, or a link in its place', async () => {
    const { own, inFolder, home } = setUp();
    write(own, 'a.sh', 'a\n');
    chmodSync(inFolder, 0o777);
    await assert.rejects(
      moveScripts({ from: own, to: inFolder, uid, switched: () => {} }),
      /Others can change/,
    );
    rmSync(inFolder, { recursive: true });
    const elsewhere = path.join(home, 'elsewhere');
    mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, inFolder);
    await assert.rejects(
      moveScripts({ from: own, to: inFolder, uid, switched: () => {} }),
      /isn’t a folder/,
    );
    assert.deepEqual(readdirSync(elsewhere), []);
    assert.deepEqual(readdirSync(own), ['a.sh']);
  });

  test('what a stop left of a move under way is cleared away, and never listed', async () => {
    const { own, inFolder } = setUp();
    write(inFolder, '.offlane-moving-1234', 'half of a scri', 0o600);
    write(inFolder, '.mine', 'the person’s own hidden file\n', 0o600);
    write(own, 'a.sh', 'a\n');
    await moveScripts({ from: own, to: inFolder, uid, switched: () => {} });
    assert.deepEqual(readdirSync(inFolder).sort(), ['.mine', 'a.sh']);
  });

  test('a scripts folder that isn’t there is made, the person’s alone', async () => {
    const { own, inFolder } = setUp();
    rmSync(inFolder, { recursive: true });
    write(own, 'a.sh', 'a\n');
    await moveScripts({ from: own, to: inFolder, uid, switched: () => {} });
    assert.equal(statSync(inFolder).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(inFolder), ['a.sh']);
  });

  test('a folder that isn’t there has nothing to move, and is switched from all the same', async () => {
    const { home, inFolder } = setUp();
    let switched = false;
    const { moved } = await moveScripts({
      from: path.join(home, 'gone'),
      to: inFolder,
      uid,
      switched: () => {
        switched = true;
      },
    });
    assert.deepEqual(moved, []);
    assert.equal(switched, true);
  });

  test('many at once', async () => {
    const { own, inFolder } = setUp();
    for (let index = 0; index < 500; index += 1) {
      write(own, `s${index}.sh`, `echo ${index}\n`);
    }
    const { moved, left } = await moveScripts({
      from: own,
      to: inFolder,
      uid,
      removeFolder: true,
      switched: () => {},
    });
    assert.equal(moved.length, 500);
    assert.equal(left, 0);
    assert.equal(readdirSync(inFolder).length, 500);
    assert.equal(existsSync(own), false);
  });
});

/** What the launcher keeps of scripts, in memory. */
function keptFake(folder: string | null, key?: string) {
  const state = {
    folder,
    approvals: new Map<string, string>(),
    renamed: [] as [string, string][],
    used: 0,
  };
  const kept: ScriptsKept = {
    folder: () => state.folder,
    approval: (file) => state.approvals.get(file),
    formerKey: () => key,
    use: (next, approvals) => {
      state.used += 1;
      state.folder = next;
      state.approvals = new Map(approvals);
    },
    rename: (renamed) => {
      state.renamed.push(...renamed);
    },
  };
  return { state, kept };
}

describe('the scripts folder as an Offlane folder comes into use', () => {
  test('Offlane’s own folder is moved in once, with approvals and what was learnt', async () => {
    const { home, root, own, inFolder } = setUp();
    const key = `${'k'.repeat(43)}=`;
    const file = write(own, 'tidy.sh', 'tidy\n');
    write(own, 'other.sh', 'other\n');
    const { state, kept } = keptFake(own, key);
    state.approvals.set(file, sha('tidy\n'));
    // An approval of what isn't there now doesn't follow.
    state.approvals.set(path.join(own, 'other.sh'), sha('before\n'));
    let synced = 0;
    const scripts = new FolderScripts({
      offlaneFolder: () => root,
      own,
      home,
      kept,
      sync: async () => {
        synced += 1;
      },
    });
    await scripts.adopt();
    assert.equal(state.folder, inFolder);
    const moved = path.join(inFolder, 'tidy.sh');
    assert.deepEqual([...state.approvals], [[moved, sha('tidy\n')]]);
    assert.equal(synced, 1);
    // Its alias, hotkey and ranking go from each id it had to its new one.
    const now = scriptIdOfPlace(moved, { home, folder: root });
    const renamed = new Map(state.renamed);
    const keyed = createHmac('sha256', key).update(file).digest('hex');
    assert.equal(renamed.get(`script:${keyed.slice(0, 32)}`), `script:${now}`);
    assert.equal(
      renamed.get(`script:${scriptIdOfPlace(file, { home, folder: root })}`),
      `script:${now}`,
    );
    assert.equal(existsSync(own), false);
    // Once: nothing is left to move.
    state.used = 0;
    await scripts.adopt();
    assert.equal(state.used, 0);
    assert.equal(synced, 2);
    assert.equal(scripts.offered(), false);
  });

  test('off, its scripts are moved and it stays off; turned on, the Offlane folder’s is used', async () => {
    const { home, root, own, inFolder } = setUp();
    write(own, 'tidy.sh', 'tidy\n');
    const { state, kept } = keptFake(null);
    const scripts = new FolderScripts({
      offlaneFolder: () => root,
      own,
      home,
      kept,
      sync: async () => {},
    });
    await scripts.adopt();
    assert.equal(state.folder, null);
    assert.deepEqual(readdirSync(inFolder), ['tidy.sh']);
    assert.equal(scripts.defaultFolder(), inFolder);
  });

  test('with no Offlane folder, nothing moves and Offlane’s own stays the default', async () => {
    const { home, own } = setUp();
    write(own, 'tidy.sh', 'tidy\n');
    const { state, kept } = keptFake(own);
    const scripts = new FolderScripts({
      offlaneFolder: () => null,
      own,
      home,
      kept,
      sync: async () => {},
    });
    await scripts.adopt();
    assert.equal(state.folder, own);
    assert.deepEqual(readdirSync(own), ['tidy.sh']);
    assert.equal(scripts.defaultFolder(), own);
    assert.equal(scripts.offered(), false);
    await assert.rejects(scripts.moveOffered(), ScriptsNotMoved);
  });

  test('a folder the person chose is left, and moving it is offered', async () => {
    const { home, root, own, inFolder } = setUp();
    const mine = path.join(home, 'bin');
    mkdirSync(mine, { mode: 0o700 });
    const text = '#!/bin/sh\n# @offlane.title Deploy\necho deploy\n';
    const file = write(mine, 'deploy.sh', text);
    write(mine, 'notes.txt', 'my own notes\n', 0o600);
    const { state, kept } = keptFake(mine);
    state.approvals.set(file, sha(text));
    const scripts = new FolderScripts({
      offlaneFolder: () => root,
      own,
      home,
      kept,
      sync: async () => {},
    });
    await scripts.adopt();
    assert.equal(state.folder, mine);
    assert.deepEqual(readdirSync(mine).sort(), ['deploy.sh', 'notes.txt']);
    assert.equal(scripts.offered(), true);
    await scripts.moveOffered();
    assert.equal(state.folder, inFolder);
    assert.deepEqual(readdirSync(inFolder), ['deploy.sh']);
    // Their folder stays, with what isn't a script command in it.
    assert.deepEqual(readdirSync(mine), ['notes.txt']);
    assert.deepEqual(
      [...state.approvals],
      [[path.join(inFolder, 'deploy.sh'), sha(text)]],
    );
    assert.equal(scripts.offered(), false);
  });

  test('a move that fails is said once, without a path, and read as before', async () => {
    const { home, root, own, inFolder } = setUp();
    write(own, 'tidy.sh', 'tidy\n');
    chmodSync(inFolder, 0o777);
    const lines: string[] = [];
    const { state, kept } = keptFake(own);
    let synced = 0;
    const scripts = new FolderScripts({
      offlaneFolder: () => root,
      own,
      home,
      kept,
      sync: async () => {
        synced += 1;
      },
      log: (line) => lines.push(line),
    });
    await scripts.adopt();
    assert.equal(state.folder, own);
    assert.equal(synced, 1);
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.includes(base), false);
    assert.deepEqual(readdirSync(own), ['tidy.sh']);
  });

  test('scripts listed under ids they had before are given their new ones', async () => {
    const { home, own } = setUp();
    const key = `${'k'.repeat(43)}=`;
    const { state, kept } = keptFake(own, key);
    const scripts = new FolderScripts({
      offlaneFolder: () => null,
      own,
      home,
      kept,
      sync: async () => {},
    });
    const file = path.join(own, 'tidy.sh');
    const id = scriptIdOfPlace(file, { home, folder: null });
    await scripts.carry([{ id, file }]);
    const keyed = createHmac('sha256', key).update(file).digest('hex');
    assert.deepEqual(
      new Map(state.renamed).get(`script:${keyed.slice(0, 32)}`),
      `script:${id}`,
    );
    // With no key, and the place unchanged, nothing is renamed.
    const plain = keptFake(own);
    await new FolderScripts({
      offlaneFolder: () => null,
      own,
      home,
      kept: plain.kept,
      sync: async () => {},
    }).carry([{ id, file }]);
    assert.deepEqual(plain.state.renamed, []);
  });

  test('one left in Offlane’s own folder, moved later, keeps the approvals of those in use', async () => {
    const { home, root, own, inFolder } = setUp();
    const inUse = write(inFolder, 'deploy.sh', 'deploy\n');
    write(own, 'tidy.sh', 'tidy\n');
    const { state, kept } = keptFake(inFolder);
    state.approvals.set(inUse, sha('deploy\n'));
    const scripts = new FolderScripts({
      offlaneFolder: () => root,
      own,
      home,
      kept,
      sync: async () => {},
    });
    await scripts.adopt();
    assert.deepEqual(readdirSync(inFolder).sort(), ['deploy.sh', 'tidy.sh']);
    assert.equal(state.folder, inFolder);
    // The one in use was approved, and still is: nothing switched.
    assert.equal(state.approvals.get(inUse), sha('deploy\n'));
  });

  test('a folder the person chooses during a move is kept, and nothing is moved', async () => {
    const { home, root, own, inFolder } = setUp();
    write(own, 'tidy.sh', 'tidy\n');
    const mine = path.join(home, 'bin');
    const { state, kept } = keptFake(own);
    let asked = 0;
    const scripts = new FolderScripts({
      offlaneFolder: () => root,
      own,
      home,
      kept: {
        ...kept,
        // The person chooses their own folder as the scripts are written:
        // after the move was decided on and begun.
        folder: () => {
          asked += 1;
          if (asked > 2) state.folder = mine;
          return state.folder;
        },
      },
      sync: async () => {},
    });
    await scripts.adopt();
    assert.equal(state.folder, mine);
    assert.equal(state.used, 0);
    assert.deepEqual(readdirSync(inFolder), []);
    assert.deepEqual(readdirSync(own), ['tidy.sh']);
  });

  test('its folders must be given', () => {
    const { kept } = keptFake(null);
    assert.throws(
      () =>
        new FolderScripts({
          offlaneFolder: () => null,
          own: '',
          home: '/Users/sam',
          kept,
          sync: async () => {},
        }),
      /must be given/,
    );
  });
});

describe('what the launcher keeps follows a script', () => {
  test('its ranking, alias and pin, written at once', () => {
    const file = path.join(base, 'launcher.json');
    const store = new LauncherStore(file, () => 1_000);
    const before = `script:${'a'.repeat(32)}`;
    const now = `script:${'b'.repeat(32)}`;
    store.recordUse(before, 'tid');
    store.saveBinding(before, { alias: 'td' });
    store.savePins(
      { items: [before], actions: {} },
      { items: [], actions: [] },
    );
    assert.equal(store.renameItems(new Map([[before, now]])), true);
    assert.deepEqual(store.bindings(), { [now]: { alias: 'td' } });
    assert.deepEqual(store.pins().items, [now]);
    assert.deepEqual(Object.keys(store.learnt().frecency), [now]);
    // Where its row for what was typed is ordered or hidden follows too.
    const fallback = `fallback:script:${'a'.repeat(32)}`;
    const fallbackNow = `fallback:script:${'b'.repeat(32)}`;
    store.setSettings({
      noMatchRows: { order: [fallback], hidden: [fallback] },
    });
    assert.equal(store.renameItems(new Map([[fallback, fallbackNow]])), true);
    assert.deepEqual(store.getSettings().noMatchRows, {
      order: [fallbackNow],
      hidden: [fallbackNow],
    });
    // Nothing more to rename: nothing written.
    assert.equal(store.renameItems(new Map([[before, now]])), false);
    store.flush();
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(saved.bindings, { [now]: { alias: 'td' } });
  });
});
