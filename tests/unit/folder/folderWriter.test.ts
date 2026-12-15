// SPDX-License-Identifier: GPL-3.0-or-later
// What the part that saves asks of the disk, done where it is called and on
// a thread of its own: reading, writing and deleting items' files, sealing
// what is locked, and faults told by name alone. In a temporary folder.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  type FileHandle,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { FolderError, realSteps } from '../../../src/folder/disk';
import { FOLDER_KEY_BYTES } from '../../../src/folder/key';
import { makeFolder } from '../../../src/folder/place';
import {
  answer,
  type FolderWriter,
  folderOps,
  threadWriter,
} from '../../../src/folder/writer';

let base: string;
let root: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-wr-')));
  root = path.join(base, 'Offlane');
  await makeFolder(root, { writtenBy: '1.0.0' });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const THREAD = path.resolve(
  __dirname,
  '..',
  '..',
  '..',
  'src',
  'folder',
  'writerThread.ts',
);

const key = randomBytes(FOLDER_KEY_BYTES);
const SNIPPET = 'support/snippets/ab/ab12.locked';
const LINK = 'support/quicklinks/ab12.json';

for (const [name, make] of [
  ['here', () => folderOps(root)],
  ['on its own thread', () => threadWriter(root, THREAD)],
] as const) {
  describe(`the disk’s work, ${name}`, () => {
    let writer: FolderWriter;
    beforeEach(() => {
      writer = make();
    });
    afterEach(async () => {
      await writer.close();
    });

    test('checks the folder', async () => {
      const check = await writer.check();
      assert.equal(check.state, 'ready');
    });

    test('a readable file is written, read, listed and deleted', async () => {
      assert.deepEqual(await writer.load(LINK), { status: 'missing' });
      assert.deepEqual(await writer.save(LINK, '{"a":1}\n'), {
        written: true,
      });
      assert.deepEqual(await writer.save(LINK, '{"a":1}\n'), {
        written: false,
      });
      assert.deepEqual(await writer.load(LINK), {
        status: 'ok',
        text: '{"a":1}\n',
      });
      assert.deepEqual(await writer.list('quicklink'), {
        ids: ['ab12'],
        more: false,
      });
      await writer.remove(LINK);
      await writer.remove(LINK);
      assert.deepEqual(await writer.list('quicklink'), {
        ids: [],
        more: false,
      });
    });

    test('a locked file is sealed, and opened only as itself', async () => {
      const sealing = { key, kind: 'snippet' as const, id: 'ab12' };
      await writer.save(SNIPPET, '{"text":"a secret"}', {
        ...sealing,
        format: 1,
        needs: 1,
      });
      const bytes = await readFile(path.join(root, SNIPPET));
      assert.doesNotMatch(bytes.toString('latin1'), /secret/);
      assert.deepEqual(await writer.load(SNIPPET, sealing), {
        status: 'ok',
        text: '{"text":"a secret"}',
      });
      // Another key, or another item's place, opens nothing.
      assert.deepEqual(
        await writer.load(SNIPPET, {
          ...sealing,
          key: randomBytes(FOLDER_KEY_BYTES),
        }),
        { status: 'bad' },
      );
      assert.deepEqual(await writer.load(SNIPPET, { ...sealing, id: 'ab13' }), {
        status: 'bad',
      });
      // The same again isn't written: the file is the one that was there.
      const before = await stat(path.join(root, SNIPPET));
      assert.deepEqual(
        await writer.save(SNIPPET, '{"text":"a secret"}', {
          ...sealing,
          format: 1,
          needs: 1,
        }),
        { written: false },
      );
      assert.equal((await stat(path.join(root, SNIPPET))).ino, before.ino);
      assert.deepEqual(await writer.list('snippet'), {
        ids: ['ab12'],
        more: false,
      });
    });

    test('a file cut short, or not text, is bad', async () => {
      const sealing = { key, kind: 'snippet' as const, id: 'ab12' };
      await writer.save(SNIPPET, '{}', { ...sealing, format: 1, needs: 1 });
      const bytes = await readFile(path.join(root, SNIPPET));
      await writeFile(path.join(root, SNIPPET), bytes.subarray(0, 30));
      assert.deepEqual(await writer.load(SNIPPET, sealing), { status: 'bad' });
      await mkdir(path.join(root, 'support', 'quicklinks'));
      await writeFile(path.join(root, LINK), Buffer.from([0xff, 0xfe]));
      assert.deepEqual(await writer.load(LINK), { status: 'bad' });
    });

    test('only what a stopped write left is tidied away', async () => {
      const dir = path.join(root, 'support', 'snippets', 'ab');
      await mkdir(dir, { recursive: true });
      const half = '.ab12.locked.0123456789ab.tmp';
      await writeFile(path.join(dir, half), 'half');
      for (const name of ['ab12.locked', '.other', 'x.0123456789ab.tmp']) {
        await writeFile(path.join(dir, name), 'kept');
      }
      const outside = path.join(base, 'outside');
      await mkdir(outside);
      await writeFile(path.join(outside, half), 'not ours');
      await symlink(outside, path.join(root, 'support', 'snippets', 'zz'));
      assert.equal(await writer.tidy('snippet'), 1);
      assert.deepEqual((await readdir(dir)).sort(), [
        '.other',
        'ab12.locked',
        'x.0123456789ab.tmp',
      ]);
      assert.equal(
        await readFile(path.join(outside, half), 'utf8'),
        'not ours',
      );
      assert.equal(await writer.tidy('quicklink'), 0);
    });

    test('faults come by name, with no path in their words', async () => {
      await assert.rejects(writer.save('support/../../x', 'x'), (error) => {
        assert.ok(error instanceof FolderError);
        assert.equal(error.fault, 'bad-path');
        assert.doesNotMatch(error.message, /\//);
        return true;
      });
      await rm(path.join(root, 'support'), { recursive: true });
      await assert.rejects(writer.save(LINK, 'x'), (error) => {
        assert.ok(error instanceof FolderError);
        assert.equal(error.fault, 'away');
        return true;
      });
      // `support` is never made again by a write.
      await assert.rejects(stat(path.join(root, 'support')));
      assert.equal((await writer.check()).state, 'not-offlane');
    });
  });
}

describe('closing', () => {
  test('a write the disk holds has its file closed', async () => {
    const held: FileHandle[] = [];
    const writer = folderOps(root, {
      writeAll: async (handle) => {
        held.push(handle);
        return new Promise<never>(() => {});
      },
      rename: realSteps.rename,
    });
    // Never ends: the disk holds it.
    writer.save(LINK, 'x').catch(() => {});
    for (let wait = 0; wait < 50 && held.length === 0; wait += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(held.length, 1);
    await writer.close();
    assert.equal(held[0].fd, -1);
  });

  test('the thread closes its files when asked, without waiting it out', async () => {
    // The best of a few tries, as the whole suite runs at once.
    let best = Infinity;
    for (let at = 0; at < 3; at += 1) {
      const writer = threadWriter(root, THREAD);
      await writer.save(LINK, `${at}`);
      const started = performance.now();
      await writer.close();
      best = Math.min(best, performance.now() - started);
    }
    assert.ok(best < 500, `${best} ms`);
  });
});

describe('the thread', () => {
  test('one that ends fails what it was doing, and another is started', async () => {
    const writer = threadWriter(root, THREAD);
    try {
      await writer.save(LINK, '1');
      await writer.close();
      assert.deepEqual(await writer.load(LINK), { status: 'ok', text: '1' });
    } finally {
      await writer.close();
    }
  });

  test('one that can’t start fails each piece as failed', async () => {
    const writer = threadWriter(root, path.join(base, 'missing.cjs'));
    try {
      await assert.rejects(writer.check(), (error) => {
        assert.ok(error instanceof FolderError);
        assert.equal(error.fault, 'failed');
        return true;
      });
    } finally {
      await writer.close();
    }
  });

  test('a request it doesn’t know is failed, never acted on', async () => {
    const ops = folderOps(root);
    await mkdir(path.join(root, 'support', 'quicklinks'));
    const reply = await answer(ops, {
      id: 7,
      op: 'save',
      relative: '/etc/passwd',
      text: 'x',
    });
    assert.deepEqual(reply, { id: 7, ok: false, fault: 'bad-path' });
  });
});
