// SPDX-License-Identifier: GPL-3.0-or-later
// The helper's watch on the sound devices, and its sound commands, run on
// the fake helper (tests/fakes/helper.mjs): each state is told as it
// comes, a line that doesn't fit ends it, stopping it tells nothing, and
// closing its stdin is enough to end the helper.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type {
  AudioState,
  CaptureLine,
  RecordLine,
} from '../../../shared/helper/protocol';
import { HelperError, HelperRunner } from '../../../src/helper/run';
import { type HelperWatch, watchHelper } from '../../../src/helper/watch';
import { samplesOf as speakSamples } from '../../../src/launcher/features/speakToType';

const fake = path.resolve(__dirname, '../../fakes/helper.mjs');
const program = () => ({ file: process.execPath, args: [fake] });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(ready: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error('Waited too long.');
    await sleep(10);
  }
}

const speakers = (volume: number): AudioState => ({
  devices: [
    {
      uid: 'speakers',
      name: 'Speakers',
      transport: 'built-in',
      headphones: false,
      input: null,
      output: { muted: false, volume },
    },
  ],
  output: 'speakers',
  input: null,
});

const watches: HelperWatch[] = [];
after(() => {
  for (const watch of watches) watch.stop();
});

function watch(env: Record<string, string>) {
  const states: AudioState[] = [];
  const ends: HelperError[] = [];
  const handle = watchHelper({ program, env, graceMs: 500 }, 'watch-audio', {
    onState: (state) => states.push(state),
    onEnd: (error) => ends.push(error),
  });
  watches.push(handle);
  return { handle, states, ends };
}

describe('the sound devices’ watch', () => {
  test('tells each state as it comes, and goes on until stopped', async () => {
    const { handle, states, ends } = watch({
      FAKE_HELPER_AUDIO_STATES: JSON.stringify([speakers(0.2), speakers(0.4)]),
      FAKE_HELPER_STEP_MS: '10',
    });
    await until(() => states.length === 2);
    assert.deepEqual(states, [speakers(0.2), speakers(0.4)]);
    await sleep(100);
    assert.deepEqual(ends, []);
    handle.stop();
    await sleep(100);
    // Stopped by its owner: nothing is told.
    assert.deepEqual(ends, []);
  });

  test('a helper that ends by itself ends the watch, told once', async () => {
    const { states, ends } = watch({
      FAKE_HELPER: 'crash',
      FAKE_HELPER_STEP_MS: '10',
    });
    await until(() => ends.length > 0);
    assert.equal(states.length, 1);
    assert.equal(ends.length, 1);
    assert.equal(ends[0].code, 'failed');
    assert.match(ends[0].message, /stopped unexpectedly/);
  });

  test('a line that doesn’t fit ends it, and nothing after it is told', async () => {
    const { states, ends } = watch({ FAKE_HELPER: 'bad-json' });
    await until(() => ends.length > 0);
    assert.deepEqual(states, []);
    assert.match(ends[0].message, /said something unexpected/);
  });

  test('where there is no helper, the end is told at once', async () => {
    const ends: HelperError[] = [];
    watchHelper({ program: () => null }, 'watch-audio', {
      onState: () => assert.fail('No state can come.'),
      onEnd: (error) => ends.push(error),
    });
    await sleep(0);
    assert.equal(ends.length, 1);
    assert.equal(ends[0].code, 'unsupported-os');
    const missing: HelperError[] = [];
    watchHelper(
      { program: () => ({ file: '/no/such/offlane-helper' }) },
      'watch-audio',
      { onState: () => {}, onEnd: (error) => missing.push(error) },
    );
    await until(() => missing.length > 0);
    assert.equal(missing[0].code, 'unsupported-os');
  });
});

describe('the sound commands, through the runner', () => {
  const runner = new HelperRunner({ program });
  after(() => runner.stop());

  test('the devices are listed, and changes made, as checked', async () => {
    const state = await runner.run('audio-devices', {});
    assert.equal(state.output, 'headphones-1');
    const changed = await runner.run('audio-set', {
      changes: [
        { uid: 'BuiltInMicrophoneDevice', side: 'input', volume: 0 },
        { uid: 'headphones-1', side: 'input', muted: true },
      ],
      output: 'BuiltInSpeakerDevice',
    });
    assert.deepEqual(changed.failed, []);
    assert.equal(changed.state.output, 'BuiltInSpeakerDevice');
    assert.equal(changed.state.devices[1].input?.volume, 0);
    assert.equal(changed.state.devices[2].input?.muted, true);
  });

  test('a change macOS didn’t make is said, by its uid', async () => {
    const refusing = new HelperRunner({
      program,
      env: { FAKE_HELPER_AUDIO_FAIL: '["BuiltInMicrophoneDevice"]' },
    });
    try {
      const changed = await refusing.run('audio-set', {
        changes: [{ uid: 'BuiltInMicrophoneDevice', side: 'input', volume: 0 }],
      });
      assert.deepEqual(changed.failed, ['BuiltInMicrophoneDevice']);
    } finally {
      refusing.stop();
    }
  });

  test('a request with nothing to change never starts the helper', async () => {
    await assert.rejects(
      runner.run('audio-set', { changes: [] }),
      (error: unknown) =>
        error instanceof HelperError && /turned away/.test(error.message),
    );
  });
});

describe('the microphone’s capture', () => {
  const samplesOf = (line: CaptureLine) =>
    line.type === 'audio' ? [...speakSamples(line.samples)] : null;

  function capture(env: Record<string, string>, device: string | null) {
    const lines: CaptureLine[] = [];
    const ends: HelperError[] = [];
    const handle = watchHelper(
      { program, env, graceMs: 2000 },
      'capture-microphone',
      {
        onState: (line) => lines.push(line),
        onEnd: (error) => ends.push(error),
      },
      { device },
    );
    watches.push(handle);
    return { handle, lines, ends };
  }

  test('says which device it hears, then each chunk, sent the device asked for', async () => {
    const dir = mkdtempSync(path.join(realpathSync(tmpdir()), 'capture-'));
    const log = path.join(dir, 'log');
    const { handle, lines, ends } = capture(
      {
        FAKE_HELPER_CAPTURE: JSON.stringify([[1, 2], [-3]]),
        FAKE_HELPER_STEP_MS: '10',
        FAKE_HELPER_LOG: log,
      },
      'USBMic',
    );
    await until(() => lines.length === 3);
    assert.deepEqual(lines[0], {
      type: 'started',
      device: 'USBMic',
      name: 'Mic',
    });
    assert.deepEqual(samplesOf(lines[1]), [1, 2]);
    assert.deepEqual(samplesOf(lines[2]), [-3]);
    assert.equal(
      readFileSync(log, 'utf8'),
      'capture-microphone {"device":"USBMic"}\n',
    );
    handle.stop();
    await sleep(50);
    assert.deepEqual(ends, []);
    rmSync(dir, { recursive: true, force: true });
  });

  test('finishing keeps what the helper still held, and ends quietly', async () => {
    const { handle, lines, ends } = capture(
      {
        FAKE_HELPER_CAPTURE: JSON.stringify([[5]]),
        FAKE_HELPER_CAPTURE_TAIL: JSON.stringify([7, 8]),
        FAKE_HELPER_STEP_MS: '10',
      },
      null,
    );
    await until(() => lines.length === 2);
    await handle.finish();
    assert.deepEqual(samplesOf(lines[2]), [7, 8]);
    assert.equal(lines[0].type === 'started' && lines[0].device, 'BuiltInMic');
    assert.deepEqual(ends, []);
    // Finishing again, or stopping after, does nothing more.
    await handle.finish();
    handle.stop();
    assert.deepEqual(ends, []);
  });

  test('a helper that won’t end as it finishes is stopped in time', async () => {
    const lines: CaptureLine[] = [];
    const ends: HelperError[] = [];
    const handle = watchHelper(
      {
        program,
        env: { FAKE_HELPER: 'hang', FAKE_HELPER_STEP_MS: '10' },
        graceMs: 100,
      },
      'capture-microphone',
      { onState: (line) => lines.push(line), onEnd: (e) => ends.push(e) },
      { device: null },
    );
    watches.push(handle);
    await until(() => lines.length === 1);
    const started = Date.now();
    await handle.finish();
    assert.ok(Date.now() - started < 5000);
    assert.deepEqual(ends, []);
  });

  test('not allowed, it ends at once and says so', async () => {
    const { lines, ends } = capture({ FAKE_HELPER_MIC: 'denied' }, null);
    await until(() => ends.length > 0);
    assert.deepEqual(lines, []);
    assert.equal(ends[0].code, 'not-enabled');
  });

  test('ending by itself is told, even while finishing', async () => {
    const { lines, ends } = capture(
      {
        FAKE_HELPER: 'crash',
        FAKE_HELPER_CAPTURE: JSON.stringify([[1]]),
        FAKE_HELPER_STEP_MS: '10',
      },
      null,
    );
    await until(() => ends.length > 0);
    assert.equal(lines.length, 2);
    assert.match(ends[0].message, /stopped unexpectedly/);
  });

  test('a request it doesn’t take never starts the helper', async () => {
    const ends: HelperError[] = [];
    watchHelper(
      { program: () => assert.fail('No helper may start.') },
      'capture-microphone',
      { onState: () => {}, onEnd: (error) => ends.push(error) },
      { device: '' },
    );
    await sleep(0);
    assert.equal(ends.length, 1);
    assert.equal(ends[0].code, 'failed');
  });

  test('access is asked, and answered, through the runner', async () => {
    const runner = new HelperRunner({
      program,
      env: { FAKE_HELPER_MIC: 'not-asked' },
    });
    try {
      assert.deepEqual(await runner.run('microphone-access', { ask: false }), {
        access: 'not-asked',
      });
      assert.deepEqual(await runner.run('microphone-access', { ask: true }), {
        access: 'allowed',
      });
    } finally {
      runner.stop();
    }
  });
});

describe('a recording of the screen', () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'record-watch-')));
  after(() => rmSync(root, { recursive: true, force: true }));
  const ID = '0b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c';

  test('is told to pause and resume, and stops as its stdin closes', async () => {
    const log = path.join(root, 'log');
    const lines: RecordLine[] = [];
    const ends: HelperError[] = [];
    const handle = watchHelper(
      { program, env: { FAKE_HELPER_LOG: log }, graceMs: 2000 },
      'record-screen',
      {
        onState: (line) => lines.push(line),
        onEnd: (error) => ends.push(error),
      },
      {
        target: { kind: 'screen' },
        parts: path.join(root, `${ID}.part`),
        leaveOut: ['app.offlane.desktop'],
        systemAudio: true,
        microphone: false,
        camera: false,
        notes: path.join(root, `${ID}.notes`),
        keys: false,
      },
    );
    watches.push(handle);
    await until(() => lines.length === 1);
    assert.equal(lines[0].type, 'recording');
    assert.equal(handle.send({ do: 'pause' }), true);
    await until(() => lines.length === 2);
    assert.equal(handle.send({ do: 'resume' }), true);
    await until(() => lines.length === 3);
    // Only what the protocol names is ever written to it.
    assert.equal(
      handle.send({ do: 'record-more' } as unknown as { do: 'pause' }),
      false,
    );
    await handle.finish();
    assert.deepEqual(
      lines.map(({ type }) => type),
      ['recording', 'paused', 'resumed', 'stopped'],
    );
    assert.deepEqual(lines[3], {
      type: 'stopped',
      why: 'asked',
      parts: 2,
      seconds: 4,
    });
    assert.deepEqual(ends, []);
    const told = readFileSync(log, 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('told '));
    assert.deepEqual(told, ['told {"do":"pause"}', 'told {"do":"resume"}']);
    // Finished, it is told nothing more.
    assert.equal(handle.send({ do: 'pause' }), false);
  });

  test('a request it doesn’t take never starts the helper', async () => {
    const ends: HelperError[] = [];
    const handle = watchHelper(
      { program, graceMs: 500 },
      'record-screen',
      { onState: () => {}, onEnd: (error) => ends.push(error) },
      {
        target: { kind: 'screen' },
        // Not a recording's own parts.
        parts: path.join(root, 'elsewhere'),
        leaveOut: [],
        systemAudio: true,
        microphone: false,
        camera: false,
        notes: path.join(root, 'elsewhere.notes'),
        keys: false,
      },
    );
    await until(() => ends.length > 0);
    assert.equal(ends[0].message, 'Invalid request');
    assert.equal(handle.send({ do: 'pause' }), false);
  });

  test('other watches are told nothing', async () => {
    const handle = watchHelper({ program, graceMs: 500 }, 'watch-audio', {
      onState: () => {},
      onEnd: () => {},
    });
    watches.push(handle);
    assert.equal(handle.send({ do: 'pause' } as unknown as never), false);
    handle.stop();
  });
});
