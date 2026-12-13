// Projects: what one is, read back as untrusted, what is missing from one
// on this Mac, and how the core keeps them sealed beside the launcher's
// database, in backups too.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { backupParts, readBackup } from '../../../shared/launcher/backup';
import {
  missingLines,
  offDisplay,
  opensAsProgram,
  portableProject,
  projectUrl,
  readProject,
} from '../../../shared/projects/read';
import {
  isProjectId,
  MAX_PROJECTS,
  projectIdOfItem,
  projectItemId,
} from '../../../shared/projects/types';
import { LauncherDatabase } from '../../../src/launcher/database';
import {
  DB_PATHS,
  type KeySealer,
  PROJECTS_FILE,
} from '../../../src/launcher/db';
import { FileFinder } from '../../../src/launcher/fileFinder';
import { ProjectStore } from '../../../src/projects/store';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'projects-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => {
  const dir = path.join(root, String((dirs += 1)));
  mkdirSync(dir, { recursive: true });
  return dir;
};

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

const ID = 'a'.repeat(32);

const whole = {
  v: 1,
  id: ID,
  name: 'Book Launch',
  colour: 'teal',
  apps: [
    {
      bundleId: 'com.apple.Pages',
      name: 'Pages',
      path: '/Applications/Pages.app',
    },
  ],
  files: [
    { path: '/Users/a/Book/Draft.pages', folder: false, dev: '1', ino: '2' },
  ],
  links: [{ url: 'https://example.com/launch', title: 'Launch plan' }],
  windows: [
    {
      bundleId: 'com.apple.Pages',
      title: 'Draft',
      frame: { x: 0, y: 0, width: 800, height: 600 },
    },
  ],
  workList: 'Writing',
  notes: { path: '/Users/a/Notes/Book.md', folder: false, dev: '1', ino: '3' },
  recipes: ['b'.repeat(32)],
};

describe('what a project is', () => {
  test('a whole one reads as it was kept', () => {
    const read = readProject(whole);
    assert.ok(read.ok);
    assert.equal(read.project.name, 'Book Launch');
    assert.equal(read.project.colour, 'teal');
    assert.equal(read.project.apps.length, 1);
    assert.equal(read.project.notes?.path, '/Users/a/Notes/Book.md');
  });

  test('every part is optional: one kept before a part existed reads with it empty', () => {
    const read = readProject({ id: ID, name: 'Just a Name' });
    assert.ok(read.ok);
    assert.deepEqual(read.project.apps, []);
    assert.deepEqual(read.project.files, []);
    assert.deepEqual(read.project.links, []);
    assert.deepEqual(read.project.windows, []);
    assert.deepEqual(read.project.recipes, []);
    assert.equal(read.project.colour, 'grey');
    assert.equal(read.project.workList, undefined);
  });

  test('one of a later version is said to be, not read', () => {
    assert.deepEqual(readProject({ ...whole, v: 2 }), {
      ok: false,
      later: true,
    });
    assert.deepEqual(readProject({ ...whole, v: 0 }), {
      ok: false,
      later: false,
    });
  });

  test('links are http or https only', () => {
    assert.equal(projectUrl('https://example.com/a'), 'https://example.com/a');
    assert.equal(projectUrl('http://example.com/'), 'http://example.com/');
    for (const bad of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'offlane://run/command:shelve-everything',
      'ftp://example.com',
      '/Applications/Calculator.app',
    ]) {
      assert.equal(projectUrl(bad), null, bad);
    }
    const read = readProject({
      ...whole,
      links: [
        { url: 'file:///Users/a/secret.txt', title: 'x' },
        { url: 'https://example.com/ok', title: 'ok' },
      ],
    });
    assert.ok(read.ok);
    assert.deepEqual(
      read.project.links.map(({ url }) => url),
      ['https://example.com/ok'],
    );
  });

  test('misshapen parts are left out, and the rest kept', () => {
    const read = readProject({
      ...whole,
      colour: 'chartreuse',
      apps: [
        { bundleId: 'bad id!', name: 'X', path: '/Applications/X.app' },
        { bundleId: 'com.x', name: 'X', path: '/Applications/../X.app' },
        { bundleId: 'com.y', name: '', path: '/Applications/Why.app' },
        { bundleId: 'com.y', name: 'Again', path: '/Applications/Why.app' },
      ],
      files: [
        { path: 'relative/path' },
        { path: '/a/../b' },
        { path: '/ok.txt', dev: 'x', ino: '1' },
      ],
      notes: { path: '/Users/a/Notes/Book.txt' },
      recipes: ['nope', 'c'.repeat(32)],
    });
    assert.ok(read.ok);
    assert.equal(read.project.colour, 'grey');
    assert.deepEqual(read.project.apps, [
      { bundleId: 'com.y', name: 'Why', path: '/Applications/Why.app' },
    ]);
    // A file whose disk numbers aren't sound is kept by its path, to be
    // learnt again.
    assert.deepEqual(read.project.files, [
      { path: '/ok.txt', folder: false, dev: '', ino: '' },
    ]);
    assert.equal(read.project.notes, undefined);
    assert.deepEqual(read.project.recipes, ['c'.repeat(32)]);
  });

  test('a file that would run something as it opens is never kept', () => {
    const read = readProject({
      ...whole,
      files: [
        { path: '/Users/a/Downloads/setup.command' },
        { path: '/Users/a/Downloads/Install.pkg' },
        { path: '/Users/a/bin/tool' },
        { path: '/Applications/Calculator.app', folder: true },
        { path: '/Users/a/Link.webloc' },
        { path: '/Users/a/Book', folder: true },
        { path: '/Users/a/Book/Draft.pages' },
      ],
    });
    assert.ok(read.ok);
    assert.deepEqual(
      read.project.files.map(({ path: where }) => where),
      ['/Users/a/Book', '/Users/a/Book/Draft.pages'],
    );
    assert.equal(opensAsProgram('/x/run.SH', false), true);
    assert.equal(opensAsProgram('/x/Notes', true), false);
  });

  test('a name or an id that isn’t sound is no project', () => {
    for (const bad of [
      { ...whole, id: 'short' },
      { ...whole, name: '' },
      { ...whole, name: ' Padded ' },
      { ...whole, name: 'Two\nLines' },
      { ...whole, name: 'x'.repeat(61) },
      null,
      [],
      'text',
    ]) {
      assert.equal(readProject(bad).ok, false);
    }
  });

  test('item ids name a project and nothing else', () => {
    assert.equal(projectIdOfItem(projectItemId(ID)), ID);
    assert.equal(projectIdOfItem('project:../x'), null);
    assert.equal(projectIdOfItem(`recipe:${ID}`), null);
    assert.ok(isProjectId(ID));
  });

  test('what goes to another Mac carries no disk numbers or bookmarks', () => {
    const read = readProject({
      ...whole,
      files: [
        { path: '/a.txt', folder: false, dev: '1', ino: '2', bookmark: 'YWJj' },
      ],
    });
    assert.ok(read.ok);
    assert.deepEqual(portableProject(read.project).files, [
      { path: '/a.txt', folder: false, dev: '', ino: '' },
    ]);
  });
});

describe('what is missing on this Mac', () => {
  const display = {
    id: 1,
    frame: { x: 0, y: 0, width: 1512, height: 982 },
    visible: { x: 0, y: 32, width: 1512, height: 950 },
  };

  test('a missing app, file and display are each said plainly', () => {
    assert.deepEqual(
      missingLines({
        apps: [
          { bundleId: 'com.x', name: 'Pages', path: '/Applications/Pages.app' },
        ],
        files: [
          { path: '/Users/a/Draft.pages', folder: false, dev: '', ino: '' },
        ],
        offDisplay: 2,
      }),
      [
        'Pages isn’t installed',
        'Draft.pages can’t be found',
        '2 windows were on a display that isn’t connected, so they go on the nearest one',
      ],
    );
    assert.deepEqual(missingLines({ apps: [], files: [], offDisplay: 0 }), []);
  });

  test('a window on a display no longer connected is found out', () => {
    assert.equal(
      offDisplay({ x: 10, y: 10, width: 100, height: 100 }, [display]),
      false,
    );
    assert.equal(
      offDisplay({ x: 2000, y: 0, width: 800, height: 600 }, [display]),
      true,
    );
    assert.equal(offDisplay({ x: 0, y: 0, width: 10, height: 10 }, []), true);
  });

  test('a project’s file is found again after it was moved', async () => {
    const dir = newDir();
    const first = path.join(dir, 'Draft.md');
    writeFileSync(first, 'words');
    const finder = new FileFinder({ native: () => null });
    const info = statSync(first, { bigint: true });
    const kept = {
      path: first,
      folder: false,
      dev: info.dev.toString(),
      ino: info.ino.toString(),
      app: 'com.apple.TextEdit',
    };
    const moved = path.join(dir, 'Draft, final.md');
    renameSync(first, moved);
    const found = await finder.find(kept);
    assert.equal(found?.path, moved);
    assert.equal(found?.app, 'com.apple.TextEdit');
    rmSync(moved);
    assert.equal(await finder.find(kept), null);
  });
});

describe('the projects kept', () => {
  const setUp = () => {
    const dir = path.join(newDir(), 'launcher');
    const database = new LauncherDatabase({ dir, sealer });
    let ids = 0;
    const store = new ProjectStore({
      dir,
      database,
      newId: () => String((ids += 1)).padStart(32, '0'),
    });
    return { dir, database, store };
  };

  test('saved, listed by name, changed and deleted', async () => {
    const { store } = setUp();
    const made = await store.save({ name: 'Zebra' });
    await store.save({ name: 'Apple', links: [{ url: 'https://a.example/' }] });
    assert.deepEqual(
      (await store.list()).map(({ name }) => name),
      ['Apple', 'Zebra'],
    );
    await store.save({ ...made, colour: 'red' });
    assert.equal((await store.get(made.id)).colour, 'red');
    await store.remove(made.id);
    await assert.rejects(store.get(made.id), /isn’t there any more/);
    await assert.rejects(store.remove(made.id), /isn’t there any more/);
  });

  test('refuses what isn’t sound, saying why', async () => {
    const { store } = setUp();
    await store.save({ name: 'Taken' });
    await assert.rejects(
      store.save({ name: 'taken' }),
      /with that name already/,
    );
    await assert.rejects(store.save({ name: '' }), /Give it a name/);
    await assert.rejects(store.save('text'), /isn’t a project/);
    await assert.rejects(
      store.save({ id: 'f'.repeat(32), name: 'Gone' }),
      /isn’t there any more/,
    );
  });

  test('no more than the most kept', async () => {
    const { store } = setUp();
    for (let n = 0; n < MAX_PROJECTS; n += 1)
      await store.save({ name: `P${n}` });
    await assert.rejects(store.save({ name: 'One More' }), /at most/);
  });

  test('nothing of a project is plain on disk, and the file is the owner’s alone', async () => {
    const { dir, store } = setUp();
    await store.save({
      name: 'Secret Plan',
      links: [{ url: 'https://plan.example/' }],
    });
    const file = path.join(dir, PROJECTS_FILE);
    const text = readFileSync(file).toString('latin1');
    assert.ok(!text.includes('Secret Plan'));
    assert.ok(!text.includes('plan.example'));
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  test('erased with the database: the file goes too', async () => {
    const { dir, database, store } = setUp();
    let told = 0;
    store.onChange(() => (told += 1));
    await store.save({ name: 'Gone Soon' });
    assert.ok(DB_PATHS.includes(PROJECTS_FILE));
    await database.erase();
    assert.equal(existsSync(path.join(dir, PROJECTS_FILE)), false);
    assert.deepEqual(await store.list(), []);
    assert.ok(told >= 2);
  });

  test('one of a later version is kept untouched, and never offered', async () => {
    const { dir, database, store } = setUp();
    await store.save({ name: 'Now' });
    // Written as a later core would have, beside one of this version.
    const db = await database.open('test', { create: false });
    assert.ok(db);
    const later = { v: 2, id: 'e'.repeat(32), name: 'Later', more: [1, 2] };
    const sealedNow = db.unseal(readFileSync(path.join(dir, PROJECTS_FILE)));
    const kept = JSON.parse(sealedNow.toString());
    kept.projects.push(later);
    writeFileSync(path.join(dir, PROJECTS_FILE), db.seal(JSON.stringify(kept)));
    database.release('test');
    assert.deepEqual(
      (await store.list()).map(({ name }) => name),
      ['Now'],
    );
    await store.save({ name: 'Another' });
    const db2 = await database.open('test', { create: false });
    assert.ok(db2);
    const after = JSON.parse(
      db2.unseal(readFileSync(path.join(dir, PROJECTS_FILE))).toString(),
    );
    database.release('test');
    assert.deepEqual(after.projects.at(-1), later);
  });

  test('a file that can’t be read with the key there is now is let go', async () => {
    const { dir, store } = setUp();
    await store.save({ name: 'Here' });
    writeFileSync(path.join(dir, PROJECTS_FILE), 'not sealed');
    assert.deepEqual(await store.list(), []);
    assert.equal(existsSync(path.join(dir, PROJECTS_FILE)), false);
  });

  test('browsers are read only once allowed, and only real ones', async () => {
    const { store } = setUp();
    assert.deepEqual(await store.browsers(), []);
    assert.deepEqual(await store.allowBrowser('com.apple.Safari', true), [
      'com.apple.Safari',
    ]);
    await assert.rejects(
      store.allowBrowser('com.evil.app', true),
      /isn’t a browser/,
    );
    assert.deepEqual(await store.allowBrowser('com.apple.Safari', false), []);
  });

  test('in a backup, and restored from one', async () => {
    const { store } = setUp();
    const mine = await store.save({
      name: 'Mine',
      files: [{ path: '/a/b.txt', dev: '5', ino: '6' }],
    });
    const all = await store.all();
    assert.equal(all[0].files[0].dev, '');
    const contents = readBackup({ v: 1, projects: all });
    assert.ok(contents);
    assert.equal(contents.projects?.length, 1);
    assert.deepEqual(
      backupParts(
        {
          frecency: {},
          affinity: {},
          kindAffinity: {},
          calcHistory: [],
          quicklinks: [],
          bindings: {},
          pins: { items: [], actions: {} },
          hidden: { items: [], actions: [] },
        },
        contents,
        0,
      ),
      [{ part: 'projects', label: 'Projects', count: 1 }],
    );
    // Restored elsewhere: added; here again: the same.
    const { store: other } = setUp();
    assert.equal((await other.restore(all, 'keep')).added, 1);
    assert.equal((await store.restore(all, 'keep')).same, 1);
    const changed = [{ ...all[0], colour: 'pink' }];
    assert.equal((await store.restore(changed, 'keep')).kept, 1);
    assert.equal((await store.restore(changed, 'replace')).replaced, 1);
    assert.equal((await store.get(mine.id)).colour, 'pink');
    const bad = await store.restore(
      [
        { v: 1, id: 'nope', name: 'X' },
        { id: 'd'.repeat(32), name: 'mine' },
      ],
      'replace',
    );
    assert.equal(bad.refused, 2);
  });
});
