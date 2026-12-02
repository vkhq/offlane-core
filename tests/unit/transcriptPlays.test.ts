import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { type ToolHandler, ToolQueue } from '../../main/tools/queue';
import {
  type Cue,
  cueAt,
  lineAfterKey,
  parseCues,
  playsSource,
} from '../../shared/textResult';
import type { ToolJob } from '../../shared/tools';

// The temporary folder is reached through a link on macOS.
const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'plays-')));
after(() => rmSync(dir, { recursive: true, force: true }));

const cue = (start: number, end: number, text = 'words'): Cue => ({
  start,
  end,
  text,
});

describe('playsSource', () => {
  test('a transcript plays the file it was made from', () => {
    assert.equal(playsSource('transcribe'), true);
  });

  test('text made from text has no source to play', () => {
    for (const tool of ['extract-text', 'translate', 'summarize', '']) {
      assert.equal(playsSource(tool), false, tool);
    }
  });
});

describe('cueAt', () => {
  const cues = [cue(0, 2), cue(2, 4.5), cue(6, 9)];

  test('the cue whose time it is, from its start up to its end', () => {
    assert.equal(cueAt(cues, 0), 0);
    assert.equal(cueAt(cues, 1.99), 0);
    assert.equal(cueAt(cues, 2), 1);
    assert.equal(cueAt(cues, 8.9), 2);
  });

  test('none in a pause, before the first or after the last', () => {
    assert.equal(cueAt(cues, 5), null);
    assert.equal(cueAt(cues, 9), null);
    assert.equal(cueAt(cues, 120), null);
    assert.equal(cueAt([cue(3, 5)], 1), null);
    assert.equal(cueAt([], 1), null);
  });

  test('of cues that overlap, the one that started last', () => {
    assert.equal(cueAt([cue(0, 10), cue(3, 5)], 4), 1);
    assert.equal(cueAt([cue(0, 10), cue(3, 5)], 6), 0);
  });

  test('a cue with no length is heard at its start', () => {
    assert.equal(cueAt([cue(4, 4)], 4), 0);
  });

  test('works on the cues a transcript file is read into', () => {
    const cues = parseCues(
      '1\n00:00:01,000 --> 00:00:03,000\nFirst\n\n2\n00:00:03,500 --> 00:00:05,000\nSecond\n',
    );
    assert.equal(cues[cueAt(cues, 4)!].text, 'Second');
  });
});

describe('lineAfterKey', () => {
  test('↑ and ↓ move one line, and stop at either end', () => {
    assert.equal(lineAfterKey(3, 'ArrowDown', 10), 4);
    assert.equal(lineAfterKey(3, 'ArrowUp', 10), 2);
    assert.equal(lineAfterKey(0, 'ArrowUp', 10), 0);
    assert.equal(lineAfterKey(9, 'ArrowDown', 10), 9);
  });

  test('Home and End go to the first and last', () => {
    assert.equal(lineAfterKey(5, 'Home', 10), 0);
    assert.equal(lineAfterKey(5, 'End', 10), 9);
  });

  test('other keys, and no lines, move nowhere', () => {
    assert.equal(lineAfterKey(3, 'Enter', 10), null);
    assert.equal(lineAfterKey(3, ' ', 10), null);
    assert.equal(lineAfterKey(3, 'ArrowLeft', 10), null);
    assert.equal(lineAfterKey(0, 'ArrowDown', 0), null);
  });

  test('a line past the end (Show All taken back) counts from the last', () => {
    assert.equal(lineAfterKey(40, 'ArrowUp', 10), 8);
    assert.equal(lineAfterKey(-2, 'ArrowDown', 10), 1);
  });
});

describe('ToolQueue.sourceOf', () => {
  const srt = '1\n00:00:00,000 --> 00:00:02,000\nHello\n';
  /** A tool that writes `ext` (or fails), as a transcript would. */
  const writes = (ext: string, fails = false): ToolHandler => ({
    options: {},
    async run(context) {
      if (fails) throw new Error('No speech was heard.');
      writeFileSync(context.outputPath('', ext), srt);
    },
  });

  const queueOf = (file?: string, handlers?: Map<string, ToolHandler>) =>
    new ToolQueue({
      handlers:
        handlers ??
        new Map([
          ['transcribe', writes('srt')],
          ['translate', writes('srt')],
          ['failing', writes('srt', true)],
        ]),
      getFfmpeg: () => null,
      getOutputDir: () => dir,
      ...(file && { file }),
    });

  async function ran(queue: ToolQueue, toolId: string, input: string) {
    const [job] = queue.run(toolId, { files: [input], links: [], values: {} });
    return new Promise<ToolJob>((resolve) => {
      const check = () => {
        const now = queue.list().find((one) => one.id === job.id)!;
        if (now.status !== 'queued' && now.status !== 'running') {
          queue.off('job-updated', check);
          resolve(now);
        }
      };
      queue.on('job-updated', check);
      check();
    });
  }

  const sound = path.join(dir, 'Harbour Tour.wav');
  writeFileSync(sound, 'not really a sound');

  test('a finished transcript gives the file it was made from', async () => {
    const queue = queueOf();
    const job = await ran(queue, 'transcribe', sound);
    assert.equal(job.status, 'done');
    assert.equal(queue.sourceOf(job.id), sound);
  });

  test('nothing for text made by another tool, from text', async () => {
    const queue = queueOf();
    const job = await ran(queue, 'translate', sound);
    assert.equal(job.status, 'done');
    assert.equal(queue.sourceOf(job.id), undefined);
  });

  test('nothing for a transcript without times, a failed run, or an unknown id', async () => {
    const handlers = new Map([
      ['transcribe', writes('txt')],
      ['failing', writes('srt', true)],
    ]);
    const queue = queueOf(undefined, handlers);
    const plain = await ran(queue, 'transcribe', sound);
    assert.equal(plain.status, 'done');
    assert.equal(queue.sourceOf(plain.id), undefined);
    const failed = await ran(queue, 'failing', sound);
    assert.equal(failed.status, 'failed');
    assert.equal(queue.sourceOf(failed.id), undefined);
    assert.equal(queue.sourceOf('no-such-run'), undefined);
  });

  test('still known for a run kept from before', async () => {
    const file = path.join(dir, 'runs.json');
    const job = await ran(queueOf(file), 'transcribe', sound);
    assert.equal(queueOf(file).sourceOf(job.id), sound);
  });

  test('nothing once the run is taken off the list', async () => {
    const queue = queueOf();
    const job = await ran(queue, 'transcribe', sound);
    queue.remove(job.id);
    assert.equal(queue.sourceOf(job.id), undefined);
  });
});
