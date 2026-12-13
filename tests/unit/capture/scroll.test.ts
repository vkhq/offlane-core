// SPDX-License-Identifier: GPL-3.0-or-later
// Joining the pictures of a scrolling capture, on twenty sets of frames made
// the way a screen shows a page: lines of text with space between, bars
// that stay put at the top and bottom, a video playing in the page, rows
// that repeat exactly, and scrolling slow, fast, uneven and back up. Each
// long picture is drawn from the plan and held against the page itself.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  BANDS,
  joinFrames,
  MAX_LONG_ROWS,
  ScrollJoiner,
  type Signature,
  signatureOf,
  type Strip,
} from '../../../shared/capture/scroll';

const WIDTH = 200;
const HEIGHT = 300;

/** A small steady generator, so each set is the same every run. */
function random(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** A page: lines of text, each 12 rows of marks of differing grey, with
 *  6 rows of paper between, and now and then a wider gap. `dark` swaps
 *  paper and ink. */
function page(
  rows: number,
  seed: number,
  options: { dark?: boolean; gaps?: number; width?: number } = {},
): Uint8Array {
  const width = options.width ?? WIDTH;
  const next = random(seed);
  const paper = options.dark ? 20 : 250;
  const out = new Uint8Array(width * rows).fill(paper);
  let y = 0;
  while (y < rows) {
    const indent = Math.floor(next() * 30);
    const length = Math.floor(width * (0.4 + next() * 0.55));
    for (let r = 0; r < 12 && y + r < rows; r++) {
      for (let x = indent; x < Math.min(width, indent + length); x++) {
        if (next() < 0.35) {
          const ink = Math.floor(next() * 120);
          out[(y + r) * width + x] = options.dark ? 255 - ink : ink;
        }
      }
    }
    y += 18;
    if (options.gaps && next() < 0.1) y += options.gaps;
  }
  return out;
}

/** A page of one block of rows, repeated exactly. */
function repeating(rows: number, seed: number): Uint8Array {
  const block = page(18, seed);
  const out = new Uint8Array(WIDTH * rows);
  for (let y = 0; y < rows; y++) {
    out.set(
      block.subarray((y % 18) * WIDTH, ((y % 18) + 1) * WIDTH),
      y * WIDTH,
    );
  }
  return out;
}

/** A bar of `rows`, with marks along it and a rule at its edge. */
function bar(rows: number, seed: number, ruleAtTop: boolean): Uint8Array {
  const next = random(seed);
  const out = new Uint8Array(WIDTH * rows).fill(200);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < WIDTH; x++) {
      if (next() < 0.2) out[y * WIDTH + x] = Math.floor(next() * 90);
    }
  }
  const rule = ruleAtTop ? 0 : rows - 1;
  out.fill(90, rule * WIDTH, (rule + 1) * WIDTH);
  return out;
}

interface Scene {
  /** The page, `width` wide. */
  page: Uint8Array;
  width?: number;
  /** Where each frame shows the page from: its first row below the
   *  header. */
  at: number[];
  header?: Uint8Array;
  footer?: Uint8Array;
  /** A video in the page: rows [top, top + rows) of the page change in
   *  every frame. */
  video?: { top: number; rows: number };
  /** Offlane scrolled: each frame tells how far, as the helper does. */
  hinted?: boolean;
}

/** The frames of a scene, as greys `HEIGHT` rows tall. */
function frames(scene: Scene): Uint8Array[] {
  const width = scene.width ?? WIDTH;
  const top = scene.header ? scene.header.length / width : 0;
  const bottom = scene.footer ? scene.footer.length / width : 0;
  return scene.at.map((at, k) => {
    const frame = new Uint8Array(width * HEIGHT);
    if (scene.header) frame.set(scene.header, 0);
    const band = HEIGHT - top - bottom;
    frame.set(
      scene.page.subarray(at * width, (at + band) * width),
      top * width,
    );
    if (scene.footer) frame.set(scene.footer, (HEIGHT - bottom) * width);
    if (scene.video) {
      const next = random(1000 + k);
      for (let r = 0; r < scene.video.rows; r++) {
        const y = scene.video.top + r - at;
        if (y < 0 || y >= band) continue;
        for (let x = 20; x < width - 20; x++) {
          frame[(top + y) * width + x] = Math.floor(next() * 256);
        }
      }
    }
    return frame;
  });
}

/** Runs a scene through the joiner, and draws the long picture its plan
 *  makes. */
function join(scene: Scene) {
  const width = scene.width ?? WIDTH;
  const made = frames(scene);
  const joiner = new ScrollJoiner();
  const added = made.map((grey, k) =>
    joiner.add(
      k,
      signatureOf(grey, width, HEIGHT),
      scene.hinted && k > 0 ? scene.at[k] - scene.at[k - 1] : null,
    ),
  );
  const plan = joiner.plan();
  const picture = draw(plan, made, width);
  return { joiner, plan, picture, added };
}

function draw(plan: Strip[], made: Uint8Array[], width: number) {
  const height = plan.reduce((most, s) => Math.max(most, s.at + s.rows), 0);
  const out = new Uint8Array(width * height);
  for (const strip of plan) {
    out.set(
      made[strip.frame].subarray(
        strip.from * width,
        (strip.from + strip.rows) * width,
      ),
      strip.at * width,
    );
  }
  return { height, grey: out };
}

/** The long picture a scene should make, showing the page from `from` to
 *  `to` (rows of the page). */
function expected(scene: Scene, from: number, to: number) {
  const width = scene.width ?? WIDTH;
  const parts = [
    scene.header ?? new Uint8Array(0),
    scene.page.subarray(from * width, to * width),
    scene.footer ?? new Uint8Array(0),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const band = (scene: Scene) =>
  HEIGHT -
  (scene.header ? scene.header.length / WIDTH : 0) -
  (scene.footer ? scene.footer.length / WIDTH : 0);

/** Positions from `start`, `count` frames, `step` rows apart. */
const steady = (start: number, step: number, count: number) =>
  Array.from({ length: count }, (_, k) => start + k * step);

/** Whether two pictures match but for rows of a video. */
function sameBut(
  a: Uint8Array,
  b: Uint8Array,
  skip: (row: number) => boolean,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i] && !skip(Math.floor(i / WIDTH))) return false;
  }
  return true;
}

/** A whole page, joined exactly from its first frame's top to its last
 *  frame's bottom. */
function joinsWhole(scene: Scene) {
  const { joiner, picture } = join(scene);
  assert.equal(joiner.stop, null);
  const from = Math.min(...scene.at);
  const to = Math.max(...scene.at) + band(scene);
  assert.deepEqual(picture.grey, expected(scene, scene.at[0], to));
  assert.ok(from <= scene.at[0]);
  return joiner;
}

describe('twenty sets of frames', () => {
  test('1. text, scrolled steadily', () => {
    joinsWhole({ page: page(3000, 1), at: steady(0, 80, 30) });
  });

  test('2. text, scrolled a few rows at a time', () => {
    joinsWhole({ page: page(1000, 2), at: steady(0, 3, 120) });
  });

  test('3. text, scrolled nearly a whole area at a time', () => {
    joinsWhole({ page: page(4000, 3), at: steady(0, HEIGHT - 40, 12) });
  });

  test('4. a bar at the top that stays put is kept once', () => {
    const scene = { page: page(3000, 4), header: bar(40, 40, false) };
    const joiner = joinsWhole({ ...scene, at: steady(0, 70, 30) });
    assert.equal(joiner.height, 40 + 29 * 70 + 260);
  });

  test('5. a bar at the bottom that stays put is kept once, at the end', () => {
    joinsWhole({
      page: page(3000, 5),
      footer: bar(30, 50, true),
      at: steady(0, 90, 25),
    });
  });

  test('6. bars at the top and the bottom', () => {
    joinsWhole({
      page: page(3000, 6),
      header: bar(44, 61, false),
      footer: bar(36, 62, true),
      at: steady(0, 60, 35),
    });
  });

  test('7. text in dark colours', () => {
    joinsWhole({ page: page(3000, 7, { dark: true }), at: steady(0, 75, 30) });
  });

  test('8. a wider area, as a sharper display gives', () => {
    const width = 640;
    const scene = {
      page: page(3000, 8, { width }),
      width,
      at: steady(0, 110, 20),
    };
    const made = frames(scene);
    const joiner = new ScrollJoiner();
    for (const [k, grey] of made.entries()) {
      assert.equal(
        joiner.add(k, signatureOf(grey, width, HEIGHT)).kind === 'stopped',
        false,
      );
    }
    const picture = draw(joiner.plan(), made, width);
    assert.deepEqual(
      picture.grey,
      scene.page.subarray(0, (19 * 110 + HEIGHT) * width),
    );
  });

  test('9. scrolled unevenly, fast and slow', () => {
    const next = random(9);
    const at = [0];
    for (let k = 0; k < 40; k++) at.push(at[k] + 1 + Math.floor(next() * 200));
    joinsWhole({ page: page(9000, 9), at });
  });

  test('10. scrolled back up, then down past where it was', () => {
    const at = [0, 80, 160, 240, 200, 120, 60, 140, 240, 320, 400];
    joinsWhole({ page: page(2000, 10), at });
  });

  test('11. the same frame again and again adds nothing', () => {
    const at = [0, 0, 0, 90, 90, 180, 180, 180];
    const { added } = join({ page: page(2000, 11), at });
    joinsWhole({ page: page(2000, 11), at });
    assert.deepEqual(
      added.map((a) => a.kind),
      [
        'kept',
        'unused',
        'unused',
        'kept',
        'unused',
        'kept',
        'unused',
        'unused',
      ],
    );
  });

  test('12. long empty stretches between the text', () => {
    joinsWhole({ page: page(5000, 12, { gaps: 120 }), at: steady(0, 70, 50) });
  });

  test('13. a video playing in the page as it scrolls', () => {
    const scene: Scene = {
      page: page(3000, 13),
      video: { top: 500, rows: 60 },
      at: steady(0, 70, 30),
    };
    const { joiner, picture } = join(scene);
    assert.equal(joiner.stop, null);
    const want = expected(scene, 0, 29 * 70 + HEIGHT);
    assert.ok(sameBut(picture.grey, want, (row) => row >= 500 && row < 560));
  });

  test('14. a video playing while nothing scrolls adds nothing', () => {
    const scene: Scene = {
      page: page(2000, 14),
      video: { top: 100, rows: 50 },
      at: [0, 0, 0, 0, 80, 80, 80, 160],
    };
    const { joiner, added } = join(scene);
    assert.equal(joiner.stop, null);
    assert.deepEqual(
      added.map((a) => a.kind),
      [
        'kept',
        'unused',
        'unused',
        'unused',
        'kept',
        'unused',
        'unused',
        'kept',
      ],
    );
    assert.equal(joiner.height, 160 + HEIGHT);
  });

  test('15. a video with bars at the top and bottom, Offlane scrolling', () => {
    const scene: Scene = {
      page: page(3000, 15),
      header: bar(40, 151, false),
      footer: bar(30, 152, true),
      video: { top: 400, rows: 40 },
      at: steady(0, 130, 15),
      hinted: true,
    };
    const { joiner, picture } = join(scene);
    assert.equal(joiner.stop, null);
    const want = expected(scene, 0, 14 * 130 + band(scene));
    assert.ok(sameBut(picture.grey, want, (row) => row >= 440 && row < 480));
  });

  test('16. rows that repeat exactly, Offlane scrolling, join where it scrolled', () => {
    joinsWhole({
      page: repeating(3000, 16),
      at: steady(0, 50, 30),
      hinted: true,
    });
  });

  test('17. rows that repeat exactly, scrolled by hand, stop at the first doubt', () => {
    const scene = { page: repeating(3000, 17), at: steady(0, 50, 10) };
    const { joiner, picture, added } = join(scene);
    assert.equal(joiner.stop, 'unsure');
    assert.deepEqual(added[1], { kind: 'stopped', why: 'unsure' });
    // What was sound is kept: the first frame.
    assert.deepEqual(picture.grey, expected(scene, 0, HEIGHT));
  });

  test('18. scrolled past the area between two frames, stop and keep what joined', () => {
    const at = [0, 100, 200, 300, 300 + HEIGHT + 50, 800];
    const scene = { page: page(3000, 18), at };
    const { joiner, picture, added } = join(scene);
    assert.equal(joiner.stop, 'unsure');
    assert.equal(added[4].kind, 'stopped');
    assert.equal(added[5].kind, 'stopped');
    assert.deepEqual(picture.grey, expected(scene, 0, 300 + HEIGHT));
  });

  test('19. scrolled by too little a share of the area between frames to trust', () => {
    // Fewer shared rows than a tenth of the area.
    const at = [0, 100, 100 + HEIGHT - 12];
    const scene = { page: page(3000, 19), at };
    const { joiner, picture } = join(scene);
    assert.equal(joiner.stop, 'unsure');
    assert.deepEqual(picture.grey, expected(scene, 0, 100 + HEIGHT));
  });

  test('20. a page longer than one picture can hold is cut where it can', () => {
    const scene = {
      page: page(MAX_LONG_ROWS + 2000, 20),
      at: steady(0, 250, 165),
    };
    const { joiner, picture, added } = join(scene);
    assert.equal(joiner.stop, 'longest');
    assert.equal(joiner.height, MAX_LONG_ROWS);
    assert.equal(added.at(-1)?.kind, 'stopped');
    assert.deepEqual(picture.grey, expected(scene, 0, MAX_LONG_ROWS));
  });
});

describe('the parts of a join', () => {
  test('a row is its bands of grey, averaged', () => {
    const grey = new Uint8Array(BANDS * 2 * 2);
    for (let x = 0; x < BANDS * 2; x++) grey[x] = x % 2 === 0 ? 0 : 100;
    grey.fill(7, BANDS * 2);
    const signature = signatureOf(grey, BANDS * 2, 2);
    assert.deepEqual(
      [...signature.rows.subarray(0, BANDS)],
      Array(BANDS).fill(50),
    );
    assert.deepEqual([...signature.rows.subarray(BANDS)], Array(BANDS).fill(7));
  });

  test('narrower than the bands, every band still has a pixel', () => {
    const signature = signatureOf(new Uint8Array([10, 20, 30]), 3, 1);
    assert.equal(signature.rows.length, BANDS);
    assert.ok(
      [...signature.rows].every((v) => v === 10 || v === 20 || v === 30),
    );
  });

  test('too few pixels for the size given are refused', () => {
    assert.throws(() => signatureOf(new Uint8Array(10), 5, 5));
  });

  test('pictures of two sizes never join', () => {
    const a = signatureOf(page(HEIGHT, 1), WIDTH, HEIGHT);
    const b: Signature = {
      ...a,
      height: HEIGHT - 1,
      rows: a.rows.subarray(BANDS),
    };
    assert.deepEqual(joinFrames(a, b), { kind: 'unsure' });
  });

  test('a page all one colour can be scrolled through as nothing', () => {
    const blank = new Uint8Array(WIDTH * HEIGHT).fill(255);
    const a = signatureOf(blank, WIDTH, HEIGHT);
    assert.deepEqual(joinFrames(a, a), { kind: 'same' });
  });

  test('a join down tells the rows scrolled, and bars that stayed', () => {
    const scene: Scene = {
      page: page(1000, 21),
      header: bar(20, 211, false),
      at: [0, 45],
    };
    const [a, b] = frames(scene).map((g) => signatureOf(g, WIDTH, HEIGHT));
    assert.deepEqual(joinFrames(a, b), {
      kind: 'moved',
      dy: 45,
      top: 20,
      bottom: 0,
    });
    assert.deepEqual(joinFrames(b, a), {
      kind: 'moved',
      dy: -45,
      top: 20,
      bottom: 0,
    });
  });

  test('nothing is joined before the first frame, nor after a stop', () => {
    const joiner = new ScrollJoiner();
    assert.deepEqual(joiner.plan(), []);
    assert.equal(joiner.height, 0);
    const made = frames({ page: page(2000, 22), at: [0, 900, 950] });
    joiner.add(0, signatureOf(made[0], WIDTH, HEIGHT));
    assert.equal(
      joiner.add(1, signatureOf(made[1], WIDTH, HEIGHT)).kind,
      'stopped',
    );
    // A good join after the doubt is not taken: what follows is unsure.
    assert.equal(
      joiner.add(2, signatureOf(made[2], WIDTH, HEIGHT)).kind,
      'stopped',
    );
    assert.deepEqual(joiner.frameNumbers(), [0]);
  });
});
