import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { LauncherDatabase } from '../../src/launcher/database';
import type { KeySealer } from '../../src/launcher/db';
import {
  ClipboardFeature,
  SWEEP_JOB,
} from '../../src/launcher/features/clipboard/feature';
import { ClipHistory } from '../../src/launcher/features/clipboard/history';
import {
  type ClipboardSource,
  ClipboardWatcher,
} from '../../src/launcher/features/clipboard/watcher';
import { type Clock, Scheduler } from '../../src/launcher/scheduler';
import {
  type ClipPersist,
  DEFAULT_CLIPBOARD,
  MAX_MEMORY_CLIPS,
  MAX_IMAGE_BYTES,
  COUNT_POLL_MS,
  POLL_MS,
  SECRET_MARKERS,
} from '../../shared/launcher/clipboard';
import type { Job } from '../../shared/launcher/timers';

const root = mkdtempSync(path.join(tmpdir(), 'launcher-clipboard-'));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => path.join(root, String((dirs += 1)));

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const t0 = Date.UTC(2026, 10, 30, 12);

/** A clock that only moves when told to. */
class FakeClock implements Clock {
  time = t0;
  private waits: { at: number; done: () => void }[] = [];
  now = () => this.time;
  wait = (ms: number, done: () => void) => {
    const entry = { at: this.time + ms, done };
    this.waits.push(entry);
    return () => {
      this.waits = this.waits.filter((one) => one !== entry);
    };
  };
  pending = () => this.waits.length;
  /** What a wait began, to let it finish before moving on. */
  idle: () => Promise<void> = async () => {};
  /** Moves on, calling each wait that ends, and lets what they began run. */
  async pass(ms: number) {
    const end = this.time + ms;
    for (;;) {
      const next = [...this.waits].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > end) break;
      this.time = next.at;
      this.waits = this.waits.filter((one) => one !== next);
      next.done();
      // Not for ever: a test may be holding a read.
      await Promise.race([
        this.idle(),
        new Promise((resolve) => setTimeout(resolve, 50)),
      ]);
      await settle();
    }
    this.time = end;
  }
}

/** Lets promises under way finish. */
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise(setImmediate);
};

/** The clipboard, as the watcher sees it. */
class FakeClipboard implements ClipboardSource {
  text = '';
  image: Buffer | null = null;
  markers = new Set<string>();
  broken = false;
  reads = 0;
  /** While set, a read waits for it. */
  hold: Promise<void> | null = null;
  has = async (format: string) => {
    if (this.broken) throw new Error('can’t tell');
    return this.markers.has(format);
  };
  readText = async () => {
    this.reads += 1;
    if (this.hold) await this.hold;
    return this.text;
  };
  readImage = async (max: number) => {
    this.reads += 1;
    if (!this.image) return null;
    return this.image.length > max ? ('too-big' as const) : this.image;
  };
}

async function setUp({
  limits,
}: { limits?: { clips: number; bytes: number } } = {}) {
  const dir = newDir();
  const clock = new FakeClock();
  const history = new ClipHistory({
    database: new LauncherDatabase({ dir, sealer }),
    now: clock.now,
    limits,
  });
  assert.equal(await history.open(), true);
  const source = new FakeClipboard();
  const watcher = new ClipboardWatcher({
    source,
    history,
    thumbnail: async (png) => ({
      width: 640,
      height: 480,
      thumbnail: png.subarray(0, 4),
    }),
    clock,
  });
  clock.idle = () => watcher.idle();
  /** Starts it, with nothing on the clipboard: what follows is copied. */
  const begin = async () => {
    watcher.start();
    await watcher.look();
    source.reads = 0;
  };
  return { dir, clock, history, source, watcher, begin };
}

/** Every byte of the database's files. */
const onDisk = (dir: string) =>
  Buffer.concat(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(path.join(entry.parentPath, entry.name))),
  );

describe('the clipboard watcher', () => {
  test('copying text, a link and a picture keeps three, each of its kind', async () => {
    const { clock, history, source, watcher, begin } = await setUp();
    await begin();
    source.text = 'Hello there';
    await clock.pass(0);
    source.text = 'https://example.com/watch?v=1';
    await clock.pass(POLL_MS);
    source.text = '';
    source.image = Buffer.from('PNG picture bytes');
    await clock.pass(POLL_MS);
    assert.equal(history.count(), 3);
    assert.deepEqual(
      [1, 2, 3].map((id) => history.get(id)?.kind),
      ['text', 'link', 'image'],
    );
    assert.deepEqual(
      [history.get(3)?.width, history.get(3)?.height],
      [640, 480],
    );
    watcher.stop();
    history.close();
  });

  test('what it keeps isn’t plain on disk', async () => {
    const { dir, history, source, watcher, begin } = await setUp();
    await begin();
    source.text = 'correct horse battery staple';
    await watcher.look();
    source.text = '';
    source.image = Buffer.from('a very private picture');
    await watcher.look();
    history.close();
    const bytes = onDisk(dir);
    assert.equal(history.count(), 0, 'closed');
    assert.equal(bytes.includes(Buffer.from('battery staple')), false);
    assert.equal(bytes.includes(Buffer.from('private picture')), false);
  });

  test('a copy marked secret is never read, nor kept', async () => {
    for (const marker of SECRET_MARKERS) {
      const { history, source, watcher, begin } = await setUp();
      await begin();
      source.text = 'hunter2';
      source.markers.add(marker);
      await watcher.look();
      assert.equal(source.reads, 0, marker);
      assert.equal(history.count(), 0, marker);
      history.close();
    }
  });

  test('if the markers can’t be checked, the copy is skipped', async () => {
    const { history, source, watcher, begin } = await setUp();
    await begin();
    source.text = 'hunter2';
    source.broken = true;
    await watcher.look();
    assert.equal(source.reads, 0);
    assert.equal(history.count(), 0);
    history.close();
  });

  test('a marker put there while it was read drops it', async () => {
    const { history, source, watcher, begin } = await setUp();
    await begin();
    let release = () => {};
    source.hold = new Promise((resolve) => {
      release = resolve;
    });
    source.text = 'hunter2';
    const looking = watcher.look();
    await settle();
    source.markers.add(SECRET_MARKERS[0]);
    release();
    await looking;
    assert.equal(history.count(), 0);
    history.close();
  });

  test('the same thing copied again moves to the top, not kept twice', async () => {
    const { clock, history, source, watcher, begin } = await setUp();
    await begin();
    source.text = 'one';
    await watcher.look();
    clock.time += 1000;
    source.text = 'two';
    await watcher.look();
    // Unchanged: nothing happens.
    clock.time += 1000;
    await watcher.look();
    assert.equal(history.get(2)?.lastUsed, t0 + 1000);
    clock.time += 1000;
    source.text = 'one';
    await watcher.look();
    assert.equal(history.count(), 2);
    assert.equal(history.get(1)?.lastUsed, t0 + 3000);
    assert.equal(history.get(1)?.created, t0);
    history.close();
  });

  test('what is on the clipboard as it starts isn’t kept', async () => {
    const { clock, history, source, watcher } = await setUp();
    source.text = 'from before';
    watcher.start();
    await watcher.look();
    await watcher.look();
    assert.equal(history.count(), 0);
    source.text = 'copied now';
    await watcher.look();
    assert.equal(history.count(), 1);
    // Off and on again: nor is what was copied meanwhile.
    watcher.stop();
    clock.time += DAY;
    source.text = 'copied while off';
    watcher.start();
    await watcher.look();
    await watcher.look();
    assert.equal(history.count(), 1);
    history.close();
  });

  test('a password there as it starts doesn’t cost the next copy', async () => {
    const { history, source, watcher } = await setUp();
    source.text = 'hunter2';
    source.markers.add(SECRET_MARKERS[0]);
    watcher.start();
    await watcher.look();
    source.markers.clear();
    source.text = 'copied now';
    await watcher.look();
    assert.equal(history.count(), 1);
    history.close();
  });

  test('what Offlane copies back isn’t a new copy', async () => {
    const { history, source, watcher, begin } = await setUp();
    await begin();
    source.text = 'one';
    await watcher.look();
    const hash = history.mac('text', 'something kept') ?? '';
    watcher.ownCopy(hash, 'text');
    source.text = 'something kept';
    await watcher.look();
    assert.equal(history.count(), 1);
    // A picture comes back in other bytes: still not new.
    watcher.ownCopy('picture hash', 'image');
    source.text = '';
    source.image = Buffer.from('re-encoded picture');
    await watcher.look();
    assert.equal(history.count(), 1);
    history.close();
  });

  test('turning it off stops at once, a look under way too', async () => {
    const { clock, history, source, watcher, begin } = await setUp();
    await begin();
    let release = () => {};
    source.hold = new Promise((resolve) => {
      release = resolve;
    });
    source.text = 'late';
    await clock.pass(0);
    watcher.stop();
    release();
    await settle();
    assert.equal(history.count(), 0);
    const reads = source.reads;
    await clock.pass(10 * POLL_MS);
    assert.equal(source.reads, reads);
    assert.equal(clock.pending(), 0);
    history.close();
  });

  test('a slow read is never overlapped by the next', async () => {
    const { clock, history, source, watcher, begin } = await setUp();
    await begin();
    let release = () => {};
    source.hold = new Promise((resolve) => {
      release = resolve;
    });
    source.text = 'slow';
    await clock.pass(0);
    await clock.pass(10 * POLL_MS);
    assert.equal(source.reads, 1);
    source.hold = null;
    release();
    await settle();
    await clock.pass(POLL_MS);
    assert.equal(source.reads, 2);
    assert.equal(history.count(), 1);
    watcher.stop();
    history.close();
  });

  test('paused, it reads nothing, and never keeps what was copied then', async () => {
    const { clock, history, source, watcher, begin } = await setUp();
    await begin();
    watcher.pause(5 * 60_000);
    assert.equal(watcher.isPaused(), true);
    source.text = 'during the pause';
    await clock.pass(4 * 60_000);
    assert.equal(source.reads, 0);
    await clock.pass(60_000 + 2 * POLL_MS);
    assert.ok(source.reads > 0);
    assert.equal(watcher.isPaused(), false);
    assert.equal(history.count(), 0);
    source.text = 'after it';
    await clock.pass(POLL_MS);
    assert.equal(history.count(), 1);
    // The same when it is resumed by hand.
    watcher.pause();
    source.text = 'during another';
    watcher.resume();
    await clock.pass(2 * POLL_MS);
    assert.equal(history.count(), 1);
    watcher.stop();
    history.close();
  });

  test('a look under way as it is paused keeps nothing', async () => {
    const { history, source, watcher, begin } = await setUp();
    await begin();
    let release = () => {};
    source.hold = new Promise((resolve) => {
      release = resolve;
    });
    source.text = 'just as it paused';
    const looking = watcher.look();
    await settle();
    watcher.pause();
    release();
    await looking;
    assert.equal(history.count(), 0);
    watcher.stop();
    history.close();
  });

  test('with a change count, it reads only when that has changed', async () => {
    const { clock, history, source, watcher } = await setUp();
    let count = 7;
    (source as ClipboardSource).changeCount = () => count;
    watcher.start();
    await clock.pass(0);
    const reads = source.reads;
    await clock.pass(10_000);
    assert.equal(source.reads, reads);
    source.text = 'new';
    count += 1;
    await clock.pass(COUNT_POLL_MS);
    assert.equal(history.count(), 1);
    // Something put there and taken back unseen: nothing is kept twice.
    count += 1;
    await clock.pass(COUNT_POLL_MS);
    assert.equal(history.count(), 1);
    watcher.stop();
    history.close();
  });

  test('a change during a look is looked at too', async () => {
    const { clock, history, source, watcher } = await setUp();
    let count = 1;
    (source as ClipboardSource).changeCount = () => count;
    watcher.start();
    await clock.pass(0);
    let release = () => {};
    source.hold = new Promise((resolve) => {
      release = resolve;
    });
    source.text = 'one';
    count += 1;
    await clock.pass(COUNT_POLL_MS);
    source.hold = null;
    count += 1;
    release();
    await settle();
    source.text = 'two';
    await clock.pass(2 * COUNT_POLL_MS);
    assert.equal(history.count(), 2);
    watcher.stop();
    history.close();
  });

  test('paused, what was copied isn’t kept with a change count either', async () => {
    const { clock, history, source, watcher } = await setUp();
    let count = 1;
    (source as ClipboardSource).changeCount = () => count;
    watcher.start();
    await clock.pass(0);
    watcher.pause();
    source.text = 'during the pause';
    count += 1;
    await clock.pass(1000);
    watcher.resume();
    await clock.pass(1000);
    assert.equal(history.count(), 0);
    source.text = 'after';
    count += 1;
    await clock.pass(1000);
    assert.equal(history.count(), 1);
    watcher.stop();
    history.close();
  });

  test('what Offlane puts there for a moment isn’t kept', async () => {
    const { clock, history, source, watcher } = await setUp();
    let count = 1;
    (source as ClipboardSource).changeCount = () => count;
    watcher.start();
    await clock.pass(0);
    watcher.hold(true);
    source.text = 'what was selected';
    count += 1;
    await clock.pass(1000);
    source.text = 'what was there';
    count += 1;
    watcher.hold(false);
    await clock.pass(1000);
    assert.equal(history.count(), 0);
    watcher.stop();
    history.close();
  });

  test('a copy in an excluded app is never read; others say where', async () => {
    const { clock, history, source } = await setUp();
    const front = { bundleId: 'com.example.vault', name: 'Vault' };
    const watcher = new ClipboardWatcher({
      source,
      history,
      thumbnail: async () => ({
        width: 1,
        height: 1,
        thumbnail: Buffer.alloc(0),
      }),
      frontApp: () => front,
      excluded: (bundleId) => bundleId === 'com.example.vault',
      clock,
    });
    watcher.start();
    await watcher.look();
    source.reads = 0;
    source.text = 'secret';
    await watcher.look();
    assert.equal(source.reads, 0);
    front.bundleId = 'com.apple.Safari';
    front.name = 'Safari';
    source.text = 'plain';
    await watcher.look();
    assert.equal(history.count(), 1);
    assert.equal(history.get(1)?.app, 'Safari');
    watcher.stop();
    history.close();
  });

  test('a picture over 20 MB is skipped', async () => {
    const { history, source, watcher, begin } = await setUp();
    await begin();
    source.image = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    await watcher.look();
    assert.equal(history.count(), 0);
    history.close();
  });

  test('never says what was copied, even when keeping it fails', async () => {
    const { history, source, watcher, begin } = await setUp();
    await begin();
    history.close();
    const said: unknown[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void said.push(...args);
    try {
      source.text = 'my secret text';
      (history as unknown as { mac: () => string }).mac = () => 'x';
      (history as unknown as { addText: () => never }).addText = () => {
        throw new Error('disk full');
      };
      await watcher.look();
    } finally {
      console.error = error;
    }
    assert.ok(said.length > 0);
    assert.equal(JSON.stringify(said.map(String)).includes('secret'), false);
  });
});

describe('the history', () => {
  test('forgets what is older than the setting, and the oldest past the limits', async () => {
    const { clock, history } = await setUp({
      limits: { clips: 3, bytes: 1e6 },
    });
    const add = (text: string) =>
      history.addText(text, 'text', history.mac('text', text) ?? '');
    add('old');
    clock.time += 10 * DAY;
    add('a');
    add('b');
    assert.equal(await history.sweep(7), 1);
    assert.equal(history.count(), 2);
    add('c');
    add('d');
    await settle();
    assert.equal(history.count(), 3);
    assert.equal(history.get(2), null, 'the oldest went');
    history.close();
  });

  test('says why, and touches nothing, when its key is gone', async () => {
    const dir = newDir();
    const first = new ClipHistory({
      database: new LauncherDatabase({ dir, sealer }),
    });
    await first.open();
    first.addText('kept', 'text', first.mac('text', 'kept') ?? '');
    first.close();
    const database = new LauncherDatabase({
      dir,
      sealer: {
        ...sealer,
        decrypt: async () => {
          throw new Error('gone');
        },
      },
    });
    const lost = new ClipHistory({ database });
    assert.equal(await lost.open(), false);
    const status = lost.state();
    assert.equal(status.state, 'failed');
    assert.match(status.state === 'failed' ? status.message : '', /Keychain/);
    // Clearing it alone can't be done: it can't be read.
    await assert.rejects(lost.clear(), /Settings › Launcher can reset it/);
    // Reset by choice: a new, empty one.
    await database.erase();
    assert.equal(await lost.open(), true);
    assert.equal(lost.state().state, 'open');
    assert.equal(lost.count(), 0);
    lost.close();
  });
});

describe('the feature', () => {
  function make(jobs: Job[] = []) {
    const clock = new FakeClock();
    const state = { jobs };
    const scheduler = new Scheduler({
      load: () => state.jobs,
      save: (saved) => {
        state.jobs = saved;
      },
      run: () => {},
      clock,
    });
    const calls: string[] = [];
    const feature = new ClipboardFeature({
      history: {
        open: async () => (calls.push('open'), true),
        close: () => void calls.push('close'),
        sweep: async (days) => (calls.push(`sweep ${days}`), 0),
        exists: async () => true,
        exportTexts: () => [],
        restoreTexts: () => 0,
        state: () => ({ state: 'open' }),
        saved: async () => 0,
        clearSaved: async () => 0,
      },
      watcher: {
        start: () => void calls.push('start'),
        stop: () => void calls.push('stop'),
        pause: () => {},
        resume: () => {},
        isRunning: () => true,
        isPaused: () => false,
      },
      scheduler,
      settings: () => DEFAULT_CLIPBOARD,
      now: clock.now,
    });
    return { feature, state, calls };
  }

  test('keeps one hourly sweep, however often it starts', () => {
    const { feature, state } = make();
    feature.keepSweep();
    feature.keepSweep();
    assert.equal(state.jobs.length, 1);
    assert.equal(state.jobs[0].kind, SWEEP_JOB);
    assert.equal(state.jobs[0].at, t0 + HOUR);
    // Started again with the same jobs kept: still the one.
    const again = make(state.jobs);
    again.feature.keepSweep();
    assert.deepEqual(again.state.jobs, state.jobs);
    // Two left by an older version: one stays.
    const twice = make([...state.jobs, { ...state.jobs[0], id: 'other' }]);
    twice.feature.keepSweep();
    assert.equal(twice.state.jobs.length, 1);
  });

  test('a sweep that came due sweeps, and sets up the next', async () => {
    const { feature, state, calls } = make();
    await feature.sweepDue();
    assert.deepEqual(calls, ['open', 'sweep 30', 'close']);
    assert.equal(state.jobs.length, 1);
  });

  test('on, it opens then watches; off, it stops and closes', async () => {
    const { feature, calls } = make();
    await feature.sync(true);
    assert.deepEqual(calls, ['open', 'start']);
    assert.equal(feature.menuState(), 'on');
    await feature.sync(false);
    assert.deepEqual(calls.slice(2), ['stop', 'close']);
    assert.equal(feature.menuState(), 'off');
  });
});

describe('copies kept in memory only', () => {
  const png = Buffer.from('a picture, as PNG would be');

  /** A history that keeps where `where.persist` says, and its watcher. */
  function make(dir = newDir()) {
    const where: { persist: ClipPersist } = { persist: 'memory' };
    const clock = new FakeClock();
    const database = new LauncherDatabase({ dir, sealer });
    const history = new ClipHistory({
      database,
      persist: () => where.persist,
      now: clock.now,
    });
    const source = new FakeClipboard();
    const watcher = new ClipboardWatcher({
      source,
      history,
      thumbnail: async (image) => ({
        width: 640,
        height: 480,
        thumbnail: image.subarray(0, 4),
      }),
      clock,
    });
    const copy = async (text: string, image: Buffer | null = null) => {
      source.text = text;
      source.image = image;
      await watcher.look();
    };
    const feature = new ClipboardFeature({
      history,
      watcher,
      scheduler: new Scheduler({
        load: () => [],
        save: () => {},
        run: () => {},
        clock,
      }),
      settings: () => ({ ...DEFAULT_CLIPBOARD, enabled: true, ...where }),
      now: clock.now,
    });
    return { dir, where, database, history, source, watcher, copy, feature };
  }

  test('keeps, finds and hands back copies, with nothing written to disk', async () => {
    const { dir, history, watcher, copy } = make();
    assert.equal(await history.open(), true);
    assert.equal(history.state().state, 'open');
    watcher.start();
    await watcher.look();
    await copy('a secret plan');
    await copy('', png);
    assert.equal(history.count(), 2);
    const [picture, text] = history.list({ pinned: false, limit: 10 });
    assert.equal(history.body(text.id)?.toString(), 'a secret plan');
    assert.deepEqual(await history.image(picture.id), png);
    assert.equal(
      history.list({ pinned: false, text: 'secret', limit: 10 }).length,
      1,
    );
    // No database was made, nor a folder for one.
    assert.equal(existsSync(dir), false);
    assert.equal(await history.exists(), true);
    watcher.stop();
    history.close();
    assert.equal(existsSync(dir), false);
  });

  test('closing it forgets every copy', async () => {
    const { history } = make();
    await history.open();
    history.addText(
      'gone soon',
      'text',
      history.mac('text', 'gone soon') ?? '',
    );
    history.setPinned(1, true);
    const hash = history.mac('text', 'gone soon');
    history.close();
    assert.equal(history.state().state, 'closed');
    assert.equal(await history.exists(), false);
    assert.equal(history.count(), 0);
    await history.open();
    assert.equal(history.count(), 0, 'pinned ones too');
    // Not known by the same hash again: its key was made anew.
    assert.notEqual(history.mac('text', 'gone soon'), hash);
    history.close();
  });

  test('keeps fewer than the database does', async () => {
    const { history } = make();
    await history.open();
    for (let n = 0; n < MAX_MEMORY_CLIPS + 5; n += 1) {
      const text = `copy ${n}`;
      history.addText(text, 'text', history.mac('text', text) ?? '');
    }
    await settle();
    assert.equal(history.count(), MAX_MEMORY_CLIPS);
    history.close();
  });

  test('going to memory, copies on disk are counted, and deleted only once that is confirmed', async () => {
    const { dir, where, history, watcher, copy, feature } = make();
    where.persist = 'disk';
    await feature.sync(true);
    await watcher.look();
    await copy('kept on disk');
    await copy('', png);
    assert.equal(history.count(), 2);
    assert.equal(readdirSync(path.join(dir, 'blobs')).length, 1);
    // As Settings changes it: stopped, asked, and nothing gone unconfirmed.
    await feature.sync(false);
    assert.equal(await feature.forgetSaved(false), 2);
    assert.equal(await history.saved(), 2);
    assert.equal(readdirSync(path.join(dir, 'blobs')).length, 1);
    // Confirmed: every row and picture goes.
    assert.equal(await feature.forgetSaved(true), 0);
    assert.equal(await history.saved(), 0);
    assert.deepEqual(readdirSync(path.join(dir, 'blobs')), []);
    assert.equal(onDisk(dir).includes('kept on disk'), false);
    where.persist = 'memory';
    await feature.sync(true);
    await watcher.look();
    await copy('only in memory');
    assert.equal(history.count(), 1);
    assert.equal(await history.saved(), 0, 'no row in the database');
    await feature.sync(false);
  });

  test('with nothing on disk, there is nothing to confirm', async () => {
    const { dir, feature } = make();
    assert.equal(await feature.forgetSaved(false), 0);
    assert.equal(existsSync(dir), false, 'and no database is made to look');
  });

  test('a database that can’t be read refuses the change', async () => {
    const dir = newDir();
    const first = make(dir);
    first.where.persist = 'disk';
    await first.history.open();
    first.history.addText(
      'kept',
      'text',
      first.history.mac('text', 'kept') ?? '',
    );
    first.history.close();
    const lost = new ClipHistory({
      database: new LauncherDatabase({
        dir,
        sealer: {
          ...sealer,
          decrypt: async () => {
            throw new Error('gone');
          },
        },
      }),
    });
    await assert.rejects(lost.saved(), /Settings › Launcher can reset it/);
    await assert.rejects(lost.clearSaved(), /Settings › Launcher can reset it/);
  });

  test('switching back to disk starts empty, and so does memory again', async () => {
    const { dir, where, history, watcher, copy, feature } = make();
    await feature.sync(true);
    await watcher.look();
    await copy('in memory');
    assert.equal(history.count(), 1);
    where.persist = 'disk';
    await feature.sync(true);
    assert.equal(history.count(), 0);
    assert.equal(await history.saved(), 0);
    await copy('now on disk');
    assert.equal(await history.saved(), 1);
    assert.equal(onDisk(dir).includes('in memory'), false);
    // Back again without the copies on disk deleted (Settings deletes them
    // first): memory has none of them.
    where.persist = 'memory';
    await feature.sync(true);
    assert.equal(history.count(), 0);
    await feature.sync(false);
  });

  test('clearing deletes what is in memory, and what was left on disk', async () => {
    const { where, history } = make();
    where.persist = 'disk';
    await history.open();
    history.addText('on disk', 'text', history.mac('text', 'on disk') ?? '');
    where.persist = 'memory';
    await history.open();
    history.addText('a', 'text', history.mac('text', 'a') ?? '');
    history.addText('b', 'text', history.mac('text', 'b') ?? '');
    assert.equal(await history.clear(), 3);
    assert.equal(history.count(), 0);
    assert.equal(await history.saved(), 0);
    assert.deepEqual(history.list({ pinned: false, text: 'a', limit: 5 }), []);
    history.close();
  });

  test('its state has nothing to do with a database that can’t be read', async () => {
    const dir = newDir();
    const database = new LauncherDatabase({
      dir,
      sealer: {
        ...sealer,
        encrypt: async () => {
          throw new Error('no key');
        },
      },
    });
    assert.equal(await database.open('other', { create: true }), null);
    assert.equal(database.state().state, 'failed');
    const history = new ClipHistory({ database, persist: () => 'memory' });
    assert.equal(history.state().state, 'closed');
    assert.equal(await history.open(), true);
    assert.equal(history.state().state, 'open');
    history.close();
  });
});
