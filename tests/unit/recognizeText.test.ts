// SPDX-License-Identifier: GPL-3.0-or-later
// Text recognition is tried once more by itself when the recognizer wasn't
// ready, for Extract Text and for what reads captures and screenshots
// alike; never for a run that was cancelled, a picture that can't be read
// or an engine that isn't there.
import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';

import { EngineError, Engines, setEngines } from '../../src/engines';
import {
  RECOGNIZE_AGAIN_MS,
  recognizeText,
  recognizerNotReady,
} from '../../src/engines/recognizeText';
import {
  HELPER_TOO_LONG,
  HelperError,
  type HelperRun,
} from '../../src/helper/run';
import { pictureReader } from '../../src/launcher/screenshots/read';

/** What macOS says when its recognizer fails to get ready, as the helper
 *  passes it on. */
const notReady = () =>
  new HelperError(
    'failed',
    "macOS couldn't read the text in this picture. Try again.",
    'recognize-text: e5rtError("e5rt_execution_stream_operation_create_precompiled_compute_operation_with_options call failed", 13)\n',
  );

const found = {
  pages: [
    {
      lines: [{ text: 'Offlane', box: [0, 0, 1, 1], confidence: 1 }],
      language: null,
    },
  ],
};

/** Engines whose macOS one gives each of `answers` in turn, an error by
 *  failing with it; with every request it was sent. */
function answering(...answers: unknown[]) {
  const asked: unknown[] = [];
  setEngines(
    new Engines({
      tools: [],
      mac: () => ({ status: 'unknown' }) as never,
      run: (async (command: string, input: unknown) => {
        asked.push({ command, input });
        const answer = answers[asked.length - 1];
        if (answer instanceof Error) throw answer;
        return answer;
      }) as unknown as HelperRun,
    }),
  );
  return asked;
}

const input = { images: ['/d/a.png'], languages: 'auto' as const };

afterEach(() => setEngines(null));

describe('which failures are the recognizer’s', () => {
  test('macOS’s own error, or a model that isn’t ready', () => {
    assert.equal(recognizerNotReady(notReady()), true);
    for (const said of [
      'Error Domain=com.apple.CoreML Code=0 "Failed to build the model"',
      'Error Domain=com.apple.vis Code=9 "Could not create inference context"',
    ]) {
      assert.equal(
        recognizerNotReady(new HelperError('failed', 'No.', said)),
        true,
      );
    }
    assert.equal(
      recognizerNotReady(new HelperError('model-not-ready', 'Not yet.')),
      true,
    );
  });

  test('nothing else is', () => {
    const { stderr } = notReady();
    for (const error of [
      // An earlier picture's trouble never excuses these.
      new HelperError('cancelled', 'Cancelled.', stderr),
      new HelperError('unreadable', 'This picture can’t be read.', stderr),
      new HelperError('unsupported-os', 'Not here.', stderr),
      new HelperError('language-missing', 'No.', stderr),
      new HelperError('failed', 'The Mac helper stopped unexpectedly.'),
      new HelperError('failed', HELPER_TOO_LONG, stderr),
      new EngineError('Tesseract isn’t downloaded yet.'),
      new Error('e5rt'),
      null,
    ]) {
      assert.equal(recognizerNotReady(error), false, String(error));
    }
  });
});

describe('recognizing text', () => {
  test('is tried once more, with the same request', async () => {
    const first = notReady();
    const asked = answering(first, found);
    const told: unknown[] = [];
    const result = await recognizeText('macos', input, {}, (error) => {
      told.push(error);
      assert.equal(asked.length, 1);
    });
    assert.deepEqual(result, found);
    assert.deepEqual(told, [first]);
    assert.deepEqual(asked, [
      { command: 'recognize-text', input },
      { command: 'recognize-text', input },
    ]);
  });

  test('a second failure is the last', async () => {
    const second = notReady();
    const asked = answering(notReady(), second, found);
    await assert.rejects(recognizeText('macos', input), (error) => {
      assert.equal(error, second);
      return true;
    });
    assert.equal(asked.length, 2);
  });

  test('another error isn’t tried again', async () => {
    const asked = answering(new HelperError('unreadable', 'No.'), found);
    await assert.rejects(
      recognizeText('macos', input, {}, () => assert.fail('Tried again.')),
      { code: 'unreadable' },
    );
    assert.equal(asked.length, 1);
  });

  test('cancelling cuts the wait short', async () => {
    const asked = answering(notReady(), found);
    const stop = new AbortController();
    let waited = false;
    let whole: ReturnType<typeof setTimeout> | undefined;
    await assert.rejects(
      recognizeText('macos', input, { signal: stop.signal }, () => {
        // Timers go off in order, so the first is before the whole wait
        // is over, however busy the machine.
        setTimeout(() => stop.abort(), 20);
        whole = setTimeout(() => (waited = true), RECOGNIZE_AGAIN_MS);
      }),
      { code: 'cancelled' },
    );
    clearTimeout(whole);
    assert.equal(waited, false);
    assert.equal(asked.length, 1);
  });

  test('a run cancelled as it failed isn’t tried again', async () => {
    const stop = new AbortController();
    const asked = answering(notReady(), found);
    const run = recognizeText('macos', input, { signal: stop.signal }, () =>
      assert.fail('Tried again.'),
    );
    stop.abort();
    await assert.rejects(run);
    assert.equal(asked.length, 1);
  });
});

describe('reading a capture or a screenshot', () => {
  test('is tried once more on macOS’s engine, and logged', async (t) => {
    const warned = t.mock.method(console, 'warn', () => {});
    // Tesseract, tried in between, isn't downloaded here.
    const asked = answering(notReady(), found);
    assert.deepEqual(
      await pictureReader()('/d/a.png', new AbortController().signal),
      { ok: true, text: 'Offlane', engine: 'macos' },
    );
    assert.equal(asked.length, 2);
    assert.equal(warned.mock.callCount(), 1);
    const said = String(warned.mock.calls[0].arguments[0]);
    assert.match(said, /It is tried once more\.$/);
    // Which picture it was is the person's own.
    assert.doesNotMatch(said, /a\.png/);
  });

  test('Tesseract, where it can, reads it first, with no wait', async () => {
    const asked: string[] = [];
    const read = pictureReader(async (engine) => {
      asked.push(engine);
      if (engine === 'macos') throw notReady();
      return found as never;
    });
    assert.deepEqual(await read('/d/a.png', new AbortController().signal), {
      ok: true,
      text: 'Offlane',
      engine: 'tesseract',
    });
    assert.deepEqual(asked, ['macos', 'tesseract']);
  });

  test('a second failure is the last, and cancelling ends the wait', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const asked = answering(notReady(), notReady(), found);
    assert.deepEqual(
      await pictureReader()('/d/a.png', new AbortController().signal),
      { ok: false, blame: 'picture' },
    );
    assert.equal(asked.length, 2);

    const later = answering(notReady(), found);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 20);
    const outcome = await pictureReader()('/d/a.png', stop.signal);
    assert.equal(outcome.ok, false);
    assert.equal(later.length, 1);
  });
});
