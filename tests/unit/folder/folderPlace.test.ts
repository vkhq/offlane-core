// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder as a place on a real disk: looking at a picked folder,
// making the layout, checking it, putting back what it lost, and finding it
// after it was renamed or moved. Everything happens in a temporary folder
// whose path is given to each call; no test can reach a real Offlane folder.

import assert from 'node:assert/strict';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { FolderError, realSteps } from '../../../src/folder/disk';
import {
  checkFolder,
  examinePick,
  findFolder,
  type FolderCheck,
  makeFolder,
  markFolder,
  type PickContext,
  repairFolder,
} from '../../../src/folder/place';
import { README } from '../../../shared/folder/layout';

const ID = '0b9c3a52-8f1e-4c4e-9a43-2f6d1c0e7b11';
const OTHER_ID = '7d1e0c55-0000-4a4a-8b8b-123456789abc';

let base: string;
let home: string;
let context: PickContext;

beforeEach(async () => {
  // Through realpath, as the temporary folder is reached by a link on a Mac.
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-place-')));
  home = path.join(base, 'home');
  await mkdir(home);
  context = {
    places: {
      home,
      system: [path.join(base, 'system')],
      appData: [path.join(home, 'app-data')],
      cloud: [],
      asks: [path.join(home, 'Documents')],
    },
    uid: process.getuid?.() ?? 0,
    // Tests may run as an administrator, who may write anywhere.
    writable: async () => true,
  };
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const make = (root: string, id = ID) =>
  makeFolder(root, {
    writtenBy: '1.49.0',
    id,
    now: () => Date.UTC(2026, 11, 13),
  });

const faultOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof FolderError, String(error));
    return error.fault;
  }
  assert.fail('expected a refusal');
};

describe('a picked folder', () => {
  test('still to be made, or empty: made there, at its real path', async () => {
    assert.deepEqual(await examinePick(path.join(home, 'Offlane'), context), {
      use: 'make',
      path: path.join(home, 'Offlane'),
      notes: [],
    });
    const empty = path.join(home, 'Empty');
    await mkdir(empty);
    await writeFile(path.join(empty, '.DS_Store'), '');
    assert.equal((await examinePick(empty, context)).use, 'make');
    // Reached through a link above it: judged, and given, as it really is.
    await symlink(home, path.join(base, 'alias'));
    assert.deepEqual(
      await examinePick(path.join(base, 'alias', 'Empty'), context),
      {
        use: 'make',
        path: empty,
        notes: [],
      },
    );
  });

  test('with things in it: one is offered inside it, and theirs never taken over', async () => {
    const work = path.join(home, 'Work');
    await mkdir(path.join(work, 'support'), { recursive: true });
    assert.deepEqual(await examinePick(work, context), {
      use: 'inside',
      path: path.join(work, 'Offlane'),
      notes: [],
    });
    await make(path.join(work, 'Offlane'));
    assert.deepEqual(await examinePick(work, context), {
      use: 'inside',
      path: path.join(work, 'Offlane 2'),
      found: path.join(work, 'Offlane'),
      notes: [],
    });
  });

  test('in a folder with more names than are read, a taken name is never offered', async () => {
    const work = path.join(home, 'Full');
    await mkdir(path.join(work, 'Offlane'), { recursive: true });
    await writeFile(path.join(work, 'Offlane', 'theirs.txt'), 'theirs');
    for (let at = 0; at < 10_000; at += 1) {
      await writeFile(path.join(work, `file-${at}.txt`), '');
    }
    const verdict = await examinePick(work, context);
    assert.equal(verdict.use, 'inside');
    assert.equal(
      verdict.use === 'inside' && verdict.path,
      path.join(work, 'Offlane 2'),
    );
  });

  test('an Offlane folder is opened; anything inside one is refused', async () => {
    const root = path.join(home, 'Offlane');
    await make(root);
    assert.equal((await examinePick(root, context)).use, 'open');
    for (const inside of [
      path.join(root, 'data'),
      path.join(root, 'data', 'new'),
      path.join(root, 'support', 'scripts'),
    ]) {
      assert.deepEqual(await examinePick(inside, context), {
        use: 'refused',
        refusal: 'inside-offlane',
      });
    }
  });

  test('the refusals a disk can show', async () => {
    const refusal = async (picked: string, more: Partial<PickContext> = {}) => {
      const verdict = await examinePick(picked, { ...context, ...more });
      return verdict.use === 'refused' ? verdict.refusal : verdict.use;
    };
    await writeFile(path.join(home, 'file.txt'), 'x');
    await mkdir(path.join(home, 'real'));
    await symlink(path.join(home, 'real'), path.join(home, 'link'));
    await mkdir(path.join(base, 'system', 'x'), { recursive: true });
    assert.equal(await refusal(home), 'home');
    assert.equal(await refusal(path.join(home, 'file.txt')), 'not-folder');
    assert.equal(await refusal(path.join(home, 'link')), 'link');
    assert.equal(
      await refusal(path.join(home, 'gone', 'Offlane')),
      'no-parent',
    );
    assert.equal(await refusal(path.join(base, 'system', 'x')), 'system');
    assert.equal(await refusal(path.join(home, 'app-data', 'x')), 'app-data');
    assert.equal(await refusal(path.join(home, '.hidden')), 'hidden');
    assert.equal(await refusal('relative/Offlane'), 'not-absolute');
    assert.equal(
      await refusal(path.join(home, 'real'), { writable: async () => false }),
      'unwritable',
    );
    assert.equal(
      await refusal(path.join(home, 'real'), { uid: context.uid + 1 }),
      'other-user',
    );
    assert.equal(
      await refusal(path.join(base, 'someone', 'Offlane'), {
        places: { ...context.places, home: path.join(base, 'me') },
      }),
      'other-user',
    );
  });

  test('where macOS asks, with its note', async () => {
    await mkdir(path.join(home, 'Documents'));
    assert.deepEqual(
      await examinePick(path.join(home, 'Documents', 'Offlane'), context),
      {
        use: 'make',
        path: path.join(home, 'Documents', 'Offlane'),
        notes: ['asks'],
      },
    );
  });
});

describe('making a folder', () => {
  test('the layout, with its own files', async () => {
    const root = path.join(home, 'Offlane');
    assert.deepEqual(await make(root), { id: ID });
    assert.deepEqual((await readdir(root)).sort(), ['data', 'support']);
    assert.deepEqual((await readdir(path.join(root, 'support'))).sort(), [
      'README.txt',
      'folder.json',
      'scripts',
      'version.json',
    ]);
    const version = JSON.parse(
      await readFile(path.join(root, 'support', 'version.json'), 'utf8'),
    );
    assert.deepEqual(version, {
      version: 1,
      needs: 1,
      writtenBy: '1.49.0',
      migrated: [],
    });
    const own = JSON.parse(
      await readFile(path.join(root, 'support', 'folder.json'), 'utf8'),
    );
    assert.deepEqual(own, { id: ID, made: '2026-12-13T00:00:00.000Z' });
    assert.equal(
      await readFile(path.join(root, 'support', 'README.txt'), 'utf8'),
      README,
    );
    // Every folder made is open to this user only, and every file too.
    const modeOf = async (...names: string[]) =>
      (await lstat(path.join(root, ...names))).mode & 0o777;
    for (const folder of [[], ['support'], ['support', 'scripts'], ['data']]) {
      assert.equal(await modeOf(...folder), 0o700, folder.join('/'));
    }
    for (const file of ['README.txt', 'version.json', 'folder.json']) {
      assert.equal(await modeOf('support', file), 0o600, file);
    }
    const check = await checkFolder(root);
    assert.deepEqual(check, {
      state: 'ready',
      id: ID,
      version,
      problems: [],
    });
  });

  test('a random id when none is given', async () => {
    const { id } = await makeFolder(path.join(home, 'Offlane'), {
      writtenBy: '1.49.0',
    });
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-/);
  });

  test('a folder with anything in it is never taken over', async () => {
    for (const name of ['data', 'support', 'notes.txt']) {
      const root = path.join(home, `Has-${name}`);
      await mkdir(root);
      await writeFile(path.join(root, name), 'theirs');
      assert.equal(await faultOf(make(root)), 'not-empty');
      assert.deepEqual(await readdir(root), [name]);
      assert.equal(await readFile(path.join(root, name), 'utf8'), 'theirs');
    }
  });

  test('a link, or a file, in the folder’s place is refused', async () => {
    await mkdir(path.join(home, 'real'));
    await symlink(path.join(home, 'real'), path.join(home, 'link'));
    assert.equal(await faultOf(make(path.join(home, 'link'))), 'link');
    assert.deepEqual(await readdir(path.join(home, 'real')), []);
    await writeFile(path.join(home, 'file'), 'x');
    assert.equal(await faultOf(make(path.join(home, 'file'))), 'not-folder');
    assert.equal(
      await faultOf(make(path.join(home, 'gone', 'Offlane'))),
      'away',
    );
  });

  test('stopped at each write: no Offlane folder, nothing left, and the next try works', async () => {
    // A folder the person made stays, empty, after a failed try.
    const theirs = path.join(home, 'Theirs');
    await mkdir(theirs);
    const full = {
      ...realSteps,
      writeAll: async () => {
        throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      },
    };
    assert.equal(
      await faultOf(makeFolder(theirs, { writtenBy: '1.49.0', steps: full })),
      'full',
    );
    assert.deepEqual(await readdir(theirs), []);
    await rm(theirs, { recursive: true });
    const root = path.join(home, 'Offlane');
    for (let stopAt = 1; stopAt <= 4; stopAt += 1) {
      let writes = 0;
      const steps = {
        ...realSteps,
        writeAll: async (
          handle: import('node:fs/promises').FileHandle,
          bytes: Uint8Array,
        ) => {
          writes += 1;
          if (writes === stopAt) {
            throw Object.assign(new Error('full'), { code: 'ENOSPC' });
          }
          await realSteps.writeAll(handle, bytes);
        },
        rename: async (from: string, to: string) => {
          if (stopAt === 4) {
            throw Object.assign(new Error('gone'), { code: 'EIO' });
          }
          await realSteps.rename(from, to);
        },
      };
      const fault = await faultOf(
        makeFolder(root, { writtenBy: '1.49.0', id: ID, steps }),
      );
      assert.equal(fault, stopAt === 4 ? 'away' : 'full');
      // The folder it made for itself is gone again.
      assert.deepEqual(await checkFolder(root), { state: 'away' });
      assert.deepEqual(await readdir(home), []);
    }
    await make(root);
    assert.equal((await checkFolder(root)).state, 'ready');
  });

  test('what a core stopped mid-way left is cleared at the next try', async () => {
    const root = path.join(home, 'Offlane');
    const left = path.join(root, '.offlane-making-0a0b0c');
    await mkdir(path.join(left, 'scripts'), { recursive: true });
    await writeFile(path.join(left, 'README.txt'), 'half');
    assert.deepEqual(await checkFolder(root), { state: 'not-offlane' });
    assert.equal((await examinePick(root, context)).use, 'make');
    await make(root);
    assert.deepEqual((await readdir(root)).sort(), ['data', 'support']);
  });
});

describe('checking a folder', () => {
  let root: string;

  beforeEach(async () => {
    root = path.join(home, 'Offlane');
    await make(root);
  });

  const state = async () => (await checkFolder(root)).state;

  test('away, and not an Offlane folder', async () => {
    assert.deepEqual(await checkFolder(path.join(home, 'gone')), {
      state: 'away',
    });
    await mkdir(path.join(home, 'plain'));
    assert.deepEqual(await checkFolder(path.join(home, 'plain')), {
      state: 'not-offlane',
    });
    await rm(path.join(root, 'support', 'folder.json'));
    assert.equal(await state(), 'not-offlane');
  });

  test('its own file cut short, a link, or without an id: damaged', async () => {
    const own = path.join(root, 'support', 'folder.json');
    await writeFile(own, '{"id":"0b9c3a52-8f1e');
    assert.deepEqual(await checkFolder(root), {
      state: 'damaged',
      fault: 'failed',
    });
    await writeFile(own, '{"id":"not an id"}');
    assert.deepEqual(await checkFolder(root), {
      state: 'damaged',
      fault: 'no-id',
    });
    await rm(own);
    await writeFile(
      path.join(home, 'elsewhere.json'),
      JSON.stringify({ id: ID }),
    );
    await symlink(path.join(home, 'elsewhere.json'), own);
    assert.deepEqual(await checkFolder(root), {
      state: 'damaged',
      fault: 'link',
    });
  });

  test('the folder, or support, as a link: damaged', async () => {
    await symlink(root, path.join(home, 'link'));
    assert.deepEqual(await checkFolder(path.join(home, 'link')), {
      state: 'damaged',
      fault: 'link',
    });
    const other = path.join(home, 'other');
    await mkdir(other);
    await symlink(path.join(root, 'support'), path.join(other, 'support'));
    assert.deepEqual(await checkFolder(other), {
      state: 'damaged',
      fault: 'link',
    });
  });

  test('a newer version file is given as it is, to be judged', async () => {
    const newer = { version: 7, needs: 5, writtenBy: '9.0.0', more: [1] };
    await writeFile(
      path.join(root, 'support', 'version.json'),
      JSON.stringify(newer),
    );
    const check = await checkFolder(root);
    assert.deepEqual(check.state === 'ready' && check.version, newer);
  });

  test('each thing out of place is said, and what isn’t known is left alone', async () => {
    await rm(path.join(root, 'data'), { recursive: true });
    await rm(path.join(root, 'support', 'version.json'));
    await rm(path.join(root, 'support', 'README.txt'));
    await writeFile(path.join(root, 'support', 'snippets'), 'x');
    await mkdir(path.join(root, 'support', 'settings.json'));
    await symlink(home, path.join(root, 'support', 'history'));
    await mkdir(path.join(root, 'support', 'a-later-kind'));
    const check = await checkFolder(root);
    assert.equal(check.state, 'ready');
    assert.deepEqual(
      check.state === 'ready' &&
        [...check.problems].sort((a, b) => a.at.localeCompare(b.at)),
      [
        { at: 'data', fault: 'missing' },
        { at: 'support/history', fault: 'link' },
        { at: 'support/README.txt', fault: 'missing' },
        { at: 'support/settings.json', fault: 'not-file' },
        { at: 'support/snippets', fault: 'not-folder' },
        { at: 'support/version.json', fault: 'missing' },
      ].sort((a, b) => a.at.localeCompare(b.at)),
    );
    assert.equal(check.state === 'ready' && check.version, null);
  });

  test('putting back data and the README, and nothing else', async () => {
    await rm(path.join(root, 'data'), { recursive: true });
    await rm(path.join(root, 'support', 'README.txt'));
    await rm(path.join(root, 'support', 'version.json'));
    await symlink(home, path.join(root, 'support', 'history'));
    const made = await repairFolder(root, await checkFolder(root));
    assert.deepEqual(made.sort(), ['data', 'support/README.txt']);
    assert.equal((await lstat(path.join(root, 'data'))).mode & 0o777, 0o700);
    assert.equal(
      (await lstat(path.join(root, 'support', 'README.txt'))).mode & 0o777,
      0o600,
    );
    const check = (await checkFolder(root)) as Extract<
      FolderCheck,
      { state: 'ready' }
    >;
    assert.deepEqual(check.problems.map((problem) => problem.at).sort(), [
      'support/history',
      'support/version.json',
    ]);
    assert.ok(
      (await lstat(path.join(root, 'support', 'history'))).isSymbolicLink(),
    );
    assert.deepEqual(await repairFolder(root, { state: 'away' }), []);
  });

  test(
    'a folder macOS won’t open is refused, not away',
    { skip: process.getuid?.() === 0 && 'an administrator opens any folder' },
    async () => {
      await chmod(root, 0o000);
      try {
        assert.deepEqual(await checkFolder(root), { state: 'refused' });
      } finally {
        await chmod(root, 0o755);
      }
    },
  );
});

describe('finding a folder again', () => {
  let root: string;
  const skip: string[] = [];

  beforeEach(async () => {
    root = path.join(home, 'Offlane');
    await make(root);
    skip.length = 0;
  });

  const mark = () => markFolder(root, ID);
  const find = (
    found: Awaited<ReturnType<typeof mark>>,
    byNumber?: () => Promise<string | null>,
  ) => findFolder(found, { skip, byNumber: byNumber ?? (async () => null) });

  test('where it was', async () => {
    assert.equal(await find(await mark()), root);
  });

  test('renamed', async () => {
    const was = await mark();
    await rename(root, path.join(home, 'My Offlane'));
    assert.equal(await find(was), path.join(home, 'My Offlane'));
  });

  test('moved into another folder, three deep, on the same disk', async () => {
    const was = await mark();
    await mkdir(path.join(home, 'Work', 'Keep'), { recursive: true });
    await rename(root, path.join(home, 'Work', 'Keep', 'Offlane'));
    assert.equal(await find(was), path.join(home, 'Work', 'Keep', 'Offlane'));
  });

  test('its parent moved too', async () => {
    await mkdir(path.join(home, 'Projects'));
    root = path.join(home, 'Projects', 'Offlane');
    await make(root);
    const was = await mark();
    await rename(path.join(home, 'Projects'), path.join(home, 'Old Projects'));
    assert.equal(await find(was), path.join(home, 'Old Projects', 'Offlane'));
  });

  test('another folder in its place, or with its name, is never taken for it', async () => {
    const was = await mark();
    await rename(root, path.join(home, 'Moved'));
    await make(root, OTHER_ID);
    assert.equal(await find(was), path.join(home, 'Moved'));
    await rm(path.join(home, 'Moved'), { recursive: true });
    assert.equal(await find(was), null);
  });

  test('its own file changed to another id: not it', async () => {
    const was = await mark();
    await rename(root, path.join(home, 'Moved'));
    await writeFile(
      path.join(home, 'Moved', 'support', 'folder.json'),
      JSON.stringify({ id: OTHER_ID }),
    );
    assert.equal(await find(was), null);
  });

  test('folders macOS asks about are passed by', async () => {
    const was = await mark();
    await mkdir(path.join(home, 'Documents'));
    await rename(root, path.join(home, 'Documents', 'Offlane'));
    skip.push(path.join(home, 'Documents'));
    assert.equal(await find(was), null);
    skip.length = 0;
    assert.equal(await find(was), path.join(home, 'Documents', 'Offlane'));
  });

  test('where the disk says it is now, confirmed by its id', async () => {
    const was = await mark();
    const far = path.join(base, 'far', 'away', 'down', 'here');
    await mkdir(path.dirname(far), { recursive: true });
    // Four deep from where it was, so only the disk's answer finds it.
    await rename(root, far);
    assert.equal(await find(was), null);
    assert.equal(await find(was, async () => far), far);
    assert.equal(await find({ ...was, id: OTHER_ID }, async () => far), null);
  });

  test('moved to the Trash: thrown away, not found', async () => {
    const was = await mark();
    const bin = path.join(home, '.Trash', 'Offlane');
    await mkdir(path.dirname(bin));
    await rename(root, bin);
    assert.equal(await find(was, async () => bin), null);
  });

  test('where the disk says, in a folder passed by: not read', async () => {
    const was = await mark();
    const there = path.join(home, 'Documents', 'Deep', 'Down', 'Offlane');
    await mkdir(path.dirname(there), { recursive: true });
    await rename(root, there);
    skip.push(path.join(home, 'Documents'));
    assert.equal(await find(was, async () => there), null);
  });

  test('the search stops after its most folders', async () => {
    const was = await mark();
    await mkdir(path.join(home, 'Work', 'Keep'), { recursive: true });
    await rename(root, path.join(home, 'Work', 'Keep', 'Offlane'));
    assert.equal(
      await findFolder(was, { skip, byNumber: async () => null, limit: 1 }),
      null,
    );
  });

  test('a link to it, where it was, is passed by for the folder itself', async () => {
    const was = await mark();
    await rename(root, path.join(base, 'elsewhere'));
    await symlink(path.join(base, 'elsewhere'), root);
    assert.equal(await find(was), path.join(base, 'elsewhere'));
  });
});
