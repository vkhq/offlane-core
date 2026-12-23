// SPDX-License-Identifier: GPL-3.0-or-later
// When Extract Text's card says that text recognition is getting ready:
// soon while the engine has yet to answer once, later once it has, at once
// when a failed start is tried again, and never after the run has ended.
// The clock is a fake, and so is the engine, which answers when a test
// says so.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test, type TestContext } from 'node:test';

import type { HelperResults } from '../../shared/helper/protocol';
import { Engines, setEngines } from '../../src/engines';
import {
  HelperError,
  type HelperRun,
  type HelperRunOptions,
} from '../../src/helper/run';
import type { ToolHandler } from '../../src/tools/queue';
import handler, {
  GETTING_READY,
  GETTING_READY_AGAIN_MS,
  GETTING_READY_FIRST,
  GETTING_READY_MS,
} from '../../tools/text/extract-text/handler';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'text-ready-')));
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => setEngines(null));

// The start of a JPEG is enough: the engine that would read it is a fake.
const picture = path.join(root, 'Page.jpg');
writeFileSync(picture, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]));

type Read = HelperResults['recognize-text'];
const read: Read = {
  pages: [
    { lines: [{ text: 'Offlane', box: [0.1, 0.1, 0.8, 0.1], confidence: 1 }] },
  ],
} as Read;

/** A request the fake engine was given, for the test to answer. */
type Asked = {
  options: HelperRunOptions;
  answer: () => void;
  fail: (error: HelperError) => void;
};

/** Lets what is under way go on, on the real clock, until `ready`. */
async function until(ready: () => boolean) {
  const end = Date.now() + 20_000;
  while (!ready()) {
    assert.ok(Date.now() < end, 'It never came to that.');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

let made = 0;

/** Starts Extract Text on a picture with the clock stopped, and waits for
 *  it to ask the engine, which has answered before if `answered`. */
async function start(t: TestContext, { answered }: { answered: boolean }) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const asked: Asked[] = [];
  const engines = new Engines({
    tools: [],
    mac: () => ({}) as never,
    run: ((_command, _request, options = {}) =>
      new Promise((resolve, reject) => {
        options.signal?.addEventListener('abort', () =>
          reject(new HelperError('cancelled', 'Cancelled.')),
        );
        asked.push({
          options,
          answer: () => resolve(read as never),
          fail: reject,
        });
      })) as HelperRun,
  });
  setEngines(engines);
  /** Another run has the engine answer once. */
  const answerAnother = async () => {
    const other = engines.run('text', 'macos', {
      command: 'recognize-text',
      input: { images: [picture], languages: 'auto' },
    });
    asked.pop()!.answer();
    await other;
  };
  if (answered) await answerAnother();

  const steps: (string | null)[] = [];
  const cancel = new AbortController();
  made += 1;
  const out = path.join(root, `Page-${made}.txt`);
  const done = (handler as unknown as ToolHandler).run({
    input: picture,
    inputs: [picture],
    values: {
      engine: 'macos',
      language: '',
      format: 'Plain Text',
      keepLineBreaks: false,
      password: '',
    },
    signal: cancel.signal,
    progress: () => {},
    note: () => {},
    step: (text: string | null) => steps.push(text),
    outputPath: () => out,
  } as never);
  // Awaited by each test in its own time; a rejection is still its own.
  const ended = Promise.resolve(done).then(
    () => 'done',
    () => 'failed',
  );
  await until(() => asked.length === 1);
  return {
    asked,
    steps,
    cancel,
    ended,
    answerAnother,
    /** Moves the clock on. */
    tick: (ms: number) => t.mock.timers.tick(ms),
  };
}

describe('when the card says text recognition is getting ready', () => {
  test('after a second, until the engine has answered once', async (t) => {
    const run = await start(t, { answered: false });
    run.tick(GETTING_READY_MS - 1);
    assert.deepEqual(run.steps, []);
    run.tick(1);
    assert.deepEqual(run.steps, [GETTING_READY_FIRST]);
    run.asked[0].answer();
    assert.equal(await run.ended, 'done');
    assert.deepEqual(run.steps, [GETTING_READY_FIRST, null]);
  });

  test('after five seconds, once the engine has answered', async (t) => {
    const run = await start(t, { answered: true });
    run.tick(GETTING_READY_MS);
    assert.deepEqual(run.steps, []);
    run.tick(GETTING_READY_AGAIN_MS - GETTING_READY_MS - 1);
    assert.deepEqual(run.steps, []);
    run.tick(1);
    assert.deepEqual(run.steps, [GETTING_READY]);
    run.asked[0].answer();
    assert.equal(await run.ended, 'done');
    assert.deepEqual(run.steps, [GETTING_READY, null]);
  });

  test('later too when another run got its first answer meanwhile', async (t) => {
    const run = await start(t, { answered: false });
    run.tick(GETTING_READY_MS - 1);
    await run.answerAnother();
    run.tick(1);
    assert.deepEqual(run.steps, []);
    run.tick(GETTING_READY_AGAIN_MS - GETTING_READY_MS);
    assert.deepEqual(run.steps, [GETTING_READY]);
    run.asked[0].answer();
    assert.equal(await run.ended, 'done');
  });

  for (const answered of [false, true]) {
    const which = answered ? 'has answered' : 'has yet to answer';
    const words = answered ? GETTING_READY : GETTING_READY_FIRST;

    test(`at once for a second try, when the engine ${which}`, async (t) => {
      t.mock.method(console, 'warn', () => {});
      const run = await start(t, { answered });
      run.asked[0].fail(new HelperError('model-not-ready', 'Not ready.'));
      // The clock hasn't moved at all.
      await until(() => run.steps.length > 0);
      assert.deepEqual(run.steps, [words]);
      // The words are said once: no timer says them again.
      run.tick(GETTING_READY_MS);
      assert.deepEqual(run.steps, [words]);
      run.cancel.abort();
      assert.equal(await run.ended, 'failed');
      run.tick(GETTING_READY_AGAIN_MS * 2);
      assert.deepEqual(run.steps, [words, null]);
    });

    // Before the first timer is due, and after it, when the engine has
    // answered and a second one waits.
    for (const before of answered
      ? [0, GETTING_READY_MS]
      : [GETTING_READY_MS - 1]) {
      const when = `${before} ms in, when the engine ${which}`;

      test(`never once the run has ended, ${when}`, async (t) => {
        const run = await start(t, { answered });
        run.tick(before);
        run.asked[0].answer();
        assert.equal(await run.ended, 'done');
        run.tick(GETTING_READY_AGAIN_MS * 2);
        assert.deepEqual(run.steps, []);
      });

      test(`never once the run is cancelled, ${when}`, async (t) => {
        const run = await start(t, { answered });
        run.tick(before);
        run.cancel.abort();
        assert.equal(await run.ended, 'failed');
        run.tick(GETTING_READY_AGAIN_MS * 2);
        assert.deepEqual(run.steps, []);
      });

      test(`never once a page is read, ${when}`, async (t) => {
        const run = await start(t, { answered });
        run.tick(before);
        run.asked[0].options.onProgress?.(0.5);
        run.tick(GETTING_READY_AGAIN_MS * 2);
        assert.deepEqual(run.steps, []);
        run.asked[0].answer();
        assert.equal(await run.ended, 'done');
      });
    }
  }
});
