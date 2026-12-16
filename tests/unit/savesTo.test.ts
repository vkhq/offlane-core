// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  inFolder,
  isInside,
  type SavePlace,
} from '../../src/tools/outputFolder';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import type { ToolJob } from '../../shared/tools';

// The temporary folder is reached through a link on macOS.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'saves-to-')));
after(() => {
  // A folder made unwritable is made writable again, or it can't be cleared.
  for (const entry of readdirSync(root, { recursive: true })) {
    try {
      chmodSync(path.join(root, String(entry)), 0o755);
    } catch {
      // A file, or gone.
    }
  }
  rmSync(root, { recursive: true, force: true });
});

/** Whether this user may write anywhere, whatever a folder's mode says. */
const writesAnywhere = process.getuid?.() === 0;

let made = 0;

/** A file that writes its input's name, beside it or in the save folder. */
const echoTool: ToolHandler = {
  options: {},
  accepts: 'both',
  run: async ({ input, outputPath }) => {
    writeFileSync(outputPath(' words', 'txt'), path.basename(input));
  },
};

/** One that takes all its files together, as Merge PDFs does. */
const joinTool: ToolHandler = {
  options: {},
  combines: true,
  run: async ({ outputPath }) => writeFileSync(outputPath('', 'txt'), 'one'),
};

/** One that changes its files where they are, as Batch Rename does. */
const renameTool: ToolHandler = {
  options: {},
  inPlace: true,
  run: async () => {},
};

/** A queue in a folder of its own, with a save folder, a folder of files,
 *  a temporary folder and a captures folder. */
function world() {
  made += 1;
  const dir = path.join(root, `world-${made}`);
  const save = path.join(dir, 'Saved');
  const inbox = path.join(dir, 'Inbox');
  const temp = path.join(dir, 'Temp');
  const captures = path.join(dir, 'captures');
  for (const folder of [save, inbox, temp, captures]) {
    mkdirSync(folder, { recursive: true });
  }
  const setting = { place: 'folder' as SavePlace, saveDir: save };
  const queue = new ToolQueue({
    handlers: new Map([
      ['echo', echoTool],
      ['join', joinTool],
      ['rename', renameTool],
    ]),
    getFfmpeg: () => null,
    getOutputDir: () => setting.saveDir,
    savePlace: () => setting.place,
    temporary: (folder) => isInside(folder, temp),
    cleared: inFolder(captures),
  });
  const file = (folder: string, name: string) => {
    const at = path.join(folder, name);
    writeFileSync(at, name);
    return at;
  };
  return { dir, save, inbox, temp, captures, setting, queue, file };
}

/** Waits until every job of `jobs` has ended. */
function ended(queue: ToolQueue, jobs: ToolJob[]): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      const all = jobs.map((job) => queue.list().find((j) => j.id === job.id));
      if (all.every((job) => job && ['done', 'failed'].includes(job.status))) {
        queue.off('job-updated', check);
        resolve();
      }
    };
    queue.on('job-updated', check);
    check();
  });
}

describe('where a run would save, asked before it starts', () => {
  test('beside a file, or in the save folder, as Save Results says', () => {
    const w = world();
    const input = w.file(w.inbox, 'notes.txt');
    assert.deepEqual(w.queue.savesTo([input], 'echo'), [
      { input, to: 'download-folder', why: 'setting' },
    ]);
    w.setting.place = 'beside';
    assert.deepEqual(w.queue.savesTo([input], 'echo'), [
      { input, to: 'beside' },
    ]);
  });

  test('a link, a pasted file and a capture go to the save folder, saying why', () => {
    const w = world();
    w.setting.place = 'beside';
    const link = 'https://a.test/video';
    const pasted = w.file(w.temp, 'Pasted.png');
    const capture = w.file(w.captures, 'Screenshot.png');
    assert.deepEqual(w.queue.savesTo([link, pasted, capture], 'echo'), [
      { input: link, to: 'download-folder', why: 'link' },
      { input: pasted, to: 'download-folder', why: 'temporary' },
      { input: capture, to: 'download-folder', why: 'cleared' },
    ]);
  });

  test('a file in the save folder has its results there, with nothing to explain', () => {
    const w = world();
    w.setting.place = 'beside';
    const downloaded = w.file(w.save, 'clip.mp4');
    assert.deepEqual(w.queue.savesTo([downloaded], 'echo'), [
      { input: downloaded, to: 'download-folder' },
    ]);
  });

  test('a folder that can’t be written in sends them to the save folder', () => {
    const w = world();
    w.setting.place = 'beside';
    const locked = path.join(w.dir, 'Locked');
    mkdirSync(locked);
    const input = w.file(locked, 'a.txt');
    const queue = new ToolQueue({
      handlers: new Map([['echo', echoTool]]),
      getFfmpeg: () => null,
      getOutputDir: () => w.save,
      savePlace: () => 'beside',
      canWrite: (folder) => path.basename(folder) !== 'Locked',
    });
    assert.deepEqual(queue.savesTo([input], 'echo'), [
      { input, to: 'download-folder', why: 'unwritable' },
    ]);
    // A file in a folder that isn't there at all.
    const gone = path.join(w.dir, 'Gone', 'b.txt');
    assert.deepEqual(w.queue.savesTo([gone], 'echo'), [
      { input: gone, to: 'download-folder', why: 'unwritable' },
    ]);
  });

  test(
    'a real folder with no write permission sends them to the save folder',
    { skip: writesAnywhere && 'this user may write in any folder' },
    async () => {
      const w = world();
      w.setting.place = 'beside';
      const locked = path.join(w.dir, 'Locked');
      mkdirSync(locked);
      const input = w.file(locked, 'a.txt');
      chmodSync(locked, 0o555);
      assert.deepEqual(w.queue.savesTo([input], 'echo'), [
        { input, to: 'download-folder', why: 'unwritable' },
      ]);
      // And the run itself does as it was told.
      await ended(
        w.queue,
        w.queue.run('echo', { files: [input], links: [], values: {} }),
      );
      assert.deepEqual(readdirSync(locked), ['a.txt']);
      assert.deepEqual(readdirSync(w.save), ['a words.txt']);
    },
  );

  test('a mixed set answers for each, in order', () => {
    const w = world();
    w.setting.place = 'beside';
    const mine = w.file(w.inbox, 'a.txt');
    const pasted = w.file(w.temp, 'b.txt');
    const link = 'https://a.test/c';
    assert.deepEqual(w.queue.savesTo([mine, pasted, link], 'echo'), [
      { input: mine, to: 'beside' },
      { input: pasted, to: 'download-folder', why: 'temporary' },
      { input: link, to: 'download-folder', why: 'link' },
    ]);
  });

  test('a tool that takes its files together decides for them together', () => {
    const w = world();
    w.setting.place = 'beside';
    const a = w.file(w.inbox, 'a.txt');
    const other = path.join(w.dir, 'Other');
    mkdirSync(other);
    const b = w.file(other, 'b.txt');
    assert.deepEqual(w.queue.savesTo([a, b], 'join'), [
      { input: a, to: 'download-folder', why: 'split' },
      { input: b, to: 'download-folder', why: 'split' },
    ]);
    // Without the tool, each is taken on its own.
    assert.deepEqual(w.queue.savesTo([a, b]), [
      { input: a, to: 'beside' },
      { input: b, to: 'beside' },
    ]);
  });

  test('a tool that changes files where they are saves nothing elsewhere', () => {
    const w = world();
    const input = w.file(w.inbox, 'a.txt');
    assert.deepEqual(w.queue.savesTo([input], 'rename'), [
      { input, to: 'beside', why: 'in-place' },
    ]);
  });

  test('a tool that isn’t there is refused', () => {
    const w = world();
    assert.throws(
      () => w.queue.savesTo([w.file(w.inbox, 'a.txt')], 'nope'),
      /isn't connected/,
    );
  });

  test('a folder reached by a link is the folder it leads to', () => {
    const w = world();
    w.setting.place = 'beside';
    const linked = path.join(w.dir, 'Linked');
    symlinkSync(w.captures, linked);
    const input = w.file(linked, 'Screenshot.png');
    assert.deepEqual(w.queue.savesTo([input], 'echo'), [
      { input, to: 'download-folder', why: 'cleared' },
    ]);
  });

  test('nothing is made or written: not even a save folder that isn’t there', () => {
    const w = world();
    w.setting.saveDir = path.join(w.dir, 'Not Yet');
    const input = w.file(w.inbox, 'a.txt');
    for (const place of ['folder', 'beside'] as const) {
      w.setting.place = place;
      w.queue.savesTo([input, 'https://a.test/x'], 'echo');
    }
    assert.equal(existsSync(w.setting.saveDir), false);
    assert.deepEqual(readdirSync(w.inbox), ['a.txt']);
    assert.deepEqual(w.queue.list(), []);
  });

  test('says where the run then saves, each way', async () => {
    for (const place of ['folder', 'beside'] as const) {
      const w = world();
      w.setting.place = place;
      const input = w.file(w.inbox, 'a.txt');
      const [said] = w.queue.savesTo([input], 'echo');
      await ended(
        w.queue,
        w.queue.run('echo', { files: [input], links: [], values: {} }),
      );
      const where = said.to === 'beside' ? w.inbox : w.save;
      assert.ok(
        readdirSync(where).includes('a words.txt'),
        `saved where it was said for ${place}`,
      );
    }
  });
});
