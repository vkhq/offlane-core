import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  HelperError,
  HelperRunner,
  type HelperDeps,
  helperBinaryPath,
} from '../../../src/helper/run';
import type { HelperSegment } from '../../../shared/helper/protocol';

// The fake helper, run by this same Node, in a temporary folder of the
// tests' own. As it really is: macOS's is reached through a link.
const fake = path.resolve(__dirname, '../../fakes/helper.mjs');
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'helper-run-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const runners: HelperRunner[] = [];
after(() => {
  for (const runner of runners) runner.stop();
});

/** A runner on the fake, with a log of what it was sent. */
function fakeRunner(
  env: Record<string, string> = {},
  deps: Partial<HelperDeps> = {},
) {
  const log = path.join(root, `log-${++made}.txt`);
  const runner = new HelperRunner({
    program: () => ({ file: process.execPath, args: [fake] }),
    env: { FAKE_HELPER_LOG: log, ...env },
    ...deps,
  });
  runners.push(runner);
  const sent = () =>
    existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  return { runner, sent };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for `ready`, checking often, for at most `ms`. */
async function until(ready: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error('Waited too long.');
    await sleep(10);
  }
}

/** The error a promise rejects with. */
async function failure(promise: Promise<unknown>): Promise<HelperError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HelperError, String(error));
    return error;
  }
  throw new Error('Expected a rejection.');
}

const picture = path.join(root, 'picture.png');
const audio = path.join(root, 'audio.wav');
writeFileSync(picture, 'not really a picture');
writeFileSync(audio, 'not really audio');

describe('every command against the fake helper', () => {
  test('capabilities', async () => {
    const { runner } = fakeRunner();
    const caps = await runner.run('capabilities', {});
    assert.equal(caps.macos, '27.0.1');
    assert.equal(caps.model.availability, 'available');
  });

  test('recognize-text, with progress', async () => {
    const { runner } = fakeRunner();
    const progress: (number | null)[] = [];
    const result = await runner.run(
      'recognize-text',
      { images: [picture, picture], languages: ['en-US'] },
      { onProgress: (fraction) => progress.push(fraction) },
    );
    assert.equal(result.pages.length, 2);
    assert.equal(result.pages[0].lines[0].text, 'Offlane');
    assert.deepEqual(progress, [0.5, 1]);
  });

  test('lift-subject writes its picture', async () => {
    const { runner } = fakeRunner();
    const out = path.join(root, 'lifted.png');
    const result = await runner.run('lift-subject', {
      image: picture,
      out,
      crop: true,
    });
    // What isn't a PNG counts as 64 × 48; the subject is its middle half.
    assert.deepEqual(result, { width: 32, height: 24, subjects: 1 });
    assert.ok(readFileSync(out).subarray(1, 4).equals(Buffer.from('PNG')));
  });

  test('transcribe streams its segments before the result', async () => {
    const { runner } = fakeRunner();
    const segments: HelperSegment[] = [];
    const result = await runner.run(
      'transcribe',
      { audio, language: 'en-US' },
      { onSegment: (segment) => segments.push(segment), inputSeconds: 6 },
    );
    assert.deepEqual(result, { language: 'en-US', seconds: 6 });
    assert.deepEqual(
      segments.map((segment) => segment.text),
      ['Hello.', 'This is a test.', 'Goodbye.'],
    );
    assert.deepEqual(segments[1], {
      start: 2,
      end: 3.5,
      text: 'This is a test.',
    });
  });

  test('speech-language and translation-language', async () => {
    const { runner } = fakeRunner();
    assert.deepEqual(
      await runner.run('speech-language', {
        language: 'fr-FR',
        install: false,
      }),
      { status: 'downloadable' },
    );
    assert.deepEqual(
      await runner.run('speech-language', { language: 'fr-FR', install: true }),
      { status: 'installed' },
    );
    assert.deepEqual(
      await runner.run('speech-language', { language: 'xx', install: false }),
      { status: 'unsupported' },
    );
    assert.deepEqual(
      await runner.run('translation-language', {
        from: 'en',
        to: 'fr',
        install: false,
      }),
      { status: 'installed' },
    );
  });

  test('translate, generate and count-tokens', async () => {
    const { runner } = fakeRunner();
    assert.deepEqual(
      await runner.run('translate', {
        from: null,
        to: 'fr',
        texts: ['a', 'b'],
      }),
      { from: 'en', texts: ['[fr] a', '[fr] b'] },
    );
    assert.deepEqual(
      await runner.run('generate', {
        instructions: 'Summarise.',
        prompt: 'A long text.',
        maxTokens: 100,
        temperature: 0,
      }),
      { text: 'Summary: A long text.' },
    );
    assert.deepEqual(await runner.run('count-tokens', { text: 'abcdefg' }), {
      tokens: 2,
    });
  });

  test('only what the protocol names is sent', async () => {
    const { runner, sent } = fakeRunner();
    await runner.run('lift-subject', {
      image: picture,
      out: path.join(root, 'only.png'),
      crop: false,
      secret: 'kept back',
    } as never);
    assert.equal(sent().length, 1);
    assert.ok(sent()[0].startsWith('lift-subject '));
    assert.ok(!sent()[0].includes('kept back'));
  });
});

describe('when the helper says no or goes wrong', () => {
  test('the helper’s own error comes back with its code', async () => {
    const { runner } = fakeRunner({ FAKE_HELPER_MODEL: 'not-enabled' });
    const error = await failure(
      runner.run('generate', {
        instructions: '',
        prompt: 'x',
        maxTokens: 1,
        temperature: 0,
      }),
    );
    assert.equal(error.code, 'not-enabled');
    const missing = await failure(
      runner.run('transcribe', { audio, language: 'fr-FR' }),
    );
    assert.equal(missing.code, 'language-missing');
  });

  test('a request that fails its check never starts the helper', async () => {
    const { runner, sent } = fakeRunner();
    const error = await failure(
      runner.run('lift-subject', {
        image: 'relative.png',
        out: '/a.png',
        crop: false,
      }),
    );
    assert.equal(error.code, 'failed');
    assert.deepEqual(sent(), []);
  });

  for (const [mode, words] of [
    ['bad-json', 'something unexpected'],
    ['wrong-shape', 'something unexpected'],
    ['long-line', 'said too much'],
    ['flood', 'said too much'],
    ['crash', 'stopped unexpectedly'],
  ] as const) {
    test(`${mode}: the request fails and the helper is gone`, async () => {
      const { runner } = fakeRunner({ FAKE_HELPER: mode });
      const error = await failure(runner.run('count-tokens', { text: 'x' }));
      assert.equal(error.code, 'failed');
      assert.match(error.message, new RegExp(words));
      await until(() => runner.processes === 0);
    });
  }

  test('what a crashed helper wrote to stderr is kept', async () => {
    const { runner } = fakeRunner({ FAKE_HELPER: 'crash' });
    const error = await failure(runner.run('capabilities', {}));
    assert.match(error.stderr, /something broke/);
  });

  test('why a helper failed is kept, though read with its answer', async () => {
    // Progress goes to stdout first, as the real one's does, so stdout is
    // the first of the two to be read; then the reason goes to stderr just
    // before the answer. It stays alive, so its end can't be what has the
    // reason read.
    const failing = [
      "const { writeSync } = require('node:fs');",
      `writeSync(1, '${JSON.stringify({ type: 'progress', fraction: 0 })}\\n');`,
      "writeSync(2, 'the reason\\n');",
      `writeSync(1, '${JSON.stringify({ type: 'error', code: 'failed', message: 'No.' })}\\n');`,
      'setTimeout(() => {}, 60_000);',
    ].join('\n');
    const { runner } = fakeRunner(
      {},
      { program: () => ({ file: process.execPath, args: ['-e', failing] }) },
    );
    for (let i = 0; i < 5; i++) {
      const run = failure(runner.run('count-tokens', { text: 'x' }));
      // Kept busy until both are there to be read at once.
      await sleep(5);
      const free = Date.now() + 500;
      while (Date.now() < free);
      const error = await run;
      assert.equal(error.message, 'No.');
      assert.match(error.stderr, /the reason/);
    }
  });

  test('a hang is stopped when its time is up', async () => {
    const { runner } = fakeRunner({ FAKE_HELPER: 'hang' }, { timeoutMs: 400 });
    const started = Date.now();
    const error = await failure(runner.run('capabilities', {}));
    assert.equal(error.code, 'failed');
    assert.match(error.message, /too long/);
    assert.ok(Date.now() - started >= 350);
    await until(() => runner.processes === 0);
  });

  test('the first request of a command may take longer', async () => {
    // Slow on its first call only, as macOS is while it loads its models:
    // longer than a request may take once the command has been answered.
    const mark = path.join(root, `first-${++made}`);
    const { runner } = fakeRunner(
      { FAKE_HELPER_FIRST_MARK: mark, FAKE_HELPER_FIRST_SLOW_MS: '1500' },
      { timeoutMs: 300, coldTimeoutMs: 20_000 },
    );
    const request = { images: [picture], languages: ['en-US'] };
    const first = await runner.run('recognize-text', request);
    assert.equal(first.pages.length, 1);
    // Slow again: now the command is warm, so it gets the shorter time.
    rmSync(mark);
    const error = await failure(runner.run('recognize-text', request));
    assert.equal(error.code, 'failed');
    assert.match(error.message, /too long/);
    await until(() => runner.processes === 0);
  });

  test('a first request that fails leaves its command cold', async () => {
    const mark = path.join(root, `first-${++made}`);
    const { runner } = fakeRunner(
      {
        FAKE_HELPER: 'error',
        FAKE_HELPER_FIRST_MARK: mark,
        FAKE_HELPER_FIRST_SLOW_MS: '1500',
      },
      { timeoutMs: 300, coldTimeoutMs: 20_000 },
    );
    const request = { images: [picture], languages: ['en-US'] };
    // Each is slow, and each is waited for: none was ever answered.
    for (let k = 0; k < 2; k++) {
      rmSync(mark, { force: true });
      const error = await failure(runner.run('recognize-text', request));
      assert.equal(error.message, 'As asked.');
    }
  });

  test('one that ignores SIGTERM is killed', async () => {
    const { runner } = fakeRunner(
      { FAKE_HELPER: 'stubborn' },
      // Room for Node to start the fake on a busy Mac, so its first line
      // is heard before the time runs out.
      { timeoutMs: 2_000, graceMs: 300 },
    );
    const progress: (number | null)[] = [];
    const error = await failure(
      runner.run('capabilities', {}, { onProgress: (f) => progress.push(f) }),
    );
    assert.equal(error.code, 'failed');
    // It had started: the line it wrote before hanging was heard.
    assert.deepEqual(progress, [null]);
    await until(() => runner.processes === 0);
  });

  test('a missing helper answers unsupported-os', async () => {
    const missing = new HelperRunner({
      program: () => ({ file: path.join(root, 'no-such-helper') }),
    });
    assert.equal(
      (await failure(missing.run('capabilities', {}))).code,
      'unsupported-os',
    );
    const notAProgram = path.join(root, 'not-a-program');
    writeFileSync(notAProgram, 'just text');
    const cannotRun = new HelperRunner({
      program: () => ({ file: notAProgram }),
    });
    assert.equal(
      (await failure(cannotRun.run('capabilities', {}))).code,
      'unsupported-os',
    );
    const none = new HelperRunner({ program: () => null });
    assert.equal(
      (await failure(none.run('capabilities', {}))).code,
      'unsupported-os',
    );
    assert.equal(none.processes, 0);
  });

  test('a listener that throws doesn’t stop the request', async () => {
    const { runner } = fakeRunner();
    const result = await runner.run(
      'transcribe',
      { audio, language: 'en-US' },
      {
        onProgress: () => {
          throw new Error('the caller’s mistake');
        },
        onSegment: () => {
          throw new Error('the caller’s mistake');
        },
      },
    );
    assert.equal(result.seconds, 6);
  });
});

describe('cancelling, and how many at once', () => {
  test('cancel mid-way ends the helper', async () => {
    const { runner } = fakeRunner({
      FAKE_HELPER: 'slow',
      FAKE_HELPER_STEP_MS: '100',
    });
    const controller = new AbortController();
    const progress: (number | null)[] = [];
    const running = runner.run(
      'capabilities',
      {},
      {
        signal: controller.signal,
        onProgress: (fraction) => {
          progress.push(fraction);
          controller.abort();
        },
      },
    );
    const error = await failure(running);
    assert.equal(error.code, 'cancelled');
    assert.deepEqual(progress, [0.1]);
    await until(() => runner.processes === 0);
  });

  test('a request cancelled before it starts never starts', async () => {
    const { runner, sent } = fakeRunner();
    const controller = new AbortController();
    controller.abort();
    const error = await failure(
      runner.run('capabilities', {}, { signal: controller.signal }),
    );
    assert.equal(error.code, 'cancelled');
    assert.deepEqual(sent(), []);
  });

  test('two run at once while a third waits its turn', async () => {
    const { runner, sent } = fakeRunner({ FAKE_HELPER: 'hang' });
    const first = new AbortController();
    const second = new AbortController();
    const third = new AbortController();
    const runs = [first, second, third].map((controller) =>
      runner
        .run('capabilities', {}, { signal: controller.signal })
        .catch((error: HelperError) => error.code),
    );
    await until(() => sent().length === 2);
    assert.equal(runner.processes, 2);
    assert.equal(runner.queued, 1);

    // The third starts only once the first's helper has gone, so no more
    // than two are ever alive.
    first.abort();
    await until(() => sent().length === 3);
    assert.ok(runner.processes <= 2);

    second.abort();
    third.abort();
    assert.deepEqual(await Promise.all(runs), [
      'cancelled',
      'cancelled',
      'cancelled',
    ]);
    await until(() => runner.processes === 0);
  });

  test('a waiting request cancelled leaves without starting', async () => {
    const { runner, sent } = fakeRunner({ FAKE_HELPER: 'hang' }, { size: 1 });
    const first = new AbortController();
    const waiting = new AbortController();
    const one = runner
      .run('capabilities', {}, { signal: first.signal })
      .catch((error: HelperError) => error.code);
    const two = runner
      .run('capabilities', {}, { signal: waiting.signal })
      .catch((error: HelperError) => error.code);
    await until(() => sent().length === 1);
    waiting.abort();
    assert.equal(await two, 'cancelled');
    assert.equal(runner.queued, 0);
    first.abort();
    assert.equal(await one, 'cancelled');
    await until(() => runner.processes === 0);
    assert.equal(sent().length, 1);
  });

  test('stopping ends every request and helper', async () => {
    const { runner } = fakeRunner({ FAKE_HELPER: 'hang' }, { size: 1 });
    const runs = [1, 2].map(() =>
      runner.run('capabilities', {}).catch((error: HelperError) => error.code),
    );
    await until(() => runner.processes === 1);
    runner.stop();
    assert.deepEqual(await Promise.all(runs), ['cancelled', 'cancelled']);
    await until(() => runner.processes === 0);
  });
});

test('where the helper is, packaged and not', () => {
  assert.equal(
    helperBinaryPath({
      packaged: true,
      resourcesPath: '/Applications/Offlane.app/Contents/Resources',
      coreDir: '/ignored',
    }),
    '/Applications/Offlane.app/Contents/Resources/offlane-helper',
  );
  assert.equal(
    helperBinaryPath({
      packaged: false,
      resourcesPath: '/ignored',
      coreDir: '/code/offlane/.webpack/core',
    }),
    '/code/offlane/.webpack/core/native/offlane-helper',
  );
});
