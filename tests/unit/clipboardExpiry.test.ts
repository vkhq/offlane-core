// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { ClipboardExpiry } from '../../src/launcher/features/clipboard/expiry';
import {
  type ClipboardSource,
  ClipboardWatcher,
} from '../../src/launcher/features/clipboard/watcher';
import type { Clock } from '../../src/launcher/scheduler';
import {
  DEFAULT_CLIPBOARD,
  PAUSE_MS,
  SECRET_MARKERS,
} from '../../shared/launcher/clipboard';
import {
  EXPIRY_MINUTES,
  EXPIRY_RETRY_MS,
  type ExpiryMinutes,
  expiryWait,
  isExpiryMinutes,
} from '../../shared/launcher/clipboard/expiry';

const MINUTE = 60_000;
/** Longer than the longest setting, twice over: each 250 ms poll in it is
 *  stepped through, so it is kept no longer than it needs to be. */
const LONG = 2 * 60 * MINUTE;
const t0 = Date.UTC(2026, 11, 7, 12);

describe('when the clipboard is emptied', () => {
  test('the times offered, and nothing else', () => {
    assert.deepEqual([...EXPIRY_MINUTES], [0, 1, 5, 15, 60]);
    for (const minutes of EXPIRY_MINUTES) {
      assert.equal(isExpiryMinutes(minutes), true);
    }
    for (const not of [2, -1, 0.5, 61, '5', null, undefined, Number.NaN, {}]) {
      assert.equal(isExpiryMinutes(not), false);
    }
    assert.equal(DEFAULT_CLIPBOARD.clearAfterMinutes, 0);
    assert.equal(DEFAULT_CLIPBOARD.clearOnLock, false);
  });

  test('the wait is what is left of the setting since the last copy', () => {
    const state = { minutes: 5 as ExpiryMinutes, seenAt: t0, late: false };
    assert.equal(expiryWait(state, t0), 5 * MINUTE);
    assert.equal(expiryWait(state, t0 + 2 * MINUTE), 3 * MINUTE);
    assert.equal(expiryWait(state, t0 + 5 * MINUTE), 0);
    // Past due, as after the Mac slept through it.
    assert.equal(expiryWait(state, t0 + 60 * MINUTE), 0);
    // A clock moved back never makes it longer than the setting.
    assert.equal(expiryWait(state, t0 - 60 * MINUTE), 5 * MINUTE);
  });

  test('nothing is waited for when it is off, or nothing was copied', () => {
    assert.equal(expiryWait({ minutes: 0, seenAt: t0, late: false }, t0), null);
    assert.equal(
      expiryWait({ minutes: 5, seenAt: null, late: false }, t0),
      null,
    );
    assert.equal(
      expiryWait({ minutes: 5, seenAt: null, late: true }, t0),
      null,
    );
  });

  test('one that is late is tried again in a minute, whatever the setting', () => {
    for (const minutes of EXPIRY_MINUTES) {
      assert.equal(
        expiryWait({ minutes, seenAt: t0, late: true }, t0 + 90 * MINUTE),
        EXPIRY_RETRY_MS,
      );
    }
  });
});

/** Lets promises under way finish. */
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise(setImmediate);
};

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
  /** Moves on, calling each wait that ends, and lets what they began run. */
  async pass(ms: number) {
    const end = this.time + ms;
    for (;;) {
      const next = [...this.waits].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > end) break;
      this.time = next.at;
      this.waits = this.waits.filter((one) => one !== next);
      next.done();
      await settle();
    }
    this.time = end;
  }
  /** The Mac slept: the time moved on, and no wait ended. */
  sleep(ms: number) {
    this.time += ms;
  }
}

/** A clipboard that counts its changes, as macOS does, or doesn't. */
class FakeClipboard implements ClipboardSource {
  private held = '';
  count = 0;
  counted = true;
  reads = 0;
  markers = new Set<string>();
  get text() {
    return this.held;
  }
  set text(text: string) {
    this.held = text;
    this.count += 1;
  }
  has = async (format: string) => this.markers.has(format);
  readText = async () => {
    this.reads += 1;
    return this.held;
  };
  readImage = async () => null;
  changeCount = () => (this.counted ? this.count : null);
}

function setUp({
  minutes = 5 as ExpiryMinutes,
  onLock = false,
  counted = true,
} = {}) {
  const clock = new FakeClock();
  const source = new FakeClipboard();
  source.counted = counted;
  const settings = { clearAfterMinutes: minutes, clearOnLock: onLock };
  const kept: string[] = [];
  /** How emptying goes: a screen does it, there is none, or it fails. */
  const screen = { there: true, broken: false, emptied: 0, asked: 0 };
  const front = { bundleId: 'com.example.notes', name: 'Notes' };
  const watcher: ClipboardWatcher = new ClipboardWatcher({
    source,
    history: {
      mac: (kind, content) => `${kind}:${content.toString()}`,
      addText: (text) => kept.push(text),
      addImage: async () => 0,
    },
    thumbnail: async () => {
      throw new Error('not a picture');
    },
    frontApp: () => front,
    excluded: (bundleId) => bundleId === 'com.example.vault',
    expiry: {
      copied: () => expiry.copied(),
      stopped: () => expiry.stopped(),
    },
    clock,
  });
  const expiry: ClipboardExpiry = new ClipboardExpiry({
    settings: () => settings,
    unchanged: () => watcher.holdsLastSeen(),
    empty: async () => {
      screen.asked += 1;
      if (screen.broken) throw new Error('no clipboard, with /a/path');
      if (!screen.there) return false;
      source.text = '';
      screen.emptied += 1;
      return true;
    },
    emptied: () => watcher.emptied(),
    clock,
  });
  /** Starts watching, and lets the first look be done. */
  const begin = async () => {
    watcher.start();
    await clock.pass(0);
  };
  /** Something is copied, and the watcher sees it. */
  const copy = async (text: string) => {
    source.text = text;
    await clock.pass(250);
  };
  return {
    clock,
    source,
    settings,
    kept,
    screen,
    front,
    watcher,
    expiry,
    begin,
    copy,
  };
}

describe('clipboard expiry', () => {
  for (const minutes of [1, 5, 15, 60] as const) {
    test(`empties the clipboard ${minutes} min after the last copy`, async () => {
      const { clock, source, screen, kept, begin, copy } = setUp({ minutes });
      await begin();
      await copy('a note');
      await clock.pass(minutes * MINUTE - 1000);
      assert.equal(source.text, 'a note');
      await clock.pass(1000);
      assert.equal(source.text, '');
      assert.equal(screen.emptied, 1);
      // What history kept stays.
      assert.deepEqual(kept, ['a note']);
    });
  }

  test('emptying isn’t taken for a copy: it is done once', async () => {
    const { clock, source, screen, kept, begin, copy } = setUp({ minutes: 1 });
    await begin();
    await copy('a note');
    await clock.pass(MINUTE);
    assert.equal(screen.emptied, 1);
    const count = source.count;
    await clock.pass(180 * MINUTE);
    assert.equal(screen.asked, 1);
    assert.equal(source.count, count);
    assert.deepEqual(kept, ['a note']);
    // The same text copied again is new, and is emptied in its turn.
    await copy('a note');
    assert.deepEqual(kept, ['a note', 'a note']);
    await clock.pass(MINUTE);
    assert.equal(source.text, '');
    assert.equal(screen.emptied, 2);
  });

  test('a newer copy starts the wait again', async () => {
    const { clock, source, screen, begin, copy } = setUp({ minutes: 5 });
    await begin();
    await copy('first');
    await clock.pass(4 * MINUTE);
    await copy('second');
    // The first copy's time comes and goes.
    await clock.pass(4 * MINUTE);
    assert.equal(source.text, 'second');
    assert.equal(screen.asked, 0);
    await clock.pass(MINUTE);
    assert.equal(source.text, '');
    assert.equal(screen.emptied, 1);
  });

  test('another app’s change just before it is due isn’t emptied then', async () => {
    const { clock, source, screen, begin, copy } = setUp({ minutes: 1 });
    await begin();
    await copy('seen');
    await clock.pass(MINUTE - 250);
    source.text = 'from another app';
    await clock.pass(250);
    assert.equal(source.text, 'from another app');
    assert.equal(screen.asked, 0);
    // It has its own full wait.
    await clock.pass(MINUTE - 1000);
    assert.equal(source.text, 'from another app');
    await clock.pass(1000);
    assert.equal(source.text, '');
  });

  test('due before the watcher has looked at a change, it is left alone', async () => {
    const { clock, source, screen, watcher, expiry, begin, copy } = setUp({
      minutes: 1,
    });
    await begin();
    await copy('seen');
    watcher.hold(true);
    await clock.pass(MINUTE);
    watcher.hold(false);
    // Changed, and due again before the next look.
    source.text = 'not seen yet';
    assert.equal(watcher.holdsLastSeen(), false);
    expiry.woke();
    await expiry.idle();
    assert.equal(source.text, 'not seen yet');
    assert.equal(screen.asked, 0);
  });

  test('what was there as it started is emptied too, from then', async () => {
    const { clock, source, kept, begin } = setUp({ minutes: 1 });
    source.text = 'copied before';
    await begin();
    await clock.pass(MINUTE);
    assert.equal(source.text, '');
    // It was never kept: copied while history wasn’t looking.
    assert.deepEqual(kept, []);
  });

  test('a password is emptied without ever being read or kept', async () => {
    const { clock, source, kept, begin, copy } = setUp({ minutes: 1 });
    await begin();
    source.reads = 0;
    source.markers.add(SECRET_MARKERS[0]);
    await copy('hunter2');
    await clock.pass(MINUTE);
    assert.equal(source.text, '');
    assert.equal(source.reads, 0);
    assert.deepEqual(kept, []);
  });

  test('a copy from an ignored app is emptied and never kept; history keeps the rest', async () => {
    const { clock, source, kept, front, begin, copy } = setUp({ minutes: 1 });
    await begin();
    await copy('kept by history');
    front.bundleId = 'com.example.vault';
    source.reads = 0;
    await copy('from the vault');
    assert.equal(source.reads, 0);
    await clock.pass(MINUTE);
    assert.equal(source.text, '');
    assert.deepEqual(kept, ['kept by history']);
  });

  test('off, nothing is ever emptied', async () => {
    const { clock, source, screen, expiry, begin, copy } = setUp({
      minutes: 0,
    });
    await begin();
    await copy('stays');
    await clock.pass(LONG);
    expiry.away();
    expiry.woke();
    await clock.pass(LONG);
    assert.equal(source.text, 'stays');
    assert.equal(screen.asked, 0);
  });

  test('a changed setting counts from the last copy; turned off, nothing waits', async () => {
    const { clock, source, settings, screen, expiry, begin, copy } = setUp({
      minutes: 0,
    });
    await begin();
    await copy('a note');
    await clock.pass(3 * MINUTE);
    // Turned on: two of its five minutes are left.
    settings.clearAfterMinutes = 5;
    expiry.sync();
    await clock.pass(MINUTE);
    assert.equal(source.text, 'a note');
    // Turned off again before it is due.
    settings.clearAfterMinutes = 0;
    expiry.sync();
    await clock.pass(LONG);
    assert.equal(source.text, 'a note');
    // Shorter than the time since the copy: at once.
    settings.clearAfterMinutes = 1;
    expiry.sync();
    await clock.pass(0);
    assert.equal(source.text, '');
    assert.equal(screen.emptied, 1);
  });

  test('sleep and screen lock empty it, when that is on', async () => {
    const { clock, source, screen, expiry, kept, begin, copy } = setUp({
      minutes: 0,
      onLock: true,
    });
    await begin();
    await copy('before the lock');
    expiry.away();
    await expiry.idle();
    assert.equal(source.text, '');
    assert.deepEqual(kept, ['before the lock']);
    // Locked, then asleep: there is nothing more to empty.
    expiry.away();
    await expiry.idle();
    assert.equal(screen.asked, 1);
    await copy('after waking');
    expiry.away();
    await expiry.idle();
    assert.equal(source.text, '');
    assert.equal(screen.emptied, 2);
    await clock.pass(LONG);
    assert.equal(screen.asked, 2);
  });

  test('sleep and screen lock leave it alone, when that is off', async () => {
    const { source, screen, expiry, begin, copy } = setUp({ minutes: 5 });
    await begin();
    await copy('stays for now');
    expiry.away();
    await expiry.idle();
    assert.equal(source.text, 'stays for now');
    assert.equal(screen.asked, 0);
  });

  test('a lock doesn’t empty what another app changed since the last look', async () => {
    const { clock, source, screen, expiry, begin, copy } = setUp({
      minutes: 0,
      onLock: true,
    });
    await begin();
    await copy('seen');
    source.text = 'not seen yet';
    expiry.away();
    await expiry.idle();
    assert.equal(source.text, 'not seen yet');
    assert.equal(screen.asked, 0);
    // Seen since, the next lock empties it.
    await clock.pass(250);
    expiry.away();
    await expiry.idle();
    assert.equal(source.text, '');
  });

  test('a wait the Mac slept through is done as it wakes', async () => {
    const { clock, source, expiry, begin, copy } = setUp({ minutes: 15 });
    await begin();
    await copy('before sleep');
    clock.sleep(8 * 60 * MINUTE);
    assert.equal(source.text, 'before sleep');
    expiry.woke();
    await clock.pass(0);
    assert.equal(source.text, '');
  });

  test('woken before it is due, the rest is waited', async () => {
    const { clock, source, expiry, begin, copy } = setUp({ minutes: 15 });
    await begin();
    await copy('before sleep');
    clock.sleep(10 * MINUTE);
    expiry.woke();
    await clock.pass(5 * MINUTE - 1000);
    assert.equal(source.text, 'before sleep');
    await clock.pass(1000);
    assert.equal(source.text, '');
  });

  test('with no screen to empty it, it is tried again each minute', async () => {
    const { clock, source, screen, begin, copy } = setUp({ minutes: 1 });
    screen.there = false;
    await begin();
    await copy('a note');
    await clock.pass(MINUTE);
    assert.equal(screen.asked, 1);
    await clock.pass(2 * MINUTE);
    assert.equal(screen.asked, 3);
    assert.equal(source.text, 'a note');
    screen.there = true;
    await clock.pass(MINUTE);
    assert.equal(source.text, '');
    await clock.pass(10 * MINUTE);
    assert.equal(screen.asked, 4);
  });

  test('a lock that couldn’t empty it is made up for on waking', async () => {
    const { clock, source, screen, expiry, begin, copy } = setUp({
      minutes: 0,
      onLock: true,
    });
    screen.there = false;
    await begin();
    await copy('a note');
    expiry.away();
    await expiry.idle();
    assert.equal(source.text, 'a note');
    clock.sleep(60 * MINUTE);
    screen.there = true;
    expiry.woke();
    await expiry.idle();
    assert.equal(source.text, '');
  });

  test('a failure is logged by its kind only, and tried again', async (t) => {
    const logged = t.mock.method(console, 'error', () => {});
    const { clock, source, screen, begin, copy } = setUp({ minutes: 1 });
    screen.broken = true;
    await begin();
    await copy('a secret note');
    await clock.pass(MINUTE);
    assert.equal(logged.mock.callCount(), 1);
    const said = logged.mock.calls[0].arguments.join(' ');
    assert.ok(!said.includes('a secret note'));
    screen.broken = false;
    await clock.pass(MINUTE);
    assert.equal(source.text, '');
  });

  test('while history is paused nothing is emptied; what is there after is', async () => {
    const { clock, source, screen, watcher, begin, copy } = setUp({
      minutes: 1,
    });
    await begin();
    await copy('before the pause');
    watcher.pause();
    await clock.pass(PAUSE_MS - 1000);
    assert.equal(source.text, 'before the pause');
    assert.equal(screen.asked, 0);
    // The pause over, it is seen again, and has its wait from then.
    await clock.pass(1000 + 250);
    await clock.pass(MINUTE);
    assert.equal(source.text, '');
  });

  test('while Offlane uses the clipboard itself nothing is emptied; put back, it still is', async () => {
    const { clock, source, screen, watcher, begin, copy } = setUp({
      minutes: 1,
    });
    await begin();
    await copy('the person’s copy');
    await clock.pass(MINUTE - 1000);
    watcher.hold(true);
    source.text = 'what is selected';
    await clock.pass(1000);
    assert.equal(source.text, 'what is selected');
    assert.equal(screen.asked, 0);
    source.text = 'the person’s copy';
    watcher.hold(false);
    await clock.pass(MINUTE);
    assert.equal(source.text, '');
  });

  test('stopped, nothing is left waiting and nothing is emptied', async () => {
    const { clock, source, screen, watcher, expiry, begin, copy } = setUp({
      minutes: 1,
      onLock: true,
    });
    await begin();
    await copy('a note');
    watcher.stop();
    assert.equal(clock.pending(), 0);
    expiry.away();
    expiry.woke();
    await clock.pass(LONG);
    assert.equal(source.text, 'a note');
    assert.equal(screen.asked, 0);
  });

  test('stopped while it is being emptied, nothing waits after', async () => {
    const { clock, screen, watcher, expiry, begin, copy } = setUp({
      minutes: 1,
    });
    screen.there = false;
    await begin();
    await copy('a note');
    // Its time comes, and history is turned off before the answer.
    clock.sleep(MINUTE);
    expiry.woke();
    watcher.stop();
    await clock.pass(0);
    await expiry.idle();
    assert.equal(clock.pending(), 0);
  });

  test('where the clipboard’s changes can’t be counted, nothing is emptied', async () => {
    const { clock, source, screen, kept, expiry, begin, copy } = setUp({
      minutes: 1,
      onLock: true,
      counted: false,
    });
    await begin();
    await copy('a note');
    await clock.pass(1000);
    assert.deepEqual(kept, ['a note']);
    expiry.away();
    await clock.pass(10 * MINUTE);
    assert.equal(source.text, 'a note');
    assert.equal(screen.asked, 0);
  });
});
