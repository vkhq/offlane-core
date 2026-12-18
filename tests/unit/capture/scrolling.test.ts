// SPDX-License-Identifier: GPL-3.0-or-later
// A scrolling capture taken on a real temporary folder, with a fake helper
// writing real pictures of a page as it scrolls: the long picture made and
// kept, each way it can end (Done from the helper or the app, the end of
// the page, Esc, Cancel, a join that can't be trusted, the helper
// failing), and that nothing is left behind of the pictures it was made
// from, whichever way that is.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import sharp from 'sharp';

import {
  type ScrollLine,
  type ScrollProgress,
  type ScrollRequest,
  type ScrollStop,
  scrollFrameName,
} from '../../../shared/capture/scroll';
import { CAPTURE_WORDS, type Capture } from '../../../shared/capture/types';
import { HelperError, type HelperRun } from '../../../src/helper/run';
import type { WatchListener } from '../../../src/helper/watch';
import { Captures } from '../../../src/capture/captures';
import type { StartScrollWatch } from '../../../src/capture/scrolling';
import { CAPTURE_LIST, CaptureStore } from '../../../src/capture/store';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'scrolling-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;

/** An area 100 × 150 points of a Retina display: pictures 200 × 300. */
const AREA = { kind: 'area', display: 1, rect: [0, 0, 100, 150] } as const;
const WIDTH = 200;
const HEIGHT = 300;

/** A page of lines of text, the same every run. */
function page(rows: number): Uint8Array {
  let state = 7;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const out = new Uint8Array(WIDTH * rows).fill(250);
  for (let y = 0; y + 12 <= rows; y += 18) {
    for (let r = 0; r < 12; r++) {
      for (let x = 10; x < WIDTH - 10; x++) {
        if (next() < 0.35) out[(y + r) * WIDTH + x] = Math.floor(next() * 120);
      }
    }
  }
  return out;
}

const PAGE = page(3000);

/** The part of the page an area scrolled to `at` shows. */
const view = (at: number) => PAGE.subarray(at * WIDTH, (at + HEIGHT) * WIDTH);

/** A helper's scrolling capture, driven by the test. */
interface Driven {
  request: ScrollRequest;
  /** Writes picture `seq` of the page at `at`, then tells of it. */
  frame(
    seq: number,
    at: number,
    extra?: Partial<Extract<ScrollLine, { type: 'frame' }>>,
  ): Promise<void>;
  say(line: ScrollLine): void;
  end(error: HelperError): void;
  finished: boolean;
  stopped: boolean;
}

function fakeWatch() {
  // One promise for each capture started, made by whichever side comes
  // first: the watch starting, or the test waiting for it.
  const resolvers: ((driven: Driven) => void)[] = [];
  const promises: Promise<Driven>[] = [];
  const slot = (n: number) => {
    promises[n] ??= new Promise<Driven>((resolve) => {
      resolvers[n] = resolve;
    });
    return promises[n];
  };
  let made = 0;
  let waited = 0;
  const watch: StartScrollWatch = (request, listener) => {
    const driven: Driven = {
      request,
      finished: false,
      stopped: false,
      async frame(seq, at, extra = {}) {
        const pixels =
          extra.height === undefined
            ? view(at)
            : new Uint8Array(WIDTH * extra.height);
        await sharp(Buffer.from(pixels), {
          raw: { width: WIDTH, height: extra.height ?? HEIGHT, channels: 1 },
        })
          .png()
          .toFile(path.join(request.folder, scrollFrameName(seq)));
        (listener as WatchListener<'capture-scroll'>).onState({
          type: 'frame',
          seq,
          width: WIDTH,
          height: HEIGHT,
          scale: 2,
          scrolled: null,
          ...extra,
        });
      },
      say: (line) => listener.onState(line),
      end: (error) => listener.onEnd(error),
    };
    void slot(made);
    resolvers[made++](driven);
    return {
      stop: () => {
        driven.stopped = true;
      },
      finish: async () => {
        driven.finished = true;
      },
    };
  };
  return {
    watch,
    /** The next capture, once its watch has started. */
    started: () => slot(waited++),
  };
}

function setUp(
  options: {
    allowed?: boolean;
    scrolling?: boolean;
    draw?: () => Promise<Buffer | null>;
  } = {},
) {
  const dir = path.join(root, `s${dirs++}`);
  const store = new CaptureStore(dir);
  const fake = fakeWatch();
  const taken: Capture[] = [];
  const progress: ScrollProgress[] = [];
  const asked: string[] = [];
  let accessibility = 0;
  const helper = (async (command) => {
    asked.push(command);
    if (command === 'capture-pick') {
      return { picked: { ...AREA, bounds: { width: 1512, height: 982 } } };
    }
    throw new Error(`Not asked of a scrolling capture: ${command}`);
  }) as HelperRun;
  const captures = new Captures({
    store,
    helper,
    screenRecording: () => options.allowed ?? true,
    askScreenRecording: async () => {},
    leaveOut: ['app.offlane.desktop'],
    onTaken: (capture) => taken.push(capture),
    wait: async () => {},
    ...(options.scrolling !== false && {
      scrolling: {
        watch: fake.watch,
        askAccessibility: async () => {
          accessibility += 1;
        },
        ...(options.draw && { draw: options.draw }),
      },
    }),
    onScrolling: (one) => progress.push(one),
  });
  return {
    dir,
    store,
    captures,
    fake,
    taken,
    progress,
    asked,
    accessibility: () => accessibility,
  };
}

const left = (dir: string) =>
  existsSync(dir) ? readdirSync(dir).filter((n) => n !== CAPTURE_LIST) : [];

/** The kept picture, as grey. */
async function greyOf(file: string) {
  const { data, info } = await sharp(file)
    .removeAlpha()
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { grey: new Uint8Array(data), height: info.height, width: info.width };
}

function near(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++)
    if (Math.abs(a[i] - b[i]) > 1) return false;
  return true;
}

describe('a scrolling capture', () => {
  test('is joined into one long picture, kept as any other capture', async () => {
    const { dir, store, captures, fake, taken, progress } = setUp();
    const taking = captures.take('scrolling');
    const helper = await fake.started();
    assert.deepEqual(
      {
        ...helper.request,
        folder: path.basename(path.dirname(helper.request.folder)),
      },
      {
        display: 1,
        rect: [0, 0, 100, 150],
        folder: path.basename(dir),
        leaveOut: ['app.offlane.desktop'],
      },
    );
    helper.say({ type: 'shown', app: 'Notes' });
    for (const [seq, at] of [0, 90, 90, 180, 120, 270, 360].entries()) {
      await helper.frame(seq, at);
    }
    helper.say({ type: 'finish' });
    const capture = await taking;
    assert.ok(capture);
    assert.equal(helper.finished, true);
    assert.deepEqual(
      {
        width: capture.width,
        height: capture.height,
        scale: capture.scale,
        app: capture.app,
        taken: capture.taken,
      },
      {
        width: WIDTH,
        height: 360 + HEIGHT,
        scale: 2,
        app: 'Notes',
        // A long picture of an area is a picture of an area still.
        taken: 'area',
      },
    );
    assert.deepEqual(taken, [capture]);
    const file = await store.pathOf(capture.id);
    assert.ok(file);
    const kept = await greyOf(file);
    assert.ok(near(kept.grey, PAGE.subarray(0, (360 + HEIGHT) * WIDTH)));
    // The pictures it was made from are gone, with their folder.
    assert.deepEqual(left(dir), [path.basename(file)]);
    assert.equal(progress.at(-1)?.height, 360 + HEIGHT);
    assert.equal(progress.at(-1)?.frames, 7);
  });

  test('pictures that add nothing are deleted as they come', async () => {
    const { captures, fake } = setUp();
    const taking = captures.take('scrolling');
    const helper = await fake.started();
    await helper.frame(0, 0);
    await helper.frame(1, 0);
    await helper.frame(2, 80);
    await helper.frame(3, 40);
    // Each is read in turn: a picture of the same size as one already
    // there shows the queue is through.
    await helper.frame(4, 80);
    const before = Date.now();
    while (
      readdirSync(helper.request.folder).length > 2 &&
      Date.now() - before < 5000
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(readdirSync(helper.request.folder).sort(), [
      scrollFrameName(0),
      scrollFrameName(2),
    ]);
    captures.finish();
    assert.ok(await taking);
  });

  test('Done from the app finishes it, as from the helper', async () => {
    const { captures, fake } = setUp();
    assert.equal(captures.finish(), false);
    const taking = captures.take('scrolling');
    const helper = await fake.started();
    await helper.frame(0, 0);
    await helper.frame(1, 100);
    assert.equal(captures.finish(), true);
    const capture = await taking;
    assert.equal(capture?.height, 100 + HEIGHT);
    assert.equal(helper.finished, true);
  });

  test('the end of the page finishes it', async () => {
    const { captures, fake } = setUp();
    const taking = captures.take('scrolling');
    const helper = await fake.started();
    await helper.frame(0, 0, { scrolled: null });
    await helper.frame(1, 120, { scrolled: 120 });
    helper.say({ type: 'bottom' });
    assert.equal((await taking)?.height, 120 + HEIGHT);
  });

  test('a small copy can be had while it grows', async () => {
    const { captures, fake } = setUp();
    assert.equal(await captures.preview(100), null);
    const taking = captures.take('scrolling');
    const helper = await fake.started();
    assert.equal(await captures.preview(100), null);
    await helper.frame(0, 0);
    await helper.frame(1, 150);
    // Read in turn, so asked until the second is joined: half the size of
    // a picture 450 tall.
    let preview = null;
    for (let i = 0; i < 100; i++) {
      preview = await captures.preview(100);
      if (preview?.height === 225) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(preview);
    assert.deepEqual(
      { width: preview.width, height: preview.height },
      { width: 100, height: 225 },
    );
    const meta = await sharp(preview.jpeg).metadata();
    assert.deepEqual(
      [meta.format, meta.width, meta.height],
      ['jpeg', 100, 225],
    );
    captures.finish();
    await taking;
  });
});

describe('ending without a picture', () => {
  test('Esc or Cancel in the helper keeps nothing', async () => {
    const { dir, captures, fake, taken } = setUp();
    const taking = captures.take('scrolling');
    const helper = await fake.started();
    await helper.frame(0, 0);
    await helper.frame(1, 100);
    helper.say({ type: 'cancel' });
    assert.equal(await taking, null);
    assert.equal(helper.stopped, true);
    assert.deepEqual(taken, []);
    assert.deepEqual(left(dir), []);
    assert.equal(captures.busy, false);
  });

  test('Cancel from the app keeps nothing, and frees the place', async () => {
    const { dir, captures, fake } = setUp();
    const taking = captures.take('scrolling');
    const helper = await fake.started();
    await helper.frame(0, 0);
    assert.equal(captures.cancel(), true);
    assert.equal(await taking, null);
    assert.equal(helper.stopped, true);
    assert.deepEqual(left(dir), []);
    const again = captures.take('scrolling');
    const next = await fake.started();
    next.say({ type: 'cancel' });
    assert.equal(await again, null);
  });

  test('the caller going ends it the same way', async () => {
    const { dir, captures, fake } = setUp();
    const caller = new AbortController();
    const taking = captures.take('scrolling', { signal: caller.signal });
    const helper = await fake.started();
    await helper.frame(0, 0);
    caller.abort();
    assert.equal(await taking, null);
    assert.deepEqual(left(dir), []);
  });

  test('finished before any picture, there is nothing to keep', async () => {
    const { dir, captures, fake, taken } = setUp();
    const taking = captures.take('scrolling');
    const helper = await fake.started();
    helper.say({ type: 'finish' });
    assert.equal(await taking, null);
    assert.deepEqual(taken, []);
    assert.deepEqual(left(dir), []);
  });

  test('without Screen Recording, nothing is shown or asked of the helper', async () => {
    const { captures, asked } = setUp({ allowed: false });
    await assert.rejects(captures.take('scrolling'), {
      message: CAPTURE_WORDS.allow,
    });
    assert.deepEqual(asked, []);
  });

  test('without the helper’s scrolling, none is offered', async () => {
    const { captures, asked } = setUp({ scrolling: false });
    await assert.rejects(captures.take('scrolling'), {
      message: CAPTURE_WORDS.failed,
    });
    assert.deepEqual(asked, []);
  });

  test('the helper failing before any picture says why', async () => {
    for (const [code, words] of [
      ['not-enabled', CAPTURE_WORDS.allow],
      ['unsupported-os', CAPTURE_WORDS.tooOld],
      ['failed', CAPTURE_WORDS.failed],
    ] as const) {
      const { dir, captures, fake } = setUp();
      const taking = captures.take('scrolling');
      const helper = await fake.started();
      helper.end(new HelperError(code, 'No.'));
      await assert.rejects(taking, { message: words });
      assert.deepEqual(left(dir), []);
    }
  });
});

describe('failing to keep it', () => {
  test('a picture that can’t be drawn is said plainly, with no path', async () => {
    const { dir, captures, fake, taken } = setUp({
      draw: async () => {
        throw new Error(`${root}/secret/frame-0.png: unable to open`);
      },
    });
    const taking = captures.take('scrolling');
    const helper = await fake.started();
    await helper.frame(0, 0);
    helper.say({ type: 'finish' });
    await assert.rejects(taking, (error: Error) => {
      assert.equal(error.message, CAPTURE_WORDS.failed);
      return true;
    });
    assert.deepEqual(taken, []);
    assert.deepEqual(left(dir), []);
  });
});

describe('stopping by itself, keeping what joined', () => {
  async function stops(
    drive: (helper: Driven) => Promise<void>,
  ): Promise<{ capture: Capture | null; why: ScrollStop | null; dir: string }> {
    const { dir, captures, fake } = setUp();
    let why: ScrollStop | null = null;
    const taking = captures.take('scrolling', {
      onStopped: (one) => {
        why = one;
      },
    });
    const helper = await fake.started();
    await drive(helper);
    const capture = await taking;
    assert.equal(helper.finished, true);
    return { capture, why, dir };
  }

  test('scrolled too far between two pictures to join', async () => {
    const { capture, why, dir } = await stops(async (helper) => {
      await helper.frame(0, 0);
      await helper.frame(1, 100);
      await helper.frame(2, 100 + HEIGHT + 40);
    });
    assert.equal(why, 'unsure');
    assert.equal(capture?.height, 100 + HEIGHT);
    assert.equal(left(dir).length, 1);
  });

  test('a picture of another size', async () => {
    const { capture, why } = await stops(async (helper) => {
      await helper.frame(0, 0);
      await helper.frame(1, 100);
      await helper.frame(2, 200, { height: HEIGHT - 20 });
    });
    // Not a join in doubt: the pictures stopped fitting the area.
    assert.equal(why, null);
    assert.equal(capture?.height, 100 + HEIGHT);
  });

  test('pictures out of order', async () => {
    const { capture } = await stops(async (helper) => {
      await helper.frame(0, 0);
      await helper.frame(1, 100);
      // Told of again: a helper that can't be trusted with the rest.
      helper.say({
        type: 'frame',
        seq: 1,
        width: WIDTH,
        height: HEIGHT,
        scale: 2,
        scrolled: null,
      });
    });
    assert.equal(capture?.height, 100 + HEIGHT);
  });

  test('the helper failing after some pictures', async () => {
    const { capture } = await stops(async (helper) => {
      await helper.frame(0, 0);
      await helper.frame(1, 150);
      helper.end(new HelperError('failed', 'Gone.'));
    });
    assert.equal(capture?.height, 150 + HEIGHT);
  });
});

describe('Offlane scrolling for the person', () => {
  test('without Accessibility, it is asked for once and the app told', async () => {
    const { captures, fake, progress, accessibility } = setUp();
    const taking = captures.take('scrolling');
    const helper = await fake.started();
    helper.say({ type: 'scroll-refused' });
    helper.say({ type: 'scroll-refused' });
    assert.equal(accessibility(), 1);
    assert.equal(
      progress.filter((one) => one.needs === 'accessibility').length,
      2,
    );
    helper.say({ type: 'cancel' });
    await taking;
  });
});

describe('the capture folder', () => {
  test('a sweep while it runs leaves its pictures alone', async () => {
    const { captures, fake } = setUp();
    const taking = captures.take('scrolling');
    const helper = await fake.started();
    await helper.frame(0, 0);
    await captures.sweep();
    assert.ok(existsSync(path.join(helper.request.folder, scrollFrameName(0))));
    await helper.frame(1, 60);
    captures.finish();
    assert.equal((await taking)?.height, 60 + HEIGHT);
  });

  test('the folder of one a stopped core left is swept', async () => {
    const { dir, captures } = setUp();
    const leftover = path.join(
      dir,
      'scrolling-0b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c',
    );
    mkdirSync(leftover, { recursive: true });
    await sharp({
      create: { width: 2, height: 2, channels: 3, background: '#fff' },
    })
      .png()
      .toFile(path.join(leftover, scrollFrameName(0)));
    await captures.sweep();
    assert.deepEqual(left(dir), []);
  });
});
