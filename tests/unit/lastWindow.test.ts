// SPDX-License-Identifier: GPL-3.0-or-later
// Close Last Window Quits: which apps are watched as they start and end, and
// when one is quit. The native part, Accessibility and the clock are fakes:
// no real app is watched or quit.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  afterWindowChange,
  CANT_WATCH_WINDOWS,
  FINDER_ID,
  LAST_WINDOW_GRACE_MS,
  lastWindowStatus,
  planWatch,
  quitsNow,
  readWindowCount,
  readWindowedApps,
  watchesApp,
  type WindowedApp,
} from '../../shared/launcher/lastWindow';
import { LastWindowQuits } from '../../src/launcher/features/lastWindow';
import type { LauncherNative } from '../../src/native/launcher';

const OWN = 'app.offlane.test';

describe('which apps are watched', () => {
  const notes = { pid: 10, bundleId: 'com.example.notes' };

  test('Finder, Offlane, an app with no bundle id and those chosen are left alone', () => {
    assert.equal(watchesApp(notes, [], OWN), true);
    assert.equal(watchesApp({ pid: 2, bundleId: FINDER_ID }, [], OWN), false);
    assert.equal(watchesApp({ pid: 3, bundleId: OWN }, [], OWN), false);
    assert.equal(watchesApp({ pid: 4, bundleId: '' }, [], OWN), false);
    assert.equal(
      watchesApp(notes, [{ bundleId: 'com.example.notes' }], OWN),
      false,
    );
  });

  test('apps that start are added, and those that end or are left alone dropped', () => {
    const running: WindowedApp[] = [
      notes,
      { pid: 11, bundleId: 'com.example.mail' },
      { pid: 12, bundleId: FINDER_ID },
    ];
    assert.deepEqual(planWatch(new Set(), running, [], OWN), {
      add: [notes, { pid: 11, bundleId: 'com.example.mail' }],
      drop: [],
    });
    assert.deepEqual(
      planWatch(
        new Set([10, 11, 99]),
        running,
        [{ bundleId: 'com.example.mail' }],
        OWN,
      ),
      { add: [], drop: [11, 99] },
    );
  });

  test('what the native part lists is checked', () => {
    assert.deepEqual(
      readWindowedApps([
        notes,
        { pid: -1, bundleId: 'x' },
        { pid: 1.5, bundleId: 'x' },
        { pid: 3 },
        null,
        'app',
      ]),
      [notes],
    );
    assert.deepEqual(readWindowedApps(null), []);
    assert.equal(readWindowCount(2), 2);
    assert.equal(readWindowCount(0), 0);
    for (const bad of [-1, 1.5, null, '2', undefined]) {
      assert.equal(readWindowCount(bad), null, String(bad));
    }
  });
});

describe('when an app is quit', () => {
  test('only once its last window has closed, after it had one', () => {
    assert.equal(afterWindowChange(false, 1), 'had');
    assert.equal(afterWindowChange(true, 2), 'had');
    assert.equal(afterWindowChange(true, 0), 'wait');
    // Never had one since it was watched: it started with none, on purpose.
    assert.equal(afterWindowChange(false, 0), null);
    // Windows that can't be counted are no reason to quit.
    assert.equal(afterWindowChange(true, null), null);
    assert.equal(quitsNow(true, 0), true);
    assert.equal(quitsNow(true, 1), false);
    assert.equal(quitsNow(true, null), false);
    assert.equal(quitsNow(false, 0), false);
  });

  test('how it stands, for Settings', () => {
    assert.deepEqual(lastWindowStatus(false, false, false), { missing: [] });
    assert.deepEqual(lastWindowStatus(true, false, true), {
      missing: ['accessibility'],
    });
    assert.deepEqual(lastWindowStatus(true, true, true), { missing: [] });
    assert.deepEqual(lastWindowStatus(true, true, false), {
      missing: [],
      problem: CANT_WATCH_WINDOWS,
    });
  });
});

/** A Mac of apps with windows, watched as the native part would. */
function fakeMac() {
  const apps = new Map<number, { bundleId: string; windows: number | null }>();
  const observed = new Set<number>();
  const quit: number[] = [];
  let windowsChanged: ((pid: number) => void) | null = null;
  let appsChanged: (() => void) | null = null;
  let observeWorks = true;
  const native: Pick<
    LauncherNative,
    | 'regularApps'
    | 'watchApps'
    | 'watchWindows'
    | 'observeWindows'
    | 'unobserveWindows'
    | 'windowCount'
    | 'quitApp'
  > = {
    regularApps: () =>
      [...apps].map(([pid, { bundleId }]) => ({ pid, bundleId })),
    watchApps: (fn) => {
      appsChanged = fn;
      return fn !== null;
    },
    watchWindows: (fn) => {
      windowsChanged = fn;
      if (!fn) observed.clear();
      return fn !== null;
    },
    observeWindows: (pid) => {
      if (!observeWorks || !windowsChanged) return false;
      observed.add(pid);
      return true;
    },
    unobserveWindows: (pid) => void observed.delete(pid),
    windowCount: (pid) => apps.get(pid)?.windows ?? null,
    quitApp: (pid) => {
      quit.push(pid);
      return true;
    },
  };
  return {
    native,
    observed,
    quit,
    start(pid: number, bundleId: string, windows: number | null = 1) {
      apps.set(pid, { bundleId, windows });
      appsChanged?.();
    },
    end(pid: number) {
      apps.delete(pid);
      appsChanged?.();
    },
    windows(pid: number, windows: number | null) {
      const app = apps.get(pid);
      if (app) app.windows = windows;
      if (observed.has(pid)) windowsChanged?.(pid);
    },
    /** Changes how many windows an app has, with no word of it. */
    quietly(pid: number, windows: number | null) {
      const app = apps.get(pid);
      if (app) app.windows = windows;
    },
    watching: () => windowsChanged !== null && appsChanged !== null,
    breakObserving: () => (observeWorks = false),
  };
}

/** Timers the test runs by hand. */
function fakeWaits() {
  const waiting = new Map<number, { fn: () => void; ms: number }>();
  let next = 1;
  return {
    wait: (fn: () => void, ms: number) => {
      const id = next++;
      waiting.set(id, { fn, ms });
      return () => void waiting.delete(id);
    },
    count: () => waiting.size,
    run() {
      const all = [...waiting.values()];
      waiting.clear();
      for (const { fn, ms } of all) {
        assert.equal(ms, LAST_WINDOW_GRACE_MS);
        fn();
      }
    },
  };
}

function harness(
  options: {
    on?: boolean;
    trusted?: boolean;
    keep?: string[];
    native?: boolean;
    hidden?: boolean;
  } = {},
) {
  const mac = fakeMac();
  const waits = fakeWaits();
  const state = {
    on: options.on ?? true,
    trusted: options.trusted ?? true,
    keep: (options.keep ?? []).map((bundleId) => ({
      bundleId,
      name: bundleId,
    })),
    asked: 0,
  };
  const feature = new LastWindowQuits({
    native: () => (options.native === false ? null : mac.native),
    on: () => state.on,
    keep: () => state.keep,
    ownBundleId: OWN,
    trusted: (ask) => {
      if (ask) state.asked += 1;
      return state.trusted;
    },
    wait: waits.wait,
    hidden: options.hidden ?? false,
  });
  return { mac, waits, state, feature };
}

describe('Close Last Window Quits', () => {
  test('the apps running are watched as it starts, and as they start and end', () => {
    const h = harness();
    h.mac.start(10, 'com.example.notes');
    h.mac.start(11, FINDER_ID);
    h.mac.start(12, OWN);
    h.feature.sync();
    assert.deepEqual([...h.mac.observed], [10]);
    h.mac.start(13, 'com.example.mail');
    assert.deepEqual([...h.mac.observed].sort(), [10, 13]);
    h.mac.end(10);
    assert.deepEqual([...h.mac.observed], [13]);
  });

  test('an app is quit a moment after its last window closes', () => {
    const h = harness();
    h.mac.start(10, 'com.example.notes', 2);
    h.feature.sync();
    h.mac.windows(10, 1);
    assert.equal(h.waits.count(), 0);
    h.mac.windows(10, 0);
    assert.equal(h.waits.count(), 1);
    assert.deepEqual(h.mac.quit, []);
    h.waits.run();
    assert.deepEqual(h.mac.quit, [10]);
  });

  test('not if a window opens meanwhile, as when one replaces another', () => {
    const h = harness();
    h.mac.start(10, 'com.example.notes');
    h.feature.sync();
    h.mac.windows(10, 0);
    h.mac.windows(10, 1);
    assert.equal(h.waits.count(), 0);
    // One that opens with no word of it is found as the wait ends, when
    // the windows are counted again.
    h.mac.windows(10, 0);
    assert.equal(h.waits.count(), 1);
    h.mac.quietly(10, 1);
    h.waits.run();
    assert.deepEqual(h.mac.quit, []);
    // And it is quit when that one closes in turn.
    h.mac.windows(10, 0);
    h.waits.run();
    assert.deepEqual(h.mac.quit, [10]);
  });

  test('never an app that hasn’t had a window, or whose windows can’t be counted', () => {
    const h = harness();
    h.mac.start(10, 'com.example.agent', 0);
    h.mac.start(11, 'com.example.odd', null);
    h.feature.sync();
    h.mac.windows(10, 0);
    h.mac.windows(11, null);
    assert.equal(h.waits.count(), 0);
    h.waits.run();
    assert.deepEqual(h.mac.quit, []);
  });

  test('Finder, Offlane and apps chosen are never quit', () => {
    const h = harness({ keep: ['com.example.notes'] });
    h.mac.start(10, 'com.example.notes');
    h.mac.start(11, FINDER_ID);
    h.mac.start(12, OWN);
    h.feature.sync();
    for (const pid of [10, 11, 12]) h.mac.windows(pid, 0);
    h.waits.run();
    assert.deepEqual(h.mac.quit, []);
    assert.deepEqual([...h.mac.observed], []);
  });

  test('an app chosen while its wait runs is left open', () => {
    const h = harness();
    h.mac.start(10, 'com.example.notes');
    h.feature.sync();
    h.mac.windows(10, 0);
    h.state.keep = [{ bundleId: 'com.example.notes', name: 'Notes' }];
    h.waits.run();
    assert.deepEqual(h.mac.quit, []);
    // And no longer watched, once the apps are looked at again.
    h.feature.sync();
    assert.deepEqual([...h.mac.observed], []);
  });

  test('an app that ended is forgotten, its wait with it', () => {
    const h = harness();
    h.mac.start(10, 'com.example.notes');
    h.feature.sync();
    h.mac.windows(10, 0);
    h.mac.end(10);
    assert.equal(h.waits.count(), 0);
    assert.deepEqual(h.mac.quit, []);
  });

  test('turned off, nothing is left: no observer, no wait, no word', () => {
    const h = harness();
    h.mac.start(10, 'com.example.notes');
    h.feature.sync();
    h.mac.windows(10, 0);
    h.state.on = false;
    h.feature.sync();
    assert.equal(h.waits.count(), 0);
    assert.deepEqual([...h.mac.observed], []);
    assert.equal(h.mac.watching(), false);
    h.mac.start(11, 'com.example.mail');
    assert.deepEqual([...h.mac.observed], []);
    assert.deepEqual(h.mac.quit, []);
  });

  test('a wait that ends after it was turned off quits nothing', () => {
    const h = harness();
    h.mac.start(10, 'com.example.notes');
    h.feature.sync();
    h.mac.windows(10, 0);
    h.state.on = false;
    h.waits.run();
    assert.deepEqual(h.mac.quit, []);
  });

  test('without Accessibility nothing is watched; allowed later, it starts', () => {
    const h = harness({ trusted: false });
    h.mac.start(10, 'com.example.notes');
    h.feature.sync();
    assert.equal(h.mac.watching(), false);
    assert.deepEqual(h.feature.status(), { missing: ['accessibility'] });
    h.state.trusted = true;
    h.feature.sync();
    assert.deepEqual([...h.mac.observed], [10]);
    assert.deepEqual(h.feature.status(), { missing: [] });
    // Taken away again: every observer goes.
    h.state.trusted = false;
    h.feature.sync();
    assert.deepEqual([...h.mac.observed], []);
  });

  test('turning it on asks for Accessibility; it is refused where this Mac can’t watch windows', () => {
    const h = harness({ trusted: false });
    h.feature.turningOn();
    assert.equal(h.state.asked, 1);
    for (const options of [{ native: false }, { hidden: true }]) {
      const none = harness(options);
      assert.throws(() => none.feature.turningOn(), /can’t be watched/);
      assert.equal(none.state.asked, 0);
      assert.deepEqual(none.feature.status(), {
        missing: [],
        problem: CANT_WATCH_WINDOWS,
      });
      none.mac.start(10, 'com.example.notes');
      none.feature.sync();
      assert.equal(none.mac.watching(), false);
    }
  });

  test('a native part from before these calls watches nothing', () => {
    const h = harness();
    const { quitApp, windowCount } = h.mac.native;
    const old = new LastWindowQuits({
      native: () => ({ quitApp, windowCount }),
      on: () => true,
      keep: () => [],
      ownBundleId: OWN,
      trusted: () => true,
      wait: h.waits.wait,
      hidden: false,
    });
    h.mac.start(10, 'com.example.notes');
    old.sync();
    assert.equal(h.mac.watching(), false);
    assert.equal(old.status().problem, CANT_WATCH_WINDOWS);
  });

  test('an app that can’t be observed isn’t counted as watched, and is tried again', () => {
    const h = harness();
    h.mac.breakObserving();
    h.mac.start(10, 'com.example.notes');
    h.feature.sync();
    assert.deepEqual([...h.mac.observed], []);
    h.mac.windows(10, 0);
    h.waits.run();
    assert.deepEqual(h.mac.quit, []);
  });

  test('stopping lets go of everything', () => {
    const h = harness();
    h.mac.start(10, 'com.example.notes');
    h.feature.sync();
    h.mac.windows(10, 0);
    h.feature.stop();
    assert.equal(h.waits.count(), 0);
    assert.deepEqual([...h.mac.observed], []);
    assert.equal(h.mac.watching(), false);
  });
});
