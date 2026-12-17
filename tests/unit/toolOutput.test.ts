import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  plainFileError,
  writeOutput,
  workFolderPrefix,
} from '../../src/tools/output';
import { ToolQueue, type ToolHandler } from '../../src/tools/queue';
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
        error.message === 'The Download Folder isn’t there any more.',
    );
  });

  test('a folder it may not write in is named as Settings names it', () => {
    for (const code of ['EACCES', 'EPERM', 'EROFS']) {
      assert.equal(
        plainFileError({ code }).message,
        'Offlane isn’t allowed to save in the Download Folder.',
        code,
      );
    }
    for (const code of ['ENOENT', 'ENOTDIR']) {
      assert.equal(
        plainFileError({ code }).message,
        'The Download Folder isn’t there any more.',
        code,
      );
    }
  });
});

describe('an output’s permissions', () => {
  /** Saves a file made with `mode`, under the umask `mask`; the saved
   *  file's permissions. */
  async function savedMode(mode: number, mask: number): Promise<number> {
    const { dir, context } = saveFolder();
    const before = process.umask(mask);
    try {
      const saved = await writeOutput(context, '', 'pdf', async (work) => {
        const file = path.join(work, 'out.pdf');
        writeFileSync(file, '%PDF-1.7\n');
        // As a program may leave a file: whatever its own mode was.
        chmodSync(file, mode);
        return { file, ext: 'pdf' };
      });
      // Nothing is left beside it from learning the umask.
      assert.deepEqual(listed(dir), ['photo.pdf']);
      return statSync(saved!).mode & 0o7777;
    } finally {
      process.umask(before);
    }
  }

  test('are a new file’s, not those of a temporary file readable by its owner alone', async () => {
    assert.equal(await savedMode(0o600, 0o022), 0o644);
    assert.equal(await savedMode(0o400, 0o022), 0o644);
  });

  test('follow the umask', async () => {
    assert.equal(await savedMode(0o600, 0o027), 0o640);
    assert.equal(await savedMode(0o666, 0o077), 0o600);
    assert.equal(await savedMode(0o644, 0o002), 0o664);
  });

  test('keep a file that could be run runnable, as the umask allows', async () => {
    assert.equal(await savedMode(0o700, 0o022), 0o755);
    assert.equal(await savedMode(0o644, 0o022), 0o644);
    // Nothing more than a file's own permissions is kept.
    assert.equal(await savedMode(0o4755, 0o022), 0o755);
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

describe('names while jobs run at once', () => {
  const run = async (files: string[], act: ToolHandler['run']) => {
    const dir = path.join(root, `save-${folders++}`);
    mkdirSync(dir);
    const queue = new ToolQueue({
      handlers: new Map([['tool', { options: defineOptions({}), run: act }]]),
      getFfmpeg: () => null,
      getOutputDir: () => dir,
    });
    const inputs = files.map((name) => {
      const file = path.join(root, name);
      writeFileSync(file, name);
      return file;
    });
    queue.run('tool', { files: inputs, links: [], values: {} });
    const busy = () =>
      queue
        .list()
        .some(({ status }) => status === 'queued' || status === 'running');
    for (let n = 0; busy() && n < 200; n++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const jobs = queue.list().toSorted((a, b) => (a.input < b.input ? -1 : 1));
    return { dir, jobs };
  };
  const pause = () => new Promise((resolve) => setTimeout(resolve, 40));

  test('two pictures of one name get a name each', async () => {
    const { dir, jobs } = await run(
      ['Pic.bmp', 'pic.heic'],
      async (context) => {
        await writeOutput(context, '', 'jpg', async (work) => {
          await pause();
          const file = path.join(work, 'out.jpg');
          writeFileSync(file, path.basename(context.input));
          return { file, ext: 'jpg' };
        });
      },
    );
    assert.deepEqual(
      jobs.map(({ input, outputs }) => [
        input,
        outputs.map((name) => readFileSync(path.join(dir, name), 'utf8')),
      ]),
      [
        ['Pic.bmp', ['Pic.bmp']],
        ['pic.heic', ['pic.heic']],
      ],
    );
  });

  test('a job that fails leaves a file that took its name', async () => {
    const { dir, jobs } = await run(['taken.png'], async (context) => {
      await writeOutput(context, '', 'jpg', async (work) => {
        writeFileSync(
          path.join(path.dirname(work), 'taken.jpg'),
          'someone else’s',
        );
        throw new Error('It went wrong.');
      });
    });
    assert.equal(jobs[0].status, 'failed');
    assert.equal(
      readFileSync(path.join(dir, 'taken.jpg'), 'utf8'),
      'someone else’s',
    );
  });

  test('a name lost to another file isn’t listed as made', async () => {
    const { jobs } = await run(['lost.png'], async (context) => {
      await writeOutput(context, '', 'jpg', async (work) => {
        writeFileSync(path.join(path.dirname(work), 'lost.jpg'), 'other');
        const file = path.join(work, 'out.jpg');
        writeFileSync(file, 'mine');
        return { file, ext: 'jpg' };
      });
    });
    assert.deepEqual(jobs[0].outputs, ['lost (2).jpg']);
  });
});
