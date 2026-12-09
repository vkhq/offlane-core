// SPDX-License-Identifier: GPL-3.0-or-later
// Wipe-Down Lock: the command locks the keys through the one input monitor,
// shows its overlay, and gives the keys back as the time is up, Unlock is
// clicked or the launcher stops. The tap, the screen and the clock are
// fakes: no event tap is made and nothing is asked of the real Mac.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { INPUT_LIMITS, type InputRules } from '../../shared/input/rules';
import {
  LOCK_UNLOCK_ID,
  type OverlayView,
} from '../../shared/launcher/overlay';
import { APP_COMMANDS } from '../../shared/launcher/commands';
import {
  lockEndsIn,
  WIPE_LOCK_COMMAND,
  WIPE_LOCK_MS,
  WIPE_LOCK_OVERLAY_ID,
  wipeLockOverlay,
} from '../../shared/launcher/wipeLock';
import { overlayOf } from '../../shared/launcher/overlay';
import { InputMonitor, type InputTap } from '../../src/input/monitor';
import {
  WIPE_LOCK_OWNER,
  WipeDownLock,
} from '../../src/launcher/features/wipeLock';

class FakeTap implements InputTap {
  access = { listen: true, post: true };
  asked: string[] = [];
  rules: InputRules | null = null;
  refuseStart = false;
  inputAccess() {
    return { ...this.access };
  }
  askInputAccess(what: 'listen' | 'post') {
    this.asked.push(what);
    return this.access[what];
  }
  startInputTap(rules: string) {
    if (this.refuseStart) return false;
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  setInputRules(rules: string) {
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  stopInputTap() {
    this.rules = null;
  }
}

const NOW = 1_700_000_000_000;

function setUp(options: { tap?: FakeTap | null; shows?: boolean } = {}) {
  const tap = options.tap === undefined ? new FakeTap() : options.tap;
  const monitor = new InputMonitor({ tap: () => tap, log: () => {} });
  const shown = new Map<string, OverlayView>();
  let press: ((itemId: string | null) => void) | null = null;
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = [];
  const lock = new WipeDownLock({
    monitor,
    overlay: (view, onPress) => {
      if (options.shows === false) return false;
      shown.set(view.id, view);
      press = onPress;
      return true;
    },
    hideOverlay: (id) => shown.delete(id),
    now: () => NOW,
    later: (run, ms) => {
      const timer = { run, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    log: () => {},
  });
  return {
    tap: tap as FakeTap,
    monitor,
    lock,
    shown,
    timers,
    press: (itemId: string | null) => press?.(itemId),
  };
}

describe('what the lock is', () => {
  test('is listed as a command', () => {
    assert.ok(
      APP_COMMANDS.some((command) => command.id === WIPE_LOCK_COMMAND.id),
    );
  });

  test('lasts the longest the tap allows, which is two minutes', () => {
    assert.equal(WIPE_LOCK_MS, INPUT_LIMITS.lockMs.max);
    assert.equal(WIPE_LOCK_MS, 120_000);
  });

  test('its overlay is one a screen takes, and says when it ends', () => {
    const view = wipeLockOverlay(NOW + WIPE_LOCK_MS, WIPE_LOCK_MS);
    assert.deepEqual(overlayOf(view), view);
    assert.equal(view.content.kind, 'lock');
    assert.match(
      view.content.kind === 'lock' ? (view.content.detail ?? '') : '',
      /in 2 minutes/,
    );
  });

  test('says how long is left in plain words', () => {
    assert.equal(lockEndsIn(120_000), 'in 2 minutes');
    assert.equal(lockEndsIn(60_000), 'in 1 minute');
    assert.equal(lockEndsIn(45_000), 'in 45 seconds');
    assert.equal(lockEndsIn(1), 'in 1 second');
    assert.equal(lockEndsIn(0), 'in 1 second');
  });
});

describe('locking', () => {
  test('locks every key through the tap, with the overlay over the screen', () => {
    const { tap, lock, shown, monitor } = setUp();
    assert.deepEqual(lock.start(), { kind: 'done', hide: true });
    assert.equal(lock.locked(), true);
    assert.deepEqual(tap.rules?.lock, {
      id: `${WIPE_LOCK_OWNER}/1`,
      ms: WIPE_LOCK_MS,
    });
    assert.equal(monitor.status().running, true);
    const view = shown.get(WIPE_LOCK_OVERLAY_ID);
    assert.equal(view?.content.kind, 'lock');
    assert.equal(
      view?.content.kind === 'lock' && view.content.until,
      NOW + WIPE_LOCK_MS,
    );
  });

  test('always ends at the time limit: the keys come back and the overlay goes', () => {
    const { tap, lock, shown, timers } = setUp();
    lock.start();
    assert.equal(timers.length, 1);
    assert.equal(timers[0]?.ms, WIPE_LOCK_MS);
    timers[0]?.run();
    assert.equal(lock.locked(), false);
    assert.equal(tap.rules, null);
    assert.equal(shown.size, 0);
  });

  test('Unlock ends it at once, and its timer with it', () => {
    const { tap, lock, shown, timers, press } = setUp();
    lock.start();
    press(null);
    assert.equal(lock.locked(), true);
    press(LOCK_UNLOCK_ID);
    assert.equal(lock.locked(), false);
    assert.equal(tap.rules, null);
    assert.equal(shown.size, 0);
    assert.equal(timers[0]?.cancelled, true);
  });

  test('run again while locked changes nothing', () => {
    const { tap, lock, timers } = setUp();
    lock.start();
    const rules = tap.rules;
    lock.start();
    assert.deepEqual(tap.rules, rules);
    assert.equal(timers.length, 1);
  });

  test('each lock has a new id, so the tap starts its time afresh', () => {
    const { tap, lock, press } = setUp();
    lock.start();
    press(LOCK_UNLOCK_ID);
    lock.start();
    assert.equal(tap.rules?.lock?.id, `${WIPE_LOCK_OWNER}/2`);
  });

  test('an Unlock from an earlier lock doesn’t end a later one', () => {
    const { lock, timers, press } = setUp();
    lock.start();
    const firstPress = press;
    lock.unlock();
    lock.start();
    timers[0]?.run();
    assert.equal(lock.locked(), true);
    firstPress(LOCK_UNLOCK_ID);
    assert.equal(lock.locked(), false);
  });

  test('the launcher stopping gives the keys back', () => {
    const { tap, lock, shown } = setUp();
    lock.start();
    lock.stop();
    assert.equal(tap.rules, null);
    assert.equal(shown.size, 0);
  });

  test('other features’ rules are left as they were', () => {
    const { tap, lock, monitor, timers } = setUp();
    monitor.set('other', {
      rules: { keys: [{ id: 'tab', key: 48 }] },
      match: () => {},
    });
    lock.start();
    assert.equal(tap.rules?.keys.length, 1);
    timers[0]?.run();
    assert.equal(tap.rules?.keys.length, 1);
    assert.equal(tap.rules?.lock, undefined);
  });
});

describe('refusing to lock', () => {
  test('without a tap, nothing is locked or shown', () => {
    const { lock, shown } = setUp({ tap: null });
    assert.throws(() => lock.start(), /can’t be locked on this Mac/);
    assert.equal(lock.locked(), false);
    assert.equal(shown.size, 0);
  });

  test('without Input Monitoring or Accessibility, macOS is asked and nothing is locked', () => {
    const tap = new FakeTap();
    tap.access = { listen: true, post: false };
    const { lock, shown } = setUp({ tap });
    assert.throws(() => lock.start(), /Input Monitoring and Accessibility/);
    assert.deepEqual(tap.asked, ['post']);
    assert.equal(tap.rules, null);
    assert.equal(shown.size, 0);
  });

  test('where the overlay can’t show, the keys aren’t locked: the mouse couldn’t unlock them', () => {
    const { tap, lock } = setUp({ shows: false });
    assert.throws(() => lock.start(), /lock screen couldn’t be shown/);
    assert.equal(tap.rules, null);
    assert.equal(lock.locked(), false);
  });

  test('a tap that won’t start leaves no overlay and no rule', () => {
    const tap = new FakeTap();
    tap.refuseStart = true;
    const { lock, shown, monitor } = setUp({ tap });
    assert.throws(() => lock.start(), /couldn’t be locked/);
    assert.equal(shown.size, 0);
    assert.equal(lock.locked(), false);
    assert.deepEqual(monitor.status().needs, []);
  });

  test('another feature holding the lock refuses this one whole', () => {
    const { lock, shown, monitor } = setUp();
    monitor.set('other', {
      rules: { lock: { id: 'x', ms: 5000 } },
      match: () => {},
    });
    assert.throws(() => lock.start(), /couldn’t be locked/);
    assert.equal(shown.size, 0);
    assert.equal(lock.locked(), false);
  });
});
