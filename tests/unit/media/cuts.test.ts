// SPDX-License-Identifier: GPL-3.0-or-later
// Joining what is kept of a recording: one split, every kept piece joined
// with its picture and sound together, short fades at each join and none at
// the file's own ends, and cuts moved onto whole frames.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  JOIN_FADE,
  joinGraph,
  keptSeconds,
  onFrames,
  piecesOf,
} from '../../../shared/media/cuts';
import type { TimeRange } from '../../../shared/text/words';

/** Kept stretches of a file `count * 2` seconds long: the first second of
 *  every two. */
const everyOther = (count: number): TimeRange[] =>
  Array.from({ length: count }, (_, index) => ({
    start: index * 2,
    end: index * 2 + 1,
  }));

describe('the pieces a file is split into', () => {
  test('alternate between kept and cut, and cover the whole file', () => {
    const pieces = piecesOf(
      [
        { start: 1, end: 2 },
        { start: 3, end: 5 },
      ],
      6,
    );
    assert.deepEqual(
      pieces.map((piece) => [piece.start, piece.end, piece.kept]),
      [
        [0, 1, false],
        [1, 2, true],
        [2, 3, false],
        [3, 5, true],
        [5, 6, false],
      ],
    );
  });
});

describe('the join graph', () => {
  test('is nothing where nothing is kept, and a pass-through where all is', () => {
    assert.equal(joinGraph([], 10, { video: true }), null);
    assert.equal(
      joinGraph([{ start: 0, end: 10 }], 10, { video: true }),
      '[0:v:0]null[v];[0:a:0]anull[a]',
    );
    assert.equal(
      joinGraph([{ start: 0, end: 10 }], 10, { video: false }),
      '[0:a:0]anull[a]',
    );
  });

  test('joins 200 kept pieces, each with its picture and its sound together', () => {
    const kept = everyOther(200);
    const graph = joinGraph(kept, 400, { video: true })!;
    const lines = graph.split(';\n');
    // One split of each stream, into 400 pieces at 399 places.
    const split = lines[0].match(/^\[0:v:0\]segment=timestamps=([^[]+)/)!;
    assert.equal(split[1].split('|').length, 399);
    assert.match(lines[1], /^\[0:a:0\]asegment=timestamps=/);
    assert.equal(lines[1].split('timestamps=')[1].split('[')[0], split[1]);
    // The cut pieces go nowhere.
    assert.equal(
      lines.filter((line) => line.endsWith(']nullsink')).length,
      200,
    );
    assert.equal(
      lines.filter((line) => line.endsWith(']anullsink')).length,
      200,
    );
    // Concat takes each kept piece's picture and then its sound, in order.
    const concat = lines.at(-1)!;
    assert.match(concat, /concat=n=200:v=1:a=1\[v\]\[a\]$/);
    const inputs = concat.match(/\[[VA]\d+\]/g)!;
    assert.equal(inputs.length, 400);
    for (let index = 0; index < 200; index++) {
      const piece = index * 2;
      assert.equal(inputs[index * 2], `[V${piece}]`);
      assert.equal(inputs[index * 2 + 1], `[A${piece}]`);
    }
    // Both start each piece at its own start.
    assert.ok(lines.includes('[v2]setpts=PTS-STARTPTS[V2]'));
  });

  test('fades the sound at each join, but not at the file’s own start or end', () => {
    const graph = joinGraph(everyOther(3).slice(0, 3), 5, {
      video: false,
    })!;
    const fade = JOIN_FADE.toFixed(6);
    assert.ok(
      graph.includes(
        `[a0]asetpts=PTS-STARTPTS,afade=t=out:st=${(1 - JOIN_FADE).toFixed(6)}:d=${fade}[A0]`,
      ),
      graph,
    );
    assert.ok(
      graph.includes(
        `[a2]asetpts=PTS-STARTPTS,afade=t=in:d=${fade},afade=t=out:st=${(1 - JOIN_FADE).toFixed(6)}:d=${fade}[A2]`,
      ),
    );
    // The last kept piece runs to the end: faded in, not out.
    assert.ok(
      graph.includes(`[a4]asetpts=PTS-STARTPTS,afade=t=in:d=${fade}[A4]`),
    );
    assert.ok(!graph.includes('segment=timestamps=0'));
    assert.match(graph, /concat=n=3:v=0:a=1\[a\]$/);
    assert.ok(!graph.includes('[0:v'));
  });

  test('a piece shorter than two fades fades over half of it each way', () => {
    const graph = joinGraph([{ start: 1, end: 1.006 }], 2, { video: false })!;
    assert.ok(graph.includes('afade=t=in:d=0.003000'), graph);
    assert.ok(graph.includes('afade=t=out:st=0.003000:d=0.003000'), graph);
  });
});

describe('cuts on whole frames', () => {
  test('move each end to the nearest frame, the file’s end staying its end', () => {
    const moved = onFrames(
      [
        { start: 0, end: 1.013 },
        { start: 2.49, end: 3 },
        { start: 4.97, end: 5 },
      ],
      25,
      5,
    );
    assert.deepEqual(moved, [
      { start: 0, end: 1 },
      { start: 2.48, end: 3 },
      { start: 4.96, end: 5 },
    ]);
  });

  test('stretches that come to hold no frame go, and those that meet are joined', () => {
    const moved = onFrames(
      [
        { start: 1, end: 1.01 },
        { start: 2, end: 2.5 },
        { start: 2.51, end: 3 },
      ],
      25,
      10,
    );
    assert.deepEqual(moved, [{ start: 2, end: 3 }]);
  });

  test('are as given where the rate isn’t known', () => {
    const kept = [{ start: 0.123, end: 0.456 }];
    assert.deepEqual(onFrames(kept, null, 1), kept);
    assert.deepEqual(onFrames(kept, Number.NaN, 1), kept);
    assert.equal(keptSeconds(kept), 0.456 - 0.123);
  });
});
