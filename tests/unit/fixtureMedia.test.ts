import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  clip,
  noFfmpeg,
  peakDecibels,
  probe,
  silence,
  speechlessVideo,
  tone,
} from '../fixtures/media';
import { fixtureDir } from '../fixtures/texts';

/** Lengths are as asked, give or take an audio frame or two. */
const near = (actual: number, expected: number) =>
  assert.ok(
    Math.abs(actual - expected) < 0.1,
    `lasts ${actual} s, not about ${expected} s`,
  );

describe('media fixtures', { skip: noFfmpeg ?? false }, () => {
  test('a clip has the pattern and a tone, as long and as big as asked', () => {
    const file = clip({ seconds: 3, size: [160, 90] });
    assert.equal(path.extname(file), '.mp4');
    assert.ok(file.startsWith(fixtureDir()));
    const facts = probe(file);
    near(facts.seconds, 3);
    assert.deepEqual(facts.video, { codec: 'mpeg4', width: 160, height: 90 });
    assert.equal(facts.audio?.codec, 'aac');
    assert.ok(peakDecibels(file) > -12, 'its sound is loud enough to hear');
  });

  test('a clip without audio has no sound track', () => {
    const facts = probe(clip({ audio: false }));
    assert.equal(facts.audio, null);
    assert.deepEqual(facts.video, { codec: 'mpeg4', width: 320, height: 240 });
    near(facts.seconds, 2);
  });

  test('a clip can be in another container, under its own name', () => {
    for (const format of ['mov', 'mkv'] as const) {
      const file = clip({ format, name: 'holiday', seconds: 1 });
      assert.equal(path.basename(file), `holiday.${format}`);
      const facts = probe(file);
      assert.ok(facts.video && facts.audio);
      near(facts.seconds, 1);
    }
  });

  test('each call makes a new file', () => {
    assert.notEqual(clip({ seconds: 1 }), clip({ seconds: 1 }));
  });

  test('a speechless video has a sound track, and it is silent', () => {
    const file = speechlessVideo(2);
    const facts = probe(file);
    assert.ok(facts.video);
    assert.equal(facts.audio?.codec, 'aac');
    near(facts.seconds, 2);
    assert.ok(peakDecibels(file) < -80, 'nothing can be heard');
  });

  test('a tone is audio only, stereo, and loud', () => {
    for (const format of ['m4a', 'wav'] as const) {
      const file = tone(1.5, { format, frequency: 1000 });
      assert.equal(path.extname(file), `.${format}`);
      const facts = probe(file);
      assert.equal(facts.video, null);
      assert.equal(facts.audio?.codec, format === 'wav' ? 'pcm_s16le' : 'aac');
      assert.equal(facts.audio?.channels, 2);
      assert.equal(facts.audio?.sampleRate, 48000);
      near(facts.seconds, 1.5);
      assert.ok(peakDecibels(file) > -12);
    }
  });

  test('silence is audio only and silent', () => {
    for (const format of ['m4a', 'wav'] as const) {
      const file = silence(1, { format });
      const facts = probe(file);
      assert.equal(facts.video, null);
      assert.ok(facts.audio);
      near(facts.seconds, 1);
      assert.ok(peakDecibels(file) < -80);
    }
  });

  test('sizes and lengths that make no sense are refused before FFmpeg runs', () => {
    assert.throws(() => clip({ size: [161, 90] }), RangeError);
    assert.throws(() => clip({ size: [0, 90] }), RangeError);
    assert.throws(() => clip({ seconds: 0 }), RangeError);
    assert.throws(() => tone(Number.NaN), RangeError);
    assert.throws(() => tone(1, { frequency: 5 }), RangeError);
    assert.throws(() => silence(-1), RangeError);
  });

  test('a file that is not media is refused by the probe', () => {
    const file = path.join(fixtureDir(), 'missing.mp4');
    assert.equal(existsSync(file), false);
    assert.throws(() => probe(file), /FFprobe failed/);
  });
});
