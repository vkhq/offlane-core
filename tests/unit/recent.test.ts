// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  newestFile,
  RECENT_MS,
  RecentFiles,
  recentArgs,
  type RunSpotlight,
  screenshotsFolder,
} from '../../main/launcher/service/providers/recent';

const now = Date.UTC(2026, 11, 1, 11, 40, 30);
/** mdfind's date, as it prints it. */
const at = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d+Z$/, ' +0000');
const record = (path: string, ms: number, type = 'public.png') =>
  `${path}   kMDItemFSContentChangeDate = ${at(ms)}   kMDItemContentType = ${type}`;
const output = (...records: string[]) =>
  Buffer.from(records.join('\0'), 'utf8');

const DIRS = ['/Users/me/Downloads', '/Users/me/Desktop'];

function make(run: RunSpotlight, on = true) {
  let asked = 0;
  const recent = new RecentFiles({
    on: () => on,
    dirs: async () => {
      asked += 1;
      return DIRS;
    },
    run,
    now: () => now,
    newId: () => 'abc',
  });
  return { recent, asked: () => asked };
}

describe('Just Now', () => {
  test('off: nothing is asked of the disk or of Spotlight', async () => {
    let ran = 0;
    const { recent, asked } = make(async () => {
      ran += 1;
      return Buffer.alloc(0);
    }, false);
    assert.equal(await recent.look(), null);
    assert.equal(ran, 0);
    assert.equal(asked(), 0);
  });

  test('the newest screenshot or download of the last two minutes', async () => {
    const { recent } = make(async () =>
      output(
        record('/Users/me/Desktop/Screenshot 11.39.png', now - 60_000),
        record('/Users/me/Desktop/Screenshot 11.40.png', now - 10_000),
        record('/Users/me/Downloads/old.zip', now - 300_000),
      ),
    );
    const item = await recent.look();
    assert.equal(item?.title, 'Just now: Screenshot 11.40.png');
    assert.equal(item?.subtitle, 'Desktop');
    assert.equal(item?.kind, 'image');
    // Its id names no path, and main knows what it stands for.
    assert.equal(item?.id, 'file:now-abc');
    assert.ok(!item?.id.includes('/'));
    assert.equal(
      recent.lookup('file:now-abc')?.path,
      '/Users/me/Desktop/Screenshot 11.40.png',
    );
    assert.equal(recent.has('file:now-abc'), true);
    recent.clear();
    assert.equal(recent.has('file:now-abc'), false);
  });

  test('a download still under way, hidden, a folder or a subfolder’s: none', () => {
    const found = [
      {
        path: '/Users/me/Downloads/big.zip.crdownload',
        mtime: now,
        folder: false,
      },
      {
        path: '/Users/me/Downloads/film.mov.download',
        mtime: now,
        folder: false,
      },
      { path: '/Users/me/Downloads/iso.part', mtime: now, folder: false },
      { path: '/Users/me/Downloads/.DS_Store', mtime: now, folder: false },
      { path: '/Users/me/Downloads/Folder', mtime: now, folder: true },
      { path: '/Users/me/Downloads/sub/deep.png', mtime: now, folder: false },
      { path: '/Users/me/Documents/elsewhere.png', mtime: now, folder: false },
      { path: '/Users/me/Downloads/undated.png', mtime: null, folder: false },
    ];
    assert.equal(newestFile(found, DIRS, now), null);
    assert.equal(
      newestFile(
        [
          ...found,
          { path: '/Users/me/Downloads/ok.pdf', mtime: now - 5, folder: false },
        ],
        DIRS,
        now,
      )?.path,
      '/Users/me/Downloads/ok.pdf',
    );
  });

  test('stopped after half a second: no row, and the panel never waits', async () => {
    const { recent } = make(
      (_args, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('stopped'))),
        ),
    );
    const started = Date.now();
    assert.equal(await recent.look(), null);
    assert.ok(Date.now() - started < RECENT_MS + 400);
  });

  test('an answer for an earlier show is dropped', async () => {
    let answer: (value: Buffer) => void = () => {};
    const { recent } = make(
      () => new Promise<Buffer>((resolve) => (answer = resolve)),
    );
    const first = recent.look();
    await new Promise((resolve) => setImmediate(resolve));
    // Hidden meanwhile.
    recent.clear();
    answer(output(record('/Users/me/Desktop/late.png', now)));
    assert.equal(await first, null);
    assert.equal(recent.has('file:now-abc'), false);
  });

  test('asks Spotlight for the folders alone, by the time things changed', () => {
    assert.deepEqual(recentArgs(DIRS), [
      '-0',
      '-attr',
      'kMDItemFSContentChangeDate',
      '-attr',
      'kMDItemContentType',
      '-onlyin',
      '/Users/me/Downloads',
      '-onlyin',
      '/Users/me/Desktop',
      'kMDItemFSContentChangeDate >= $time.now(-120)',
    ]);
  });

  test('where screenshots go, as macOS is set', () => {
    assert.equal(screenshotsFolder(null, '/Users/me'), '/Users/me/Desktop');
    assert.equal(screenshotsFolder('', '/Users/me'), '/Users/me/Desktop');
    assert.equal(
      screenshotsFolder('~/Pictures/Shots\n', '/Users/me'),
      '/Users/me/Pictures/Shots',
    );
    assert.equal(screenshotsFolder('/Volumes/X/', '/Users/me'), '/Volumes/X');
  });
});
