// SPDX-License-Identifier: GPL-3.0-or-later
// Fit Under, as Compress Video and Compress Images decide it: the size a
// person picks or types, the sums that give a video's bit rate and
// picture size, and the order of tries that makes a picture smaller.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  alreadyUnder,
  audioRate,
  FIT_NONE,
  FIT_TYPED,
  FLOOR_BPP,
  fitTarget,
  fitVideo,
  fitWords,
  GOOD_BPP,
  MIN_LONG_SIDE,
  nextPictureTry,
  type PictureTried,
  PICTURE_TRIES,
  retryRate,
  scaledWidth,
  sizeWithShortSide,
  smallestVideo,
  UNKNOWN_LENGTH,
  VIDEO_MARGIN,
  type VideoFitFacts,
} from '../../shared/targetSize';
import { isShown, parseValues, summarizeOptions } from '../../shared/tools';
import { fitDetail } from '../../tools/options';
import { options as imageOptions } from '../../tools/images/compress-images/options';
import { options as videoOptions } from '../../tools/video/compress-video/options';

describe('Fit Under: the size', () => {
  test('None, and nothing chosen, aim at no size', () => {
    assert.deepEqual(fitTarget(FIT_NONE, ''), { ok: true, bytes: null });
    assert.deepEqual(fitTarget(undefined, undefined), {
      ok: true,
      bytes: null,
    });
  });

  test('the sizes offered count in thousands, as Finder does', () => {
    assert.deepEqual(fitTarget('8 MB', ''), { ok: true, bytes: 8_000_000 });
    assert.deepEqual(fitTarget('25 MB', 'ignored'), {
      ok: true,
      bytes: 25_000_000,
    });
    assert.deepEqual(fitTarget('100 MB', ''), {
      ok: true,
      bytes: 100_000_000,
    });
  });

  test('a typed size, in the ways people type it', () => {
    const typed = (text: unknown) => fitTarget(FIT_TYPED, text);
    assert.deepEqual(typed('20 MB'), { ok: true, bytes: 20_000_000 });
    assert.deepEqual(typed('800kb'), { ok: true, bytes: 800_000 });
    assert.deepEqual(typed(' 1,5 GB '), { ok: true, bytes: 1_500_000_000 });
    assert.deepEqual(typed('12'), { ok: true, bytes: 12_000_000 });
    assert.deepEqual(typed('.5 mb'), { ok: true, bytes: 500_000 });
  });

  test('a typed size refused: missing, unreadable, out of range, not text', () => {
    const refused = (choice: unknown, text: unknown) => {
      const result = fitTarget(choice, text);
      assert.equal(result.ok, false, `${String(choice)} ${String(text)}`);
      return result.ok ? '' : result.message;
    };
    assert.match(refused(FIT_TYPED, ''), /Type the size/);
    assert.match(refused(FIT_TYPED, '   '), /Type the size/);
    assert.match(refused(FIT_TYPED, 'five MB'), /such as/);
    assert.match(refused(FIT_TYPED, '5 TB'), /such as/);
    assert.match(refused(FIT_TYPED, '-5 MB'), /such as/);
    assert.match(refused(FIT_TYPED, '1'.repeat(41)), /such as/);
    assert.match(refused(FIT_TYPED, '5 kb'), /from 10 KB to 50 GB/);
    assert.match(refused(FIT_TYPED, '51 GB'), /from 10 KB to 50 GB/);
    assert.match(refused(FIT_TYPED, 25), /Type the size/);
    assert.match(refused(FIT_TYPED, { toString: () => '5 MB' }), /size/);
    assert.match(refused('7 MB', ''), /such as/);
    assert.match(refused(42, ''), /such as/);
  });

  test('sizes in words', () => {
    assert.equal(fitWords(25_000_000), '25 MB');
    assert.equal(fitWords(24_640_000), '24.6 MB');
    assert.equal(fitWords(380_200), '380 KB');
    assert.equal(fitWords(1_230_000_000), '1.2 GB');
    assert.equal(fitWords(512), '512 bytes');
    assert.equal(
      alreadyUnder(8_000_000),
      'Already under 8 MB, so it was left as it is.',
    );
  });
});

describe('Fit Under: the options', () => {
  for (const [name, options] of [
    ['Compress Images', imageOptions],
    ['Compress Video', videoOptions],
  ] as const) {
    test(`${name}: Quality while no size, Size only for Other Size`, () => {
      const plain = parseValues(options, {});
      assert.equal(plain.fit, FIT_NONE);
      assert.ok(isShown(options, 'quality', plain));
      assert.ok(!isShown(options, 'size', plain));
      const fitted = parseValues(options, {
        fit: '25 MB',
        quality: 30,
        size: '3 MB',
      });
      // Hidden options keep their defaults: the size decides the quality.
      assert.equal(fitted.quality, 80);
      assert.equal(fitted.size, '');
      const typed = parseValues(options, { fit: FIT_TYPED, size: '3 MB' });
      assert.equal(typed.size, '3 MB');
      // A choice not offered falls back to None.
      assert.equal(parseValues(options, { fit: '7 MB' }).fit, FIT_NONE);
    });
  }

  test('what History says of it', () => {
    const said = (values: Record<string, unknown>) =>
      summarizeOptions(videoOptions, parseValues(videoOptions, values));
    assert.deepEqual(said({}), ['MP4 · H.264', 'Quality 80%']);
    assert.deepEqual(said({ fit: '25 MB' }), ['MP4 · H.264', 'Under 25 MB']);
    assert.deepEqual(said({ fit: FIT_TYPED, size: '3 MB' }), [
      'MP4 · H.264',
      'Under 3 MB',
    ]);
  });

  test('what is said beside the tool', () => {
    assert.equal(fitDetail({ quality: 80, fit: FIT_NONE }), 'quality 80');
    assert.equal(fitDetail({ quality: 80, fit: '25 MB' }), 'under 25 MB');
    assert.equal(
      fitDetail({ quality: 80, fit: FIT_TYPED, size: '800 KB' }),
      'under 800 KB',
    );
    assert.equal(
      fitDetail({ quality: 60, fit: FIT_TYPED, size: 'x' }),
      'quality 60',
    );
  });
});

const phone: VideoFitFacts = {
  duration: 120,
  width: 1920,
  height: 1080,
  fps: 30,
  hasAudio: true,
};

/** The file a fit comes to at most, from its bit rates. */
const planned = (
  fit: { video: number; audio: number | null },
  seconds: number,
) => ((fit.video + (fit.audio ?? 0)) * seconds) / 8;

describe('Fit Under: a video', () => {
  test('two minutes from a phone under 25 MB: 720p, under the size', () => {
    const fit = fitVideo(phone, 25_000_000);
    assert.ok(fit.ok);
    assert.equal(fit.audio, 128_000);
    assert.deepEqual([fit.width, fit.height], [1280, 720]);
    assert.ok(fit.scaled);
    assert.equal(fit.fps, null);
    assert.ok(planned(fit, 120) <= 25_000_000 * VIDEO_MARGIN + 1);
    assert.ok(fit.video / (1280 * 720 * 30) >= GOOD_BPP);
  });

  test('a short one keeps its own size', () => {
    const fit = fitVideo({ ...phone, duration: 10 }, 25_000_000);
    assert.ok(fit.ok);
    assert.deepEqual([fit.width, fit.height, fit.scaled], [1920, 1080, false]);
    assert.ok(planned(fit, 10) <= 25_000_000 * VIDEO_MARGIN + 1);
  });

  test('a long one is made smaller, step by step, then can’t be', () => {
    const tenMinutes = fitVideo({ ...phone, duration: 600 }, 25_000_000);
    assert.ok(tenMinutes.ok);
    assert.ok(tenMinutes.height < 720, String(tenMinutes.height));
    assert.ok(planned(tenMinutes, 600) <= 25_000_000 * VIDEO_MARGIN + 1);
    const hour = fitVideo({ ...phone, duration: 3600 }, 8_000_000);
    assert.equal(hour.ok, false);
    if (hour.ok) return;
    const smallest = smallestVideo({ ...phone, duration: 3600 });
    assert.equal(
      hour.message,
      `Offlane can’t fit it under 8 MB and keep it watchable. The smallest it could be is about ${fitWords(smallest)}.`,
    );
    // What it says it could be, it could: that size fits.
    assert.ok(fitVideo({ ...phone, duration: 3600 }, smallest + 1_000).ok);
  });

  test('a silent one gives all its bits to the picture', () => {
    const silent = fitVideo({ ...phone, hasAudio: false }, 25_000_000);
    const loud = fitVideo(phone, 25_000_000);
    assert.ok(silent.ok && loud.ok);
    assert.equal(silent.audio, null);
    assert.equal(silent.video, loud.video + 128_000);
  });

  test('a vertical one keeps its shape, its shorter side made smaller', () => {
    const fit = fitVideo({ ...phone, width: 1080, height: 1920 }, 25_000_000);
    assert.ok(fit.ok);
    assert.deepEqual([fit.width, fit.height], [720, 1280]);
    assert.deepEqual(sizeWithShortSide(1080, 1920, 540), {
      width: 540,
      height: 960,
    });
    // Odd shapes come out even, as H.264 needs.
    const odd = sizeWithShortSide(1918, 1078, 720);
    assert.equal(odd.width % 2, 0);
    assert.equal(odd.height % 2, 0);
    assert.deepEqual(sizeWithShortSide(641, 361, 1080), {
      width: 642,
      height: 362,
    });
  });

  test('60 frames a second is made at 30', () => {
    const fit = fitVideo({ ...phone, fps: 60 }, 25_000_000);
    assert.ok(fit.ok);
    assert.equal(fit.fps, 30);
    assert.deepEqual([fit.width, fit.height], [1280, 720]);
  });

  test('a length that can’t be read can’t be fitted', () => {
    assert.deepEqual(fitVideo({ ...phone, duration: null }, 25_000_000), {
      ok: false,
      message: UNKNOWN_LENGTH,
    });
    assert.equal(fitVideo({ ...phone, duration: 0 }, 25_000_000).ok, false);
  });

  test('a tiny video is never made bigger, and the floor holds', () => {
    const small = { ...phone, width: 320, height: 240, duration: 30 };
    const fit = fitVideo(small, 1_000_000);
    if (fit.ok) {
      assert.deepEqual([fit.width, fit.height], [320, 240]);
      assert.ok(fit.video / (320 * 240 * 30) >= FLOOR_BPP);
    } else {
      assert.match(fit.message, /smallest it could be/);
    }
  });

  test('the sound steps down as the bits get fewer', () => {
    assert.equal(audioRate(5_000_000), 128_000);
    assert.equal(audioRate(900_000), 96_000);
    assert.equal(audioRate(300_000), 64_000);
  });

  test('another try takes off what the last was over, and gives up', () => {
    const next = retryRate(1_000_000, 100, 10_000_000, 10_500_000);
    assert.ok(next !== null);
    // Over by 1 MB (counting the margin): 80 kbit a second fewer.
    assert.equal(next, 1_000_000 - ((10_500_000 - 9_500_000) * 8) / 100);
    // Only just over: at least 3% fewer, so the try differs.
    assert.equal(retryRate(1_000_000, 100, 10_000_000, 9_000_000), 970_000);
    assert.equal(retryRate(150_000, 100, 1_000_000, 2_000_000), null);
  });
});

describe('Fit Under: a picture', () => {
  /** Plays tries out against how big each would be. */
  function play(
    target: number,
    bytesOf: (quality: number, scale: number) => number,
  ): PictureTried[] {
    const tried: PictureTried[] = [];
    for (
      let next = nextPictureTry(tried, target);
      next;
      next = nextPictureTry(tried, target)
    ) {
      tried.push({ ...next, bytes: bytesOf(next.quality, next.scale) });
    }
    return tried;
  }

  /** A photo of 4 MB at quality 85, about as big as its pixels. */
  const photo = (quality: number, scale: number) =>
    4_000_000 * (quality / 85) * scale * scale;

  test('quality first, best down, stopping once under', () => {
    const tried = play(3_000_000, photo);
    assert.deepEqual(
      tried.map(({ quality, scale }) => [quality, scale]),
      [
        [85, 1],
        [75, 1],
        [65, 1],
        [55, 1],
      ],
    );
    assert.ok(tried.at(-1)!.bytes <= 3_000_000);
  });

  test('then smaller, at a fair quality', () => {
    const tried = play(1_000_000, photo);
    const last = tried.at(-1)!;
    assert.ok(last.bytes <= 1_000_000);
    assert.ok(last.scale < 1);
    assert.equal(last.quality, 60);
    assert.ok(tried.length <= PICTURE_TRIES);
  });

  test('far over: straight to smaller, without every quality first', () => {
    const tried = play(200_000, photo);
    assert.equal(tried[1].quality, 60);
    assert.ok(tried[1].scale < 1);
    assert.ok(tried.at(-1)!.bytes <= 200_000);
  });

  test('stops when it gets no smaller, at its smallest side', () => {
    // Never under 500 KB, however small it is asked to be.
    const stuck = (quality: number, scale: number) =>
      Math.max(500_000, photo(quality, scale));
    const tried = play(100_000, stuck);
    assert.ok(tried.length < PICTURE_TRIES, String(tried.length));
    assert.ok(tried.every(({ bytes }) => bytes > 100_000));
  });

  test('never more than the most tries', () => {
    const tried = play(10_000, () => 20_000_000);
    assert.ok(tried.length <= PICTURE_TRIES);
  });

  test('a picture already under needs no try past the first', () => {
    assert.equal(
      nextPictureTry([{ quality: 85, scale: 1, bytes: 10 }], 100),
      null,
    );
  });

  test('the width made: a share of it, never under the smallest side', () => {
    assert.equal(scaledWidth(4000, 3000, 1), 4000);
    assert.equal(scaledWidth(4000, 3000, 0.5), 2000);
    assert.equal(scaledWidth(4000, 3000, 0.01), MIN_LONG_SIDE);
    // Portrait: its height is the longest side.
    assert.equal(scaledWidth(3000, 4000, 0.01), 480);
    // Already small: kept as it is.
    assert.equal(scaledWidth(300, 200, 0.5), 300);
  });
});
