// SPDX-License-Identifier: GPL-3.0-or-later
// Work that saves results, as the save folder moves with the Offlane folder
// it is in: downloads not yet finished are pointed at the new place, one
// running puts its file there as it finishes, and tool runs wait for the
// switch. Everything is in a temporary folder made for the test.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { defineOptions, type ToolJob } from '../../shared/tools';
import type { Job, Settings } from '../../shared/types';
import { DownloadManager } from '../../src/downloads/manager';
import { JsonFile } from '../../src/storage/json-file';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';

let base = '';

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'save-moves-')));
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

/** A download as jobs.json keeps it. */
function job(id: string, status: Job['status'], outputDir: string): Job {
  return {
    id,
    url: 'https://example.com/watch',
    status,
    quality: 'best',
    subtitles: false,
    outputDir,
    createdAt: 1,
    updatedAt: 1,
    attempts: 0,
  } as Job;
}

/** A manager taking back `jobs` from before, never starting one. */
function managerWith(jobs: Job[]): DownloadManager {
  const workDir = path.join(base, 'work');
  mkdirSync(workDir, { recursive: true });
  const file = new JsonFile(path.join(workDir, 'jobs.json'), 0, {
    shape: 'list',
  });
  file.write(jobs);
  file.flush();
  return new DownloadManager({
    getBinaries: () => {
      throw new Error('Not part of this test.');
    },
    getSettings: () => ({}) as Settings,
    workDir,
  });
}

describe('downloads, as the save folder moves', () => {
  test('one queued before the move saves in the new place', () => {
    const from = path.join(base, 'Offlane', 'data');
    const to = path.join(base, 'Moved', 'data');
    const elsewhere = path.join(base, 'Downloads');
    const manager = managerWith([
      job('queued', 'queued', path.join(from, 'Films')),
      job('paused', 'paused', from),
      job('failed', 'failed', from),
      job('outside', 'queued', elsewhere),
    ]);
    manager.followFolder(from, to);
    const byId = new Map(manager.list().map((one) => [one.id, one]));
    assert.equal(byId.get('queued')?.outputDir, path.join(to, 'Films'));
    assert.equal(byId.get('paused')?.outputDir, to);
    assert.equal(byId.get('failed')?.outputDir, to);
    assert.equal(byId.get('outside')?.outputDir, elsewhere);
  });

  test('one finished is shown where its copy is, once it is there', () => {
    const from = path.join(base, 'Offlane', 'data');
    const to = path.join(base, 'Moved', 'data');
    mkdirSync(to, { recursive: true });
    const copied = job('copied', 'completed', from);
    copied.outputPath = path.join(from, 'a.mp4');
    const notYet = job('not-yet', 'completed', from);
    notYet.outputPath = path.join(from, 'b.mp4');
    writeFileSync(path.join(to, 'a.mp4'), 'a');
    const manager = managerWith([copied, notYet]);
    manager.followFolder(from, to);
    const byId = new Map(manager.list().map((one) => [one.id, one]));
    assert.equal(byId.get('copied')?.outputPath, path.join(to, 'a.mp4'));
    assert.equal(byId.get('not-yet')?.outputPath, path.join(from, 'b.mp4'));
  });

  test('a file saved where the folder was by one running is put where it is', async () => {
    const from = path.join(base, 'Offlane', 'data');
    const to = path.join(base, 'Moved', 'data');
    mkdirSync(from, { recursive: true });
    const manager = managerWith([]);
    // As yt-dlp leaves it, in the folder it was given as it started.
    writeFileSync(path.join(from, 'film.mp4'), 'frames');
    const inside = manager as unknown as {
      followed: Map<string, { from: string; to: string }>;
      whereFollowed(id: string, file: string): Promise<string>;
    };
    inside.followed.set('running', { from, to });
    const placed = await inside.whereFollowed(
      'running',
      path.join(from, 'film.mp4'),
    );
    assert.equal(placed, path.join(to, 'film.mp4'));
    assert.equal(readFileSync(placed, 'utf8'), 'frames');
    assert.equal(existsSync(path.join(from, 'film.mp4')), false);
    // Never written over what is there already.
    writeFileSync(path.join(from, 'film.mp4'), 'again');
    inside.followed.set('running', { from, to });
    assert.equal(
      await inside.whereFollowed('running', path.join(from, 'film.mp4')),
      path.join(from, 'film.mp4'),
    );
  });
});

describe('tool runs, as the save folder moves', () => {
  test('new runs wait for the switch, those under way end first, and queued ones follow', async () => {
    const out = path.join(base, 'Offlane', 'data');
    mkdirSync(out, { recursive: true });
    const input = path.join(base, 'photo.png');
    writeFileSync(input, 'picture');
    const waiting: (() => void)[] = [];
    const handler: ToolHandler = {
      options: defineOptions({}),
      run: () => new Promise<void>((resolve) => waiting.push(resolve)),
    };
    const queue = new ToolQueue({
      handlers: new Map([['compress-images', handler]]),
      getFfmpeg: () => null,
      getOutputDir: () => out,
    });
    const statusOf = (made: ToolJob[]) =>
      queue.list().find((one) => one.id === made[0].id)?.status;
    const first = queue.run('compress-images', {
      files: [input],
      links: [],
      values: {},
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(statusOf(first), 'running');

    let held: (() => void) | null = null;
    const holding = queue.holdForMove().then((release) => (held = release));
    await new Promise((resolve) => setImmediate(resolve));
    // Not until the run under way has ended.
    assert.equal(held, null);
    const own = path.join(out, 'AI App');
    const second = queue.run('compress-images', {
      files: [input],
      links: [],
      values: {},
      saveDir: own,
    });
    waiting.shift()?.();
    await holding;
    assert.notEqual(held, null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(statusOf(second), 'queued');

    const moved = path.join(base, 'Moved', 'data');
    queue.followFolder(out, moved);
    const entries = (
      queue as unknown as { entries: Map<string, { saveDir?: string }> }
    ).entries;
    assert.equal(
      entries.get(second[0].id)?.saveDir,
      path.join(moved, 'AI App'),
    );
    held!();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(statusOf(second), 'running');
    waiting.shift()?.();
    await queue.stopAll();
  });
});
