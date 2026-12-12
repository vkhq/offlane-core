// SPDX-License-Identifier: GPL-3.0-or-later
// The tone match for LibRaw's renders: a picture put through a known curve
// and saturation is matched back closely; the curve always rises, smoothly
// enough; black-and-white, flat, different and turned previews are each
// handled as they should be; and the tones are applied at 16 bits.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  KNOTS,
  MAX_SLOPE,
  MIN_CORRELATION,
  MIN_SLOPE,
  type Picture,
  SATURATION_MAX,
  SATURATION_MIN,
  type Tone,
  allowedCurve,
  curveTable,
  deltaE2000,
  fitTone,
  identityTone,
  isAllowedCurve,
  isAllowedTone,
  matchPreview,
  meanDeltaE,
  smallCopy,
  srgbToLab,
  stretchTone,
  toneRow,
  turned,
} from '../../src/images/raw/tone';
import { chooseTone } from '../../src/images/raw/render';
import { camera, grey, scene, toned } from '../fixtures/photo';

/** How saturated `picture` is: the mean CIELAB chroma. */
function chroma(picture: Picture): number {
  const lab = [0, 0, 0];
  let sum = 0;
  const count = picture.width * picture.height;
  for (let at = 0; at < count; at++) {
    srgbToLab(
      picture.data[at * 3],
      picture.data[at * 3 + 1],
      picture.data[at * 3 + 2],
      lab,
    );
    sum += Math.hypot(lab[1], lab[2]);
  }
  return sum / count;
}

/** The best of `tries` timings of `work`, in ms: the whole suite runs at
 *  once, so one try alone says little. */
function fastest(work: () => void, tries = 5): number {
  let best = Infinity;
  for (let i = 0; i < tries; i++) {
    const started = performance.now();
    work();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

describe('CIEDE2000', () => {
  test('gives the published values for reference pairs', () => {
    // From Sharma, Wu and Dalal's test data for CIEDE2000.
    const pairs: [number[], number[], number][] = [
      [[50, 2.6772, -79.7751], [50, 0, -82.7485], 2.0425],
      [[50, -1.3802, -84.2814], [50, 0, -82.7485], 1.0],
      [[50, 2.5, 0], [56, -27, -3], 31.903],
      [[60.2574, -34.0099, 36.2677], [60.4626, -34.1751, 39.4387], 1.2644],
      [[22.7233, 20.0904, -46.694], [23.0331, 14.973, -42.5619], 2.0373],
    ];
    for (const [a, b, expected] of pairs) {
      const found = deltaE2000(a[0], a[1], a[2], b[0], b[1], b[2]);
      assert.ok(Math.abs(found - expected) < 1e-3, `${found} ≠ ${expected}`);
    }
  });
});

describe('fitting the tone to the camera’s preview', () => {
  test('a picture put through a known curve and saturation is matched within 1.5', () => {
    const render = scene(600, 400, 3);
    const preview = toned(render, camera);
    const chosen = chooseTone(render, preview);
    assert.equal(chosen.matched, true);
    assert.ok(isAllowedTone(chosen.tone));
    // Measured on the whole pictures, not only the samples fitted on.
    const after = meanDeltaE(toned(render, chosen.tone), preview);
    const before = meanDeltaE(render, preview);
    assert.ok(before > 5, `the look made a difference: ${before}`);
    assert.ok(after < 1.5, `ΔE ${after}`);
    assert.ok(Math.abs(chosen.tone.saturation - camera.saturation) < 0.15);
  });

  test('it is quick: well under a second', () => {
    const render = scene(600, 400, 5);
    const preview = toned(render, camera);
    const ms = fastest(() => chooseTone(render, preview));
    assert.ok(ms < 800, `${ms} ms`);
  });

  test('the curve always rises, within its slopes, whatever the preview', () => {
    const render = scene(300, 200, 7);
    const cases: Picture[] = [
      // A preview that would want the curve to turn back on itself.
      toned(render, {
        knots: identityTone().knots.map((x) => 1 - x),
        saturation: 1,
      }),
      // Very dark, and very bright.
      toned(render, {
        knots: identityTone().knots.map((x) => x * 0.2),
        saturation: 1,
      }),
      toned(render, {
        knots: identityTone().knots.map((x) => 0.8 + x * 0.3),
        saturation: 1,
      }),
      // Wildly saturated.
      toned(render, { ...identityTone(), saturation: 3 }),
    ];
    for (const preview of cases) {
      const fitted = fitTone(smallCopy(render, 1.5), smallCopy(preview, 1.5));
      assert.ok(isAllowedTone(fitted.tone), fitted.tone.knots.join(' '));
      assert.ok(fitted.after <= fitted.before);
      const table = curveTable(fitted.tone);
      for (let v = 1; v < table.length; v++) {
        assert.ok(table[v] >= table[v - 1], `falls at ${v}`);
      }
      // Never flat for long: neighbours a step apart stay apart.
      const step = 1 / (KNOTS - 1);
      for (let k = 1; k < KNOTS; k++) {
        const rise = fitted.tone.knots[k] - fitted.tone.knots[k - 1];
        assert.ok(
          rise >= MIN_SLOPE * step - 1e-9 && rise <= MAX_SLOPE * step + 1e-9,
        );
      }
      assert.ok(fitted.tone.saturation >= SATURATION_MIN);
      assert.ok(fitted.tone.saturation <= SATURATION_MAX);
    }
  });

  test('a curve outside its rules is brought within them', () => {
    const wild = [0.5, 0.1, 0.9, 0.9, 0.9, -1, 2, 0.3, 0.3, 1, 1, 1];
    const fixed = allowedCurve(wild);
    assert.ok(isAllowedCurve(fixed), fixed.join(' '));
    assert.equal(isAllowedCurve(wild), false);
  });
});

describe('previews that can’t say how the colours should be', () => {
  test('a black-and-white preview fits tones only: the render keeps its colour', () => {
    const render = scene(600, 400, 11);
    const preview = grey(toned(render, camera));
    const matched = matchPreview(render, preview);
    assert.ok(typeof matched !== 'string');
    assert.equal(matched.grey, true);
    const chosen = chooseTone(render, preview);
    assert.equal(chosen.matched, true);
    assert.equal(chosen.tone.saturation, 1);
    const result = toned(render, chosen.tone);
    assert.ok(chroma(result) > 0.8 * chroma(render), 'not made grey');
    // Its lightness follows the preview's.
    const lab = [0, 0, 0];
    const other = [0, 0, 0];
    let sum = 0;
    const count = render.width * render.height;
    for (let at = 0; at < count; at++) {
      srgbToLab(
        result.data[at * 3],
        result.data[at * 3 + 1],
        result.data[at * 3 + 2],
        lab,
      );
      srgbToLab(
        preview.data[at * 3],
        preview.data[at * 3 + 1],
        preview.data[at * 3 + 2],
        other,
      );
      sum += Math.abs(lab[0] - other[0]);
    }
    assert.ok(sum / count < 4, `lightness off by ${sum / count}`);
  });

  test('a flat preview isn’t used, and the stretch stays gentle', () => {
    const render = scene(600, 400, 13);
    const flat: Picture = {
      width: 600,
      height: 400,
      data: new Float32Array(600 * 400 * 3).fill(0.5),
    };
    assert.equal(matchPreview(render, flat), 'flat');
    const chosen = chooseTone(render, flat);
    assert.equal(chosen.matched, false);
    assert.ok(isAllowedTone(chosen.tone));
    assert.equal(chosen.tone.saturation, 1);
  });

  test('a flat render is stretched by no more than half again', () => {
    const dull: Picture = {
      width: 100,
      height: 100,
      data: Float32Array.from(
        { length: 30000 },
        (_, i) => 0.45 + (i % 7) * 0.01,
      ),
    };
    const tone = stretchTone(dull);
    assert.ok(isAllowedTone(tone));
    const gain =
      (curveTable(tone)[Math.round(0.5 * 65535)] -
        curveTable(tone)[Math.round(0.45 * 65535)]) /
      (0.05 * 65535);
    assert.ok(gain <= 1.5 + 1e-6, `gain ${gain}`);
  });

  test('another picture isn’t used', () => {
    const render = scene(600, 400, 17);
    const other = toned(scene(600, 400, 99), camera);
    const matched = matchPreview(render, other);
    assert.equal(matched, 'different');
    assert.equal(chooseTone(render, other).matched, false);
  });

  test('a preview of another shape by far isn’t used', () => {
    const render = scene(600, 400, 19);
    const square = smallCopy(toned(render, camera), 1);
    assert.equal(matchPreview(render, square), 'aspect');
  });

  test('a preview of a near shape is used, cropped from the middle', () => {
    const render = scene(600, 400, 23);
    // 4:3 from the middle of a 3:2 picture.
    const fourThree = smallCopy(toned(render, camera), 4 / 3);
    const matched = matchPreview(render, fourThree);
    assert.ok(typeof matched !== 'string', String(matched));
    assert.ok(matched.correlation >= MIN_CORRELATION);
  });

  test('a sideways or upside-down preview is turned to match', () => {
    const render = scene(600, 400, 29);
    const preview = toned(render, camera);
    for (const quarters of [1, 2, 3]) {
      const matched = matchPreview(render, turned(preview, quarters));
      assert.ok(typeof matched !== 'string', String(matched));
      assert.equal((matched.quarters + quarters) % 4, 0);
      const fitted = fitTone(matched.render, matched.preview);
      assert.ok(fitted.after < 1.5, `ΔE ${fitted.after}`);
    }
  });
});

describe('applying the tone at 16 bits', () => {
  test('the identity changes nothing, to the last bit', () => {
    const pixels = Uint16Array.from(
      { length: 3000 },
      (_, i) => (i * 2179) % 65536,
    );
    const copy = Uint16Array.from(pixels);
    toneRow(copy, identityTone(), curveTable(identityTone()));
    assert.deepEqual(copy, pixels);
  });

  test('neighbouring 16-bit values stay apart: nothing is cut to 8 bits', () => {
    const tone: Tone = { knots: camera.knots, saturation: 1.3 };
    const table = curveTable(tone);
    // A grey ramp a step at a time, around the middle.
    const ramp = new Uint16Array(3 * 512);
    for (let i = 0; i < 512; i++) ramp.fill(30000 + i, i * 3, i * 3 + 3);
    toneRow(ramp, tone, table);
    const distinct = new Set<number>();
    for (let i = 0; i < 512; i++) distinct.add(ramp[i * 3]);
    // The curve's slope there is well above a quarter: far more levels than
    // the two an 8-bit picture would have in that span.
    assert.ok(distinct.size > 128, `${distinct.size} levels`);
    for (let i = 1; i < 512; i++) assert.ok(ramp[i * 3] >= ramp[(i - 1) * 3]);
  });

  test('saturation works around luma, and clips rather than wraps', () => {
    const tone: Tone = { ...identityTone(), saturation: 1.8 };
    const pixels = Uint16Array.from([65535, 0, 0, 30000, 30000, 30000]);
    toneRow(pixels, tone, curveTable(tone));
    assert.deepEqual([...pixels.subarray(3)], [30000, 30000, 30000]);
    assert.equal(pixels[0], 65535);
    assert.equal(pixels[1], 0);
    assert.equal(pixels[2], 0);
  });
});
