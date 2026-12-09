// SPDX-License-Identifier: GPL-3.0-or-later
// Play Key Guard as it runs: what it reads from the native part, the rule it
// gives the one input monitor, and that it leaves nothing behind. The
// native part, the tap, the clock and the timers are fakes: no key is
// watched and nothing is asked of the real Mac.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { RunningApp } from '../../../shared/launcher/appActions';
import type { InputRules } from '../../../shared/input/rules';
import { RESUME_MS } from '../../../shared/tweaks/playKey';
import type { NeedState, TweakNeed } from '../../../shared/tweaks/types';
import { type InputTap, InputMonitor } from '../../../src/input/monitor';
import { type TweakContext, Tweaks } from '../../../src/tweaks';
import {
  PLAY_KEY_OWNER,
  playKeyGuardTweak,
  type PlayKeyNative,
} from '../../../src/tweaks/playKeyGuard';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'play-key-')));
after(() => rmSync(root, { recursive: true, force: true }));
let files = 0;

class FakeTap implements InputTap {
  access = { listen: true, post: true };
  rules: InputRules | null = null;
  inputAccess() {
    return { ...this.access };
  }
  askInputAccess() {
    return true;
  }
  startInputTap(rules: string) {
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  setInputRules(rules: string) {
    if (!this.rules) return false;
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  stopInputTap() {
    this.rules = null;
  }
  /** What the tap keeps from macOS now. */
  swallowed(): unknown[] {
    return this.rules?.swallow ?? [];
  }
}

const app = (bundleId: string, name: string, pid: number): RunningApp => ({
  pid,
  bundleId,
  path: `/Applications/${name}.app`,
  hidden: false,
  front: false,
});
const NOTES = app('com.apple.Notes', 'Notes', 10);
const MUSIC = app('com.apple.Music', 'Music', 11);
const PLAYER = app('org.example.player', 'Tune Box', 12);

const PLAY_RULE = { id: `${PLAY_KEY_OWNER}/play`, media: 'play' };

function setUp(options: { options?: Record<string, string> } = {}) {
  const tap = new FakeTap();
  const input = new InputMonitor({ tap: () => tap, log: () => {} });
  let clock = Date.UTC(2026, 11, 8, 12);
  const timers: { at: number; run: () => void; cancelled: boolean }[] = [];
  const state = {
    players: [] as { pid: number; bundleId: string }[] | null,
    apps: [NOTES] as unknown,
    changed: null as (() => void) | null,
    watches: 0,
    stops: 0,
    watchWorks: true,
  };
  const native: PlayKeyNative = {
    soundPlayers: () => state.players,
    runningApps: () => state.apps as RunningApp[],
    watchPlayback: (changed) => {
      if (changed) {
        state.watches += 1;
        if (!state.watchWorks) return false;
      } else {
        state.stops += 1;
      }
      state.changed = changed;
      return true;
    },
  };
  const guard = playKeyGuardTweak({
    native: () => native,
    now: () => clock,
    later: (run, ms) => {
      const timer = { at: clock + ms, run, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    log: () => {},
  });
  const failures: unknown[] = [];
  const ctx: TweakContext = {
    options: () => options.options ?? { apps: '' },
    failed: (error) => failures.push(error),
    input,
  };
  return {
    tap,
    input,
    native,
    state,
    guard,
    ctx,
    failures,
    /** Moves the clock on, running the timers that come due. */
    pass(ms: number) {
      clock += ms;
      for (const timer of timers) {
        if (!timer.cancelled && timer.at <= clock) {
          timer.cancelled = true;
          timer.run();
        }
      }
    },
    pending: () => timers.filter((timer) => !timer.cancelled).length,
    /** The native part says something changed. */
    change() {
      assert.ok(state.changed, 'not watching');
      state.changed();
    },
  };
}

describe('Play Key Guard', () => {
  test('with nothing playing and no media app, the play key is kept from macOS', () => {
    const t = setUp();
    t.guard.start(t.ctx);
    assert.deepEqual(t.tap.swallowed(), [PLAY_RULE]);
    assert.equal(t.guard.decision()?.why, 'nothing-to-play');
    assert.equal(t.state.watches, 1);
    assert.deepEqual(t.failures, []);
  });

  test('sound playing lets it through at once, and for a while after it stops', () => {
    const t = setUp();
    t.guard.start(t.ctx);
    t.state.players = [{ pid: 40, bundleId: 'org.example.browser.helper' }];
    t.change();
    assert.deepEqual(t.tap.swallowed(), []);
    // Paused: what was playing can still be started again with the key.
    t.state.players = [];
    t.change();
    assert.deepEqual(t.tap.swallowed(), []);
    assert.equal(t.guard.decision()?.why, 'played-lately');
    t.pass(RESUME_MS - 1);
    assert.deepEqual(t.tap.swallowed(), []);
    // Quiet long enough: kept from macOS again, with nothing else changing.
    t.pass(1);
    assert.deepEqual(t.tap.swallowed(), [PLAY_RULE]);
    assert.equal(t.pending(), 0);
  });

  test('a media app running lets it through, and quitting it brings the guard back', () => {
    const t = setUp();
    t.guard.start(t.ctx);
    t.state.apps = [NOTES, MUSIC];
    t.change();
    assert.deepEqual(t.tap.swallowed(), []);
    assert.equal(t.guard.decision()?.why, 'media-app');
    t.state.apps = [NOTES];
    t.change();
    assert.deepEqual(t.tap.swallowed(), [PLAY_RULE]);
  });

  test('an app the person added counts as a media app', () => {
    const t = setUp({ options: { apps: 'Tune Box' } });
    t.state.apps = [NOTES, PLAYER];
    t.guard.start(t.ctx);
    assert.deepEqual(t.tap.swallowed(), []);
    const other = setUp();
    other.state.apps = [NOTES, PLAYER];
    other.guard.start(other.ctx);
    assert.deepEqual(other.tap.swallowed(), [PLAY_RULE]);
  });

  test('where macOS can’t say what plays or what runs, the key goes through', () => {
    const t = setUp();
    t.state.players = null;
    t.guard.start(t.ctx);
    assert.deepEqual(t.tap.swallowed(), []);
    assert.equal(t.guard.decision()?.why, 'unknown');
    t.state.players = [];
    t.state.apps = 'not a list';
    t.change();
    assert.deepEqual(t.tap.swallowed(), []);
    // Malformed apps are left out, not trusted.
    t.state.apps = [{ pid: -1, bundleId: 'com.apple.Music' }, NOTES];
    t.change();
    assert.deepEqual(t.tap.swallowed(), [PLAY_RULE]);
  });

  test('stopping leaves nothing behind: no rule, no watch, no timer', () => {
    const t = setUp();
    t.guard.start(t.ctx);
    t.state.players = [{ pid: 40, bundleId: 'com.example.app' }];
    t.change();
    t.state.players = [];
    t.change();
    assert.equal(t.pending(), 1);
    t.state.players = [];
    t.pass(RESUME_MS);
    assert.deepEqual(t.tap.swallowed(), [PLAY_RULE]);
    t.guard.stop();
    assert.equal(t.tap.rules, null);
    assert.equal(t.input.status().running, false);
    assert.equal(t.state.stops, 1);
    assert.equal(t.state.changed, null);
    assert.equal(t.pending(), 0);
    assert.equal(t.guard.decision(), null);
  });

  test('a timer set before stopping does nothing after', () => {
    const t = setUp();
    t.guard.start(t.ctx);
    const changed = t.state.changed;
    t.state.players = [{ pid: 40, bundleId: 'com.example.app' }];
    t.change();
    t.state.players = [];
    t.change();
    t.guard.stop();
    t.pass(RESUME_MS);
    // A late call from the native part, too.
    changed?.();
    assert.equal(t.tap.rules, null);
    assert.deepEqual(t.failures, []);
  });

  test('started again, it starts afresh', () => {
    const t = setUp();
    t.guard.start(t.ctx);
    t.guard.stop();
    t.guard.start(t.ctx);
    assert.deepEqual(t.tap.swallowed(), [PLAY_RULE]);
    assert.equal(t.state.watches, 2);
  });
});

describe('Play Key Guard refuses', () => {
  test('to start without the input monitor', () => {
    const t = setUp();
    assert.throws(() => t.guard.start({ ...t.ctx, input: null }), {
      message: 'This Mac can’t watch keys.',
    });
    assert.equal(t.state.watches, 0);
  });

  test('to start without a native part that can tell what plays', () => {
    for (const missing of [
      'soundPlayers',
      'runningApps',
      'watchPlayback',
    ] as const) {
      const t = setUp();
      delete t.native[missing];
      assert.throws(() => t.guard.start(t.ctx), /can’t tell what is playing/);
      assert.equal(t.tap.rules, null, missing);
    }
    const none = playKeyGuardTweak({ native: () => null });
    assert.throws(() => none.start(setUp().ctx), /can’t tell what is playing/);
  });

  test('to start where playback can’t be watched, leaving nothing kept', () => {
    const t = setUp();
    t.state.watchWorks = false;
    assert.throws(() => t.guard.start(t.ctx), /can’t tell what is playing/);
    assert.equal(t.tap.rules, null);
    // Stopping after a failed start is harmless.
    t.guard.stop();
    assert.equal(t.state.stops, 0);
  });

  test('to take the play key from another feature, and says it stopped working', () => {
    const t = setUp();
    t.input.set('other', {
      rules: { swallow: [{ id: 'mine', media: 'play' }] },
      match: () => {},
    });
    t.guard.start(t.ctx);
    assert.equal(t.failures.length, 1);
    assert.deepEqual(t.tap.swallowed(), [{ id: 'other/mine', media: 'play' }]);
  });

  test('to carry on when the native part throws: it says it stopped working', () => {
    const t = setUp();
    t.guard.start(t.ctx);
    t.native.soundPlayers = () => {
      throw new Error('Core Audio went away');
    };
    t.change();
    assert.equal(t.failures.length, 1);
  });
});

describe('Play Key Guard among the tweaks', () => {
  function tweaksWith(states: Map<TweakNeed, NeedState>) {
    const t = setUp();
    const tweaks = new Tweaks({
      file: path.join(root, String((files += 1)), 'tweaks.json'),
      need: (need) => states.get(need) ?? 'missing',
      macos: () => '15.0',
      input: t.input,
      log: () => {},
    });
    tweaks.add(t.guard);
    return { ...t, tweaks };
  }

  test('doesn’t start without Input Monitoring or Accessibility, and says what is missing', async () => {
    for (const granted of [
      ['accessibility'],
      ['input-monitoring'],
      [],
    ] as TweakNeed[][]) {
      const states = new Map<TweakNeed, NeedState>(
        granted.map((need) => [need, 'granted']),
      );
      const t = tweaksWith(states);
      await t.tweaks.start();
      const row = await t.tweaks.set({ id: 'play-key-guard', on: true });
      assert.equal(row.on, true);
      assert.equal(row.running, false);
      assert.equal(row.missing.length, 2 - granted.length);
      assert.equal(t.state.watches, 0);
      assert.equal(t.tap.rules, null);
      await t.tweaks.stop();
    }
  });

  test('runs once allowed, and turned off, the key is left as macOS has it', async () => {
    const states = new Map<TweakNeed, NeedState>([
      ['accessibility', 'granted'],
      ['input-monitoring', 'granted'],
    ]);
    const t = tweaksWith(states);
    await t.tweaks.start();
    const row = await t.tweaks.set({
      id: 'play-key-guard',
      on: true,
      options: { apps: 'Tune Box' },
    });
    assert.equal(row.running, true);
    assert.deepEqual(row.values, { apps: 'Tune Box' });
    assert.deepEqual(t.tap.swallowed(), [PLAY_RULE]);
    await t.tweaks.set({ id: 'play-key-guard', on: false });
    assert.equal(t.tap.rules, null);
    assert.equal(t.state.changed, null);
  });

  test('a permission taken away stops it until it is back', async () => {
    const states = new Map<TweakNeed, NeedState>([
      ['accessibility', 'granted'],
      ['input-monitoring', 'granted'],
    ]);
    const t = tweaksWith(states);
    await t.tweaks.start();
    await t.tweaks.set({ id: 'play-key-guard', on: true });
    states.set('accessibility', 'missing');
    await t.tweaks.sync();
    assert.equal(t.tap.rules, null);
    states.set('accessibility', 'granted');
    await t.tweaks.sync();
    assert.deepEqual(t.tap.swallowed(), [PLAY_RULE]);
    await t.tweaks.stop();
    assert.equal(t.tap.rules, null);
  });
});
