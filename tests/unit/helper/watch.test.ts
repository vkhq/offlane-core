// SPDX-License-Identifier: GPL-3.0-or-later
// The helper's watch on the sound devices, and its sound commands, run on
// the fake helper (tests/fakes/helper.mjs): each state is told as it
// comes, a line that doesn't fit ends it, stopping it tells nothing, and
// closing its stdin is enough to end the helper.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { AudioState } from '../../../shared/helper/protocol';
import { HelperError, HelperRunner } from '../../../src/helper/run';
import { type HelperWatch, watchHelper } from '../../../src/helper/watch';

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
