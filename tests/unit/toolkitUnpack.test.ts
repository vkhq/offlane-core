// SPDX-License-Identifier: GPL-3.0-or-later
// Unpacking a toolkit's archive: what it holds is laid out, and nothing in
// it reaches outside the folder it is unpacked into, whether by two entries
// of one name (a link, then a file written through it) or by a link that
// leads out. The zips are written here byte by byte, as no zip program makes
// the hostile ones; the tar is made by the system's tar.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { crc32 } from 'node:zlib';

import { unpack } from '../../src/toolkits/installer';

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const folder = () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'unpack-test-')));
  dirs.push(dir);
  return dir;
};

type Entry = { name: string; data?: string; link?: string };

/**
 * A zip of `entries`, stored without compression, as a Unix zip program
 * writes one: names in UTF-8, each entry's mode in the top half of its
 * external attributes, a folder and a link marked as such, a link with
 * its target as its contents.
 */
function zipOf(entries: Entry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.link ?? entry.data ?? '');
    // A folder is marked as one, searchable, as zip marks it: given a
    // file's mode, it would be made without the bit that lets anyone but
    // root open what is in it.
    const mode =
      entry.link !== undefined
        ? 0o120777
        : entry.name.endsWith('/')
          ? 0o040755
          : 0o100644;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(10, 4);
    // Names in UTF-8.
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    // Made by Unix (3), version 1.0.
    central.writeUInt16LE((3 << 8) | 10, 4);
    central.writeUInt16LE(10, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(mode * 0x10000, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** A folder with `outside` beside `into`, and the zip of `entries`. */
const setUp = (entries: Entry[]) => {
  const dir = folder();
  const into = path.join(dir, 'into');
  const outside = path.join(dir, 'outside');
  mkdirSync(into);
  mkdirSync(outside);
  const file = path.join(dir, 'download.zip');
  writeFileSync(file, zipOf(entries));
  return { dir, into, outside, file };
};

/** Everything under `dir`, as paths relative to it, links not followed. */
const everything = (dir: string) =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' }).toSorted();

/** That a refused zip wrote nothing: not beside the folder, not in it. */
const nothingWritten = (dir: string) =>
  assert.deepEqual(everything(dir), ['download.zip', 'into', 'outside']);

describe('unpack', () => {
  test('lays out a zip’s files, and links that stay inside', async () => {
    const { into, file } = setUp([
      { name: 'bin/' },
      { name: 'bin/tool', data: 'run me' },
      { name: 'lib/' },
      { name: 'lib/libtool.1.dylib', data: 'library' },
      { name: 'lib/libtool.dylib', link: 'libtool.1.dylib' },
      { name: 'tool', link: 'bin/tool' },
    ]);
    await unpack(file, into);
    assert.equal(
      readFileSync(path.join(into, 'bin', 'tool'), 'utf8'),
      'run me',
    );
    assert.equal(
      readFileSync(path.join(into, 'lib', 'libtool.dylib'), 'utf8'),
      'library',
    );
    assert.equal(lstatSync(path.join(into, 'tool')).isSymbolicLink(), true);
  });

  test('refuses a file named like a link before it, writing nothing through it', async () => {
    const { into, outside, file } = setUp([
      { name: 'escape', link: '../outside/planted' },
      { name: 'escape', data: 'written outside' },
    ]);
    await assert.rejects(unpack(file, into), (error: Error) => {
      assert.equal(error.message, 'The download has two files called escape.');
      return true;
    });
    assert.equal(existsSync(path.join(outside, 'planted')), false);
    nothingWritten(path.dirname(into));
  });

  test('refuses a name given again in another case or accent form', async () => {
    // One name on the Mac's disk: the second would be written through the
    // link the first made.
    for (const [first, again] of [
      ['escape', 'ESCAPE'],
      ['escap\u00e9', 'escape\u0301'],
    ]) {
      const { into, file } = setUp([
        { name: first, link: '../outside/planted' },
        { name: again, data: 'written outside' },
      ]);
      await assert.rejects(unpack(file, into), /two files called/);
    }
  });

  test('refuses a file under a link whose name differs only as the disk folds case', async () => {
    // The Mac's disk folds case further than toLowerCase does: a long s is
    // an s there, a final sigma a sigma, a sharp s may be two, and a
    // capital sharp s is a small one. A folder named either way is the
    // link, and would be made outside.
    for (const [link, again] of [
      ['s', 'ſ'],
      ['σ', 'ς'],
      ['ss', 'ß'],
      ['ß', 'ẞ'],
      ['ss', 'ẞ'],
    ]) {
      const { dir, into, file } = setUp([
        { name: link, link: '../outside' },
        { name: `${again}/made/deep/x`, data: 'written outside' },
      ]);
      await assert.rejects(unpack(file, into), /file inside a link/);
      nothingWritten(dir);
    }
  });

  test('refuses a name given twice, however it is written', async () => {
    const { into, file } = setUp([
      { name: 'bin/tool', data: 'one' },
      { name: 'bin//./tool', data: 'two' },
    ]);
    await assert.rejects(unpack(file, into), /two files called tool\./);
  });

  test('refuses a link that leads outside, without saying where', async () => {
    for (const link of ['../outside', '/etc', '../../..']) {
      const { into, file } = setUp([{ name: 'out', link }]);
      await assert.rejects(unpack(file, into), (error: Error) => {
        assert.equal(
          error.message,
          'The download has a link to somewhere outside it.',
        );
        return true;
      });
    }
  });

  test('refuses a link that climbs out through another link', async () => {
    // `here` is the folder itself, so `here/../outside` looks as if it
    // stays in, but leads beside it.
    const { dir, into, file } = setUp([
      { name: 'here', link: '.' },
      { name: 'sneak', link: 'here/../outside' },
    ]);
    await assert.rejects(unpack(file, into), /link to somewhere outside/);
    nothingWritten(dir);
  });

  test('refuses a file under a link out before any folder is made', async () => {
    const { dir, into, file } = setUp([
      { name: 'out', link: '../outside' },
      { name: 'out/made/deep/x', data: 'written outside' },
    ]);
    await assert.rejects(unpack(file, into), /file inside a link/);
    nothingWritten(dir);
  });

  test('refuses a file under a link to an absolute path before any folder is made', async () => {
    const { dir, into, outside, file } = setUp([]);
    writeFileSync(
      file,
      zipOf([
        { name: 'out', link: outside },
        { name: 'out/made/deep/x', data: 'written outside' },
      ]),
    );
    await assert.rejects(unpack(file, into), /file inside a link/);
    nothingWritten(dir);
  });

  test('refuses a link out, or one to an absolute path, before writing anything', async () => {
    for (const link of ['../outside', '/etc', 'lib/../../outside']) {
      const { dir, into, file } = setUp([
        { name: 'lib/tool', data: 'run me' },
        { name: 'out', link },
      ]);
      await assert.rejects(unpack(file, into), /link to somewhere outside/);
      nothingWritten(dir);
    }
  });

  test('refuses a file inside a link that stays inside, or in its place', async () => {
    for (const second of ['lib/x', 'LIB/x', 'lib']) {
      const { dir, into, file } = setUp([
        { name: 'real/' },
        { name: 'lib', link: 'real' },
        { name: second, data: 'x' },
      ]);
      await assert.rejects(unpack(file, into), /inside a link|two files/);
      nothingWritten(dir);
    }
  });

  test('refuses a link whose target is too long to be one', async () => {
    const { dir, into, file } = setUp([
      { name: 'long', link: 'a/'.repeat(600) },
    ]);
    await assert.rejects(unpack(file, into), /link that’s too long/);
    nothingWritten(dir);
  });

  test('follows a link through other links, and keeps it when it stays inside', async () => {
    const { into, file } = setUp([
      { name: 'lib/versions/1/libtool.dylib', data: 'library' },
      { name: 'lib/current', link: 'versions/1' },
      { name: 'libtool.dylib', link: 'lib/current/libtool.dylib' },
    ]);
    await unpack(file, into);
    assert.equal(
      readFileSync(path.join(into, 'libtool.dylib'), 'utf8'),
      'library',
    );
  });

  test('refuses a link that leads nowhere', async () => {
    const { into, file } = setUp([{ name: 'gone', link: 'missing/file' }]);
    await assert.rejects(unpack(file, into), /link to somewhere outside/);
  });

  test('refuses a link out of a tar, which tar makes as given', async (t) => {
    const dir = folder();
    const source = path.join(dir, 'source');
    const into = path.join(dir, 'into');
    mkdirSync(source);
    mkdirSync(into);
    writeFileSync(path.join(source, 'tool'), 'run me');
    symlinkSync('../../outside', path.join(source, 'out'));
    const file = path.join(dir, 'download.tar');
    const made = spawnSync('tar', ['-cf', file, '-C', source, 'tool', 'out']);
    assert.equal(made.status, 0, String(made.stderr));
    // macOS's tar makes the link as the archive gives it; a tar that keeps
    // such links back has nothing here to refuse.
    const probe = path.join(dir, 'probe');
    mkdirSync(probe);
    spawnSync('tar', ['-xf', file, '-C', probe]);
    if (!lstatSync(path.join(probe, 'out')).isSymbolicLink()) {
      t.skip('this tar doesn’t make links that lead out');
      return;
    }
    await assert.rejects(unpack(file, into), /link to somewhere outside/);
  });

  test('refuses a link out that an earlier archive left in the folder', async () => {
    // Several of an engine part's archives are unpacked into one folder.
    const dir = folder();
    const source = path.join(dir, 'source');
    const into = path.join(dir, 'into');
    mkdirSync(source);
    mkdirSync(into);
    writeFileSync(path.join(source, 'tool'), 'run me');
    symlinkSync('../outside', path.join(into, 'left'));
    const file = path.join(dir, 'download.tar');
    const made = spawnSync('tar', ['-cf', file, '-C', source, 'tool']);
    assert.equal(made.status, 0, String(made.stderr));
    await assert.rejects(unpack(file, into), /link to somewhere outside/);
  });

  test('unpacks a tar with nothing but files', async () => {
    const dir = folder();
    const source = path.join(dir, 'source');
    const into = path.join(dir, 'into');
    mkdirSync(path.join(source, 'bin'), { recursive: true });
    mkdirSync(into);
    writeFileSync(path.join(source, 'bin', 'tool'), 'run me');
    const file = path.join(dir, 'download.tar');
    const made = spawnSync('tar', ['-cf', file, '-C', source, 'bin']);
    assert.equal(made.status, 0, String(made.stderr));
    await unpack(file, into);
    assert.equal(
      readFileSync(path.join(into, 'bin', 'tool'), 'utf8'),
      'run me',
    );
  });
});
