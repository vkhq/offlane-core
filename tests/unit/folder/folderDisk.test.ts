// SPDX-License-Identifier: GPL-3.0-or-later
// Reading and writing files in an Offlane folder's `support`, in a real
// temporary folder: links in every place, a file cut short or too big, a
// pipe in a file's place, a disk that fills, turns read-only or goes away
// half-way, and ten thousand items. The folder's path is always given; no
// test can reach a real Offlane folder.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, test } from 'node:test';

import {
  FolderError,
  type FolderFault,
  listHistoryDays,
  listItems,
  MAX_SUPPORT_FILE_BYTES,
  readSupportFile,
  realSteps,
  removeSupportFile,
  writeSupportFile,
} from '../../../src/folder/disk';
import { historyPath, itemPath } from '../../../shared/folder/layout';

let base: string;
let root: string;
let outside: string;
const made: string[] = [];

beforeEach(async () => {
  // Through realpath, as the temporary folder is reached by a link on a Mac.
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-disk-')));
  made.push(base);
  root = path.join(base, 'Offlane');
  outside = path.join(base, 'outside');
  await mkdir(path.join(root, 'support'), { recursive: true });
  await mkdir(path.join(root, 'data'));
  await mkdir(outside);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

after(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

const bytes = (text: string) => Buffer.from(text, 'utf8');

const fault = async (work: Promise<unknown>): Promise<FolderFault> => {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof FolderError, String(error));
    assert.doesNotMatch(error.message, /\//);
    return error.fault;
  }
  assert.fail('expected a refusal');
};

/** Everything under a folder, as relative paths, hidden files included. */
async function tree(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (at: string, prefix: string) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const name = `${prefix}${entry.name}`;
      found.push(name);
      if (entry.isDirectory())
        await walk(path.join(at, entry.name), `${name}/`);
    }
  };
  await walk(dir, '');
  return found.sort();
}

describe('writing and reading', () => {
  test('a file is written whole, read back, and its folders made', async () => {
    const file = itemPath('snippets', '3f2a') as string;
    assert.deepEqual(await writeSupportFile(root, file, bytes('one')), {
      written: true,
    });
    assert.equal((await readSupportFile(root, file))?.toString(), 'one');
    const info = await lstat(path.join(root, file));
    assert.equal(info.mode & 0o777, 0o600);
    // The folders made on the way are open to this user only.
    for (const folder of ['snippets', 'snippets/3f']) {
      const made = await lstat(path.join(root, 'support', folder));
      assert.equal(made.mode & 0o777, 0o700, folder);
    }
    assert.deepEqual(await tree(path.join(root, 'support')), [
      'snippets',
      'snippets/3f',
      'snippets/3f/3f2a.locked',
    ]);
  });

  test('the same bytes again aren’t written', async () => {
    const file = 'support/settings.json';
    await writeSupportFile(root, file, bytes('{"a":1}'));
    const before = (await lstat(path.join(root, file))).ino;
    assert.deepEqual(await writeSupportFile(root, file, bytes('{"a":1}')), {
      written: false,
    });
    assert.equal((await lstat(path.join(root, file))).ino, before);
    assert.deepEqual(await writeSupportFile(root, file, bytes('{"a":2}')), {
      written: true,
    });
    assert.equal((await readSupportFile(root, file))?.toString(), '{"a":2}');
  });

  test('a file that isn’t there reads as null', async () => {
    assert.equal(await readSupportFile(root, 'support/settings.json'), null);
    assert.equal(await readSupportFile(root, 'support/pad/ab/ab.locked'), null);
  });

  test('a file cut short is read as it is, for its reader to refuse', async () => {
    await writeFile(path.join(root, 'support', 'folder.json'), '{"id":"0b9c');
    assert.equal(
      (await readSupportFile(root, 'support/folder.json'))?.toString(),
      '{"id":"0b9c',
    );
  });

  test('a path outside support, or a hidden one, is refused and nothing written', async () => {
    for (const relative of [
      '../outside/x',
      'support/../../outside/x',
      'data/x',
      '/etc/x',
      'support/.x',
    ]) {
      assert.equal(
        await fault(writeSupportFile(root, relative, bytes('x'))),
        'bad-path',
      );
      assert.equal(await fault(readSupportFile(root, relative)), 'bad-path');
      assert.equal(await fault(removeSupportFile(root, relative)), 'bad-path');
    }
    assert.deepEqual(await readdir(outside), []);
  });
});

describe('links and things in the wrong place', () => {
  test('a link in a file’s place is never read through, and a write replaces it', async () => {
    const target = path.join(outside, 'secret');
    await writeFile(target, 'secret');
    await symlink(target, path.join(root, 'support', 'settings.json'));
    assert.equal(
      await fault(readSupportFile(root, 'support/settings.json')),
      'link',
    );
    await writeSupportFile(root, 'support/settings.json', bytes('mine'));
    assert.equal(await readFile(target, 'utf8'), 'secret');
    assert.ok(
      (await lstat(path.join(root, 'support', 'settings.json'))).isFile(),
    );
  });

  test('a link in a folder’s place is refused, and nothing reaches where it points', async () => {
    await symlink(outside, path.join(root, 'support', 'snippets'));
    const file = itemPath('snippets', 'ab12') as string;
    assert.equal(await fault(writeSupportFile(root, file, bytes('x'))), 'link');
    assert.equal(await fault(readSupportFile(root, file)), 'link');
    assert.equal(await fault(removeSupportFile(root, file)), 'link');
    assert.equal(await fault(listItems(root, 'snippets')), 'link');
    assert.deepEqual(await readdir(outside), []);
  });

  test('support as a link is refused', async () => {
    await rm(path.join(root, 'support'), { recursive: true });
    await symlink(outside, path.join(root, 'support'));
    assert.equal(
      await fault(writeSupportFile(root, 'support/settings.json', bytes('x'))),
      'link',
    );
    assert.deepEqual(await readdir(outside), []);
  });

  test('a file where a folder should be, and a folder where a file should be', async () => {
    await writeFile(path.join(root, 'support', 'pad'), 'x');
    const page = itemPath('pad', 'ab12') as string;
    assert.equal(
      await fault(writeSupportFile(root, page, bytes('x'))),
      'not-folder',
    );
    await mkdir(path.join(root, 'support', 'settings.json'));
    assert.equal(
      await fault(writeSupportFile(root, 'support/settings.json', bytes('x'))),
      'not-file',
    );
    assert.equal(
      await fault(readSupportFile(root, 'support/settings.json')),
      'not-file',
    );
    assert.equal(
      await fault(removeSupportFile(root, 'support/settings.json')),
      'not-file',
    );
  });

  test('a pipe in a file’s place is refused without waiting', async () => {
    const pipe = path.join(root, 'support', 'settings.json');
    execFileSync('mkfifo', [pipe]);
    assert.equal(
      await fault(readSupportFile(root, 'support/settings.json')),
      'not-file',
    );
  });

  test('a file past its size is refused, read or written', async () => {
    await writeFile(
      path.join(root, 'support', 'settings.json'),
      'x'.repeat(2000),
    );
    assert.equal(
      await fault(readSupportFile(root, 'support/settings.json', 1000)),
      'too-big',
    );
    assert.equal(
      await fault(
        writeSupportFile(
          root,
          'support/settings.json',
          Buffer.alloc(MAX_SUPPORT_FILE_BYTES + 1),
        ),
      ),
      'too-big',
    );
  });

  test('deleting removes a link itself, never what it points to', async () => {
    const target = path.join(outside, 'kept');
    await writeFile(target, 'kept');
    await symlink(target, path.join(root, 'support', 'settings.json'));
    await removeSupportFile(root, 'support/settings.json');
    assert.equal(await readFile(target, 'utf8'), 'kept');
    await removeSupportFile(root, 'support/settings.json');
  });
});

describe('a disk that fails', () => {
  const file = 'support/settings.json';
  const errno = (code: string) => Object.assign(new Error(code), { code });

  beforeEach(async () => {
    await writeSupportFile(root, file, bytes('old'));
  });

  const leftAsItWas = async () => {
    assert.equal((await readSupportFile(root, file))?.toString(), 'old');
    assert.deepEqual(await readdir(path.join(root, 'support')), [
      'settings.json',
    ]);
  };

  test('full: the old file stays, and nothing is left beside it', async () => {
    const steps = {
      ...realSteps,
      writeAll: async (handle: import('node:fs/promises').FileHandle) => {
        await handle.write(bytes('ne'));
        throw errno('ENOSPC');
      },
    };
    assert.equal(
      await fault(writeSupportFile(root, file, bytes('new'), steps)),
      'full',
    );
    await leftAsItWas();
  });

  test('read-only', async () => {
    const steps = {
      ...realSteps,
      writeAll: async () => {
        throw errno('EROFS');
      },
    };
    assert.equal(
      await fault(writeSupportFile(root, file, bytes('new'), steps)),
      'read-only',
    );
    await leftAsItWas();
  });

  test('refused by macOS', async () => {
    const steps = {
      ...realSteps,
      rename: async () => {
        throw errno('EPERM');
      },
    };
    assert.equal(
      await fault(writeSupportFile(root, file, bytes('new'), steps)),
      'refused',
    );
    await leftAsItWas();
  });

  test('unplugged half-way', async () => {
    const steps = {
      ...realSteps,
      rename: async () => {
        await rm(root, { recursive: true, force: true });
        throw errno('ENOENT');
      },
    };
    assert.equal(
      await fault(writeSupportFile(root, file, bytes('new'), steps)),
      'away',
    );
    assert.equal(await fault(readSupportFile(root, file)), 'away');
  });

  test('stopped before the swap: the old file is whole, and the new one is no item', async () => {
    // What a stop leaves: the new file, hidden, beside the old one.
    await mkdir(path.join(root, 'support', 'snippets', 'ab'), {
      recursive: true,
    });
    await writeSupportFile(
      root,
      itemPath('snippets', 'ab01') as string,
      bytes('old'),
    );
    await writeFile(
      path.join(root, 'support', 'snippets', 'ab', '.ab01.locked.1a2b3c.tmp'),
      'ne',
    );
    assert.equal(
      (
        await readSupportFile(root, itemPath('snippets', 'ab01') as string)
      )?.toString(),
      'old',
    );
    assert.deepEqual(await listItems(root, 'snippets'), {
      found: ['ab01'],
      passed: 1,
      more: false,
    });
  });

  test('the folder, or support, gone: refused, and never made again by a write', async () => {
    await rm(path.join(root, 'support'), { recursive: true });
    assert.equal(await fault(writeSupportFile(root, file, bytes('x'))), 'away');
    await assert.rejects(lstat(path.join(root, 'support')));
    await rm(root, { recursive: true });
    assert.equal(await fault(writeSupportFile(root, file, bytes('x'))), 'away');
    assert.equal(await fault(listItems(root, 'snippets')), 'away');
    await assert.rejects(lstat(root));
  });
});

describe('listing', () => {
  test('ten thousand items, split, each found once and in order', async () => {
    const ids: string[] = [];
    for (let at = 0; at < 10_000; at += 1) {
      ids.push(at.toString(16).padStart(6, '0').split('').reverse().join(''));
    }
    // A few at a time, as the core would.
    for (let at = 0; at < ids.length; at += 200) {
      await Promise.all(
        ids
          .slice(at, at + 200)
          .map((id) =>
            writeSupportFile(root, itemPath('pad', id) as string, bytes(id)),
          ),
      );
    }
    const listing = await listItems(root, 'pad');
    assert.equal(listing.found.length, 10_000);
    assert.deepEqual(listing.found, [...ids].sort());
    assert.equal(listing.passed, 0);
    assert.equal(listing.more, false);
  });

  test('what isn’t this version’s item is passed by and left alone', async () => {
    await writeSupportFile(
      root,
      itemPath('snippets', 'ab01') as string,
      bytes('x'),
    );
    const snippets = path.join(root, 'support', 'snippets');
    await writeFile(path.join(snippets, 'ab', 'cd02.locked'), 'wrong folder');
    await writeFile(path.join(snippets, 'ab', 'ab03.later'), 'a later form');
    await mkdir(path.join(snippets, 'ab', 'ab04.locked'));
    await symlink(path.join(outside), path.join(snippets, 'cd'));
    await mkdir(path.join(snippets, 'Later Things'));
    await writeFile(path.join(snippets, 'notes.txt'), 'by hand');
    const listing = await listItems(root, 'snippets');
    assert.deepEqual(listing.found, ['ab01']);
    assert.equal(listing.passed, 6);
    assert.equal(
      await readFile(path.join(snippets, 'ab', 'ab03.later'), 'utf8'),
      'a later form',
    );
  });

  test('a kind with nothing saved yet', async () => {
    assert.deepEqual(await listItems(root, 'quicklinks'), {
      found: [],
      passed: 0,
      more: false,
    });
  });

  test('History’s days', async () => {
    for (const day of ['2027-01-02', '2026-12-13', '2026-12-14']) {
      await writeSupportFile(root, historyPath(day) as string, bytes(day));
    }
    const history = path.join(root, 'support', 'history');
    await writeFile(
      path.join(history, '2026', '2027-01-01.locked'),
      'wrong year',
    );
    await writeFile(path.join(history, '2026', 'notes.txt'), 'x');
    await mkdir(path.join(history, 'old'));
    assert.deepEqual(await listHistoryDays(root), {
      found: ['2026-12-13', '2026-12-14', '2027-01-02'],
      passed: 3,
      more: false,
    });
  });
});
