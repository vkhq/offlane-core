import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { writeOutput, workFolderPrefix } from '../../main/tools/output';
import { ToolQueue, type ToolHandler } from '../../main/tools/queue';
import { defineOptions } from '../../shared/tools';
import type { ToolJob } from '../../shared/tools';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'tool-output-')));
after(() => rmSync(root, { recursive: true, force: true }));

let folders = 0;
/** A new save folder, and a context that names outputs in it as the
 *  queue does: never a name that is taken. */
function saveFolder() {
  const dir = path.join(root, `save-${folders++}`);
  mkdirSync(dir);
  const reserved: string[] = [];
  const signal = new AbortController();
  const context = {
    signal: signal.signal,
    outputPath: (suffix: string, ext: string) => {
      let candidate = path.join(dir, `photo${suffix}.${ext}`);
      for (
        let n = 2;
        existsSync(candidate) || reserved.includes(candidate);
        n++
      ) {
        candidate = path.join(dir, `photo${suffix} (${n}).${ext}`);
      }
      reserved.push(candidate);
      return candidate;
    },
  };
  return { dir, context, reserved, cancel: () => signal.abort() };
}

/** What is in a folder, without its own temporary folders' leftovers. */
const listed = (dir: string) => readdirSync(dir).sort();

describe('saving an output', () => {
  test('made in a temporary folder beside it, then moved into place', async () => {
    const { dir, context } = saveFolder();
    let workedIn = '';
    const saved = await writeOutput(context, '-small', 'png', async (work) => {
      workedIn = work;
      assert.equal(path.dirname(work), dir);
      assert.ok(path.basename(work).startsWith(workFolderPrefix));
      const file = path.join(work, 'out.png');
      writeFileSync(file, 'picture');
      return { file, ext: 'png' };
    });
    assert.equal(saved, path.join(dir, 'photo-small.png'));
    assert.equal(readFileSync(saved!, 'utf8'), 'picture');
    assert.ok(!existsSync(workedIn));
    assert.deepEqual(listed(dir), ['photo-small.png']);
  });

  test('never over a file that is there, even one that came meanwhile', async () => {
    const { dir, context } = saveFolder();
    writeFileSync(path.join(dir, 'photo.png'), 'original');
    const saved = await writeOutput(context, '', 'png', async (work) => {
      // Something takes the name it was given while it works.
      writeFileSync(path.join(dir, 'photo (2).png'), 'someone else');
      const file = path.join(work, 'out.png');
      writeFileSync(file, 'new');
      return { file, ext: 'png' };
    });
    assert.equal(readFileSync(path.join(dir, 'photo.png'), 'utf8'), 'original');
    assert.equal(
      readFileSync(path.join(dir, 'photo (2).png'), 'utf8'),
      'someone else',
    );
    assert.equal(saved, path.join(dir, 'photo (3).png'));
    assert.equal(readFileSync(saved!, 'utf8'), 'new');
  });

  test('another extension than first thought gets a name of its own', async () => {
    const { dir, context } = saveFolder();
    const saved = await writeOutput(context, '', 'jpg', async (work) => {
      const file = path.join(work, 'out.png');
      writeFileSync(file, 'png really');
      return { file, ext: 'png' };
    });
    assert.equal(saved, path.join(dir, 'photo.png'));
    assert.deepEqual(listed(dir), ['photo.png']);
  });

  test('nothing made, a failure or a cancel leaves nothing behind', async () => {
    const { dir, context, cancel } = saveFolder();
    assert.equal(await writeOutput(context, '', 'png', async () => null), null);
    await assert.rejects(
      writeOutput(context, '', 'png', async (work) => {
        writeFileSync(path.join(work, 'half.png'), 'half');
        throw new Error('This image is damaged or incomplete.');
      }),
      /damaged/,
    );
    await assert.rejects(
      writeOutput(context, '', 'png', async (work) => {
        const file = path.join(work, 'out.png');
        writeFileSync(file, 'done, but cancelled');
        cancel();
        return { file, ext: 'png' };
      }),
      /Cancelled/,
    );
    // A file from anywhere but its own folder is never moved.
    const elsewhere = path.join(root, 'elsewhere.png');
    writeFileSync(elsewhere, 'not yours');
    const { context: fresh, dir: freshDir } = saveFolder();
    await assert.rejects(
      writeOutput(fresh, '', 'png', async () => ({
        file: elsewhere,
        ext: 'png',
      })),
      /wrong place/,
    );
    assert.deepEqual(listed(dir), []);
    assert.deepEqual(listed(freshDir), []);
    assert.ok(existsSync(elsewhere));
  });

  test('a full disk is said plainly, without FFmpeg’s path', async () => {
    const { context } = saveFolder();
    await assert.rejects(
      writeOutput(context, '', 'mp4', async (work) => {
        throw new Error(
          `Error writing trailer of ${work}/video.mp4: No space left on device`,
        );
      }),
      (error: Error) =>
        error.message === 'There isn’t enough free space to save it.',
    );
    // Anything else is passed on as it is.
    await assert.rejects(
      writeOutput(context, '', 'mp4', async () => {
        throw new Error('This video has no sound.');
      }),
      /^Error: This video has no sound\.$/,
    );
  });

  test('a save folder that is gone says so, without its path', async () => {
    const { dir, context } = saveFolder();
    rmSync(dir, { recursive: true });
    await assert.rejects(
      writeOutput(context, '', 'png', async () => null),
      (error: Error) =>
        error.message === 'The save folder isn’t there any more.',
    );
  });
});

describe('a job that ends done with no output', () => {
  const settled = (queue: ToolQueue, id: string) =>
    new Promise<ToolJob>((resolve) => {
      const check = (job: ToolJob) => {
        if (job.id === id && !['queued', 'running'].includes(job.status)) {
          queue.off('job-updated', check);
          resolve(job);
        }
      };
      queue.on('job-updated', check);
    });

  test('is done, with no outputs and no size, and its note', async () => {
    const dir = path.join(root, 'queue-out');
    mkdirSync(dir);
    const input = path.join(root, 'input.png');
    writeFileSync(input, 'x');
    const handler: ToolHandler = {
      options: defineOptions({}),
      run: async (context) => {
        // A name asked for, then nothing worth keeping.
        await writeOutput(context, '-compressed', 'png', async () => null);
        context.note('Already as small as it gets.');
      },
    };
    const file = path.join(root, 'jobs.json');
    const queue = new ToolQueue({
      handlers: new Map([['compress-images', handler]]),
      getFfmpeg: () => null,
      getOutputDir: () => dir,
      file,
    });
    const [job] = queue.run('compress-images', {
      files: [input],
      links: [],
      values: {},
    });
    const done = await settled(queue, job.id);
    assert.equal(done.status, 'done');
    assert.deepEqual(done.outputs, []);
    assert.equal(done.outputSize, undefined);
    assert.equal(done.note, 'Already as small as it gets.');
    assert.deepEqual(queue.outputsOf(job.id), []);
    assert.equal(
      queue.inputOf(path.join(dir, 'input-compressed.png')),
      undefined,
    );
    assert.deepEqual(listed(dir), []);
    // Still listed after a restart.
    const again = new ToolQueue({
      handlers: new Map([['compress-images', handler]]),
      getFfmpeg: () => null,
      getOutputDir: () => dir,
      file,
    });
    const kept = again.list().find((one) => one.id === job.id);
    assert.equal(kept?.status, 'done');
    assert.deepEqual(kept?.outputs, []);
  });
});
