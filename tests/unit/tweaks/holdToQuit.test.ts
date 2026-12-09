// SPDX-License-Identifier: GPL-3.0-or-later
// Hold to Quit: its rules, the hold from press to release, and the tweak as
// it runs with the one input monitor. The tap, the native part, the screen,
// the clock and the timers are fakes: no key is watched, no app is quit and
// nothing is asked of the real Mac.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  checkInputRules,
  emptyInputRules,
  type InputRules,
  INPUT_LIMITS,
} from '../../../shared/input/rules';
import { overlayOf, type OverlayView } from '../../../shared/launcher/overlay';
import { HOLD_TO_QUIT, TWEAK_SPECS } from '../../../shared/tweaks/catalog';
import { optionsOf } from '../../../shared/tweaks/decide';
import {
  againHud,
  HOLD_HUD_ID,
  HOLD_IDLE,
  HOLD_TICK_MS,
  HOLD_TO_QUIT_MS,
  type HoldEvent,
  type HoldState,
  holdingHud,
  holdProgress,
  holdStep,
  isLeftAlone,
  LEFT_ALONE_LIMITS,
  leftAloneIds,
  notQuitHud,
  QUIT_KEY,
  quitRule,
  quittingHud,
  type QuitTarget,
  readLeftAlone,
} from '../../../shared/tweaks/holdToQuit';
import type { NeedState, TweakNeed } from '../../../shared/tweaks/types';
import { type InputTap, InputMonitor } from '../../../src/input/monitor';
import { type TweakContext, Tweaks } from '../../../src/tweaks';
import {
  HOLD_TO_QUIT_OWNER,
  holdToQuitTweak,
  type HoldToQuitNative,
} from '../../../src/tweaks/holdToQuit';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'hold-to-quit-')));
after(() => rmSync(root, { recursive: true, force: true }));
let files = 0;

const NOTES: QuitTarget = {
  pid: 10,
  bundleId: 'com.apple.Notes',
  name: 'Notes',
};
const TERM: QuitTarget = {
  pid: 11,
  bundleId: 'org.example.term',
  name: 'Term Box',
};

describe('the apps ⌘Q goes straight to', () => {
  test('are read from names and bundle ids, without blanks or repeats', () => {
    assert.deepEqual(readLeftAlone(' Term Box, ,org.example.vm, term box '), [
      'Term Box',
      'org.example.vm',
    ]);
    assert.deepEqual(readLeftAlone(42), []);
    assert.deepEqual(readLeftAlone(undefined), []);
    const many = Array.from({ length: 100 }, (_, i) => `App ${i}`).join(',');
    assert.equal(readLeftAlone(many).length, LEFT_ALONE_LIMITS.count);
    assert.deepEqual(readLeftAlone('x'.repeat(256)), []);
  });

  test('match by bundle id or by name, in any case; Finder always', () => {
    assert.equal(isLeftAlone(TERM, ['term box']), true);
    assert.equal(isLeftAlone(TERM, ['ORG.EXAMPLE.TERM']), true);
    assert.equal(isLeftAlone(NOTES, ['Term Box']), false);
    assert.equal(
      isLeftAlone({ bundleId: 'com.apple.finder', name: 'Finder' }, []),
      true,
    );
    // An app with no name or no bundle id matches only by what it has.
    assert.equal(isLeftAlone({ bundleId: '', name: '' }, ['']), false);
  });

  test('become bundle ids for the tap: named ones, and known apps by name', () => {
    const known = [
      { bundleId: TERM.bundleId, name: TERM.name },
      { bundleId: NOTES.bundleId, name: NOTES.name },
    ];
    assert.deepEqual(leftAloneIds(['Term Box', 'org.example.vm'], known), [
      'com.apple.finder',
      'org.example.vm',
      'org.example.term',
    ]);
    // A name of an app not known yet gives nothing; Finder is still there.
    assert.deepEqual(leftAloneIds(['Not Here'], []), ['com.apple.finder']);
    // Never more than the input monitor takes.
    const named = Array.from({ length: 60 }, (_, i) => `org.example.a${i}`);
    const lots = Array.from({ length: 30 }, (_, i) => ({
      bundleId: `org.example.b${i}`,
      name: `B ${i}`,
    }));
    const ids = leftAloneIds([...named, ...lots.map((one) => one.name)], lots);
    assert.equal(ids.length, INPUT_LIMITS.apps);
  });

  test('the rule keeps only ⌘Q, from every app but those, and is one the monitor takes', () => {
    const rule = quitRule(['com.apple.finder', TERM.bundleId]);
    assert.deepEqual(rule, {
      id: 'quit',
      key: QUIT_KEY,
      mods: ['cmd'],
      apps: { except: ['com.apple.finder', TERM.bundleId] },
    });
    const checked = checkInputRules({
      ...emptyInputRules(),
      swallow: [{ ...rule, id: `${HOLD_TO_QUIT_OWNER}/${rule.id}` }],
    });
    assert.ok(checked.ok, checked.ok ? '' : checked.error);
    assert.equal('apps' in quitRule([]), false);
  });
});

describe('the HUD', () => {
  test('every one is an overlay a screen shows, and goes by itself', () => {
    const views: OverlayView[] = [
      holdingHud('Notes', 0),
      holdingHud('Notes', 55),
      quittingHud('Notes'),
      notQuitHud('Notes'),
      againHud('Term Box'),
    ];
    for (const view of views) {
      assert.deepEqual(overlayOf(view), view);
      assert.equal(view.id, HOLD_HUD_ID);
      assert.equal(view.clickThrough, true);
      assert.ok(view.ms !== undefined);
    }
    assert.equal(holdingHud('Notes', 0).content.kind, 'hud');
  });

  test('fills over the hold', () => {
    assert.equal(holdProgress(1000, 1000), 0);
    assert.equal(holdProgress(1000, 900), 0);
    assert.equal(holdProgress(1000, 1000 + HOLD_TO_QUIT_MS / 2), 50);
    assert.equal(holdProgress(1000, 1000 + HOLD_TO_QUIT_MS - 1), 99);
    assert.equal(holdProgress(1000, 1000 + HOLD_TO_QUIT_MS), 100);
    assert.equal(holdProgress(1000, 1000 + 5 * HOLD_TO_QUIT_MS), 100);
    assert.equal(holdProgress(Number.NaN, 1000), 0);
  });

  test('its titles are in Title Case and name the app', () => {
    const title = (view: OverlayView) =>
      view.content.kind === 'hud' ? view.content.title : '';
    assert.equal(title(holdingHud('Notes', 10)), 'Hold ⌘Q to Quit Notes');
    assert.equal(title(quittingHud('Notes')), 'Quitting Notes');
    assert.equal(title(notQuitHud('Notes')), 'Notes Didn’t Quit');
    assert.equal(title(againHud('Notes')), 'Press ⌘Q Again');
  });
});

/** Runs events through the hold from idle, giving each step's actions. */
function run(events: HoldEvent[]): {
  state: HoldState;
  actions: string[][];
} {
  let state: HoldState = HOLD_IDLE;
  const actions: string[][] = [];
  for (const event of events) {
    const step = holdStep(state, event);
    state = step.state;
    actions.push(step.actions.map((one) => one.type));
  }
  return { state, actions };
}

const down = (at: number, front: QuitTarget | null = NOTES): HoldEvent => ({
  type: 'down',
  at,
  front,
  leftAlone: false,
});
const tick = (at: number, front: QuitTarget | null = NOTES): HoldEvent => ({
  type: 'tick',
  at,
  front,
});

describe('the hold', () => {
  test('held long enough, the app it was pressed in quits', () => {
    const { state, actions } = run([
      down(0),
      tick(HOLD_TO_QUIT_MS / 2),
      tick(HOLD_TO_QUIT_MS),
      { type: 'up' },
    ]);
    assert.deepEqual(actions, [
      ['show', 'wait'],
      ['show', 'wait'],
      ['quit'],
      [],
    ]);
    assert.deepEqual(state, HOLD_IDLE);
    const quit = holdStep(
      { phase: 'holding', target: NOTES, since: 0 },
      tick(HOLD_TO_QUIT_MS),
    ).actions[0];
    assert.deepEqual(quit, { type: 'quit', target: NOTES });
  });

  test('let go of early, nothing quits and the HUD goes', () => {
    const { state, actions } = run([
      down(0),
      tick(HOLD_TO_QUIT_MS - 1),
      { type: 'up' },
      // A late look after the release does nothing.
      tick(HOLD_TO_QUIT_MS * 2),
    ]);
    assert.deepEqual(actions, [
      ['show', 'wait'],
      ['show', 'wait'],
      ['hide'],
      [],
    ]);
    assert.deepEqual(state, HOLD_IDLE);
  });

  test('the last wait ends as the hold does, not later', () => {
    const step = holdStep(
      { phase: 'holding', target: NOTES, since: 0 },
      tick(HOLD_TO_QUIT_MS - 10),
    );
    assert.deepEqual(step.actions[1], { type: 'wait', ms: 10 });
    const first = holdStep(HOLD_IDLE, down(0)).actions[1];
    assert.deepEqual(first, { type: 'wait', ms: HOLD_TICK_MS });
  });

  test('another app in front, or none, quits nothing', () => {
    for (const front of [TERM, null]) {
      const { state, actions } = run([down(0), tick(HOLD_TO_QUIT_MS, front)]);
      assert.deepEqual(actions, [['show', 'wait'], ['hide']]);
      assert.deepEqual(state, { phase: 'done' });
    }
  });

  test('with no app in front, the press does nothing', () => {
    const { state, actions } = run([down(0, null), tick(HOLD_TO_QUIT_MS)]);
    assert.deepEqual(actions, [[], []]);
    assert.deepEqual(state, { phase: 'done' });
  });

  test('Secure Input, or stopping, ends a hold with nothing quit', () => {
    const { state, actions } = run([
      down(0),
      { type: 'cancel' },
      tick(HOLD_TO_QUIT_MS),
    ]);
    assert.deepEqual(actions, [['show', 'wait'], ['hide'], []]);
    assert.deepEqual(state, HOLD_IDLE);
  });

  test('a press whose release never came starts again from nothing', () => {
    const { state, actions } = run([
      down(0),
      down(HOLD_TO_QUIT_MS - 10),
      tick(HOLD_TO_QUIT_MS),
    ]);
    assert.deepEqual(actions, [
      ['show', 'wait'],
      ['show', 'wait'],
      ['show', 'wait'],
    ]);
    assert.equal(state.phase, 'holding');
  });

  test('an app left alone that the rule didn’t know is passed to from now on', () => {
    const step = holdStep(HOLD_IDLE, {
      type: 'down',
      at: 0,
      front: TERM,
      leftAlone: true,
    });
    assert.deepEqual(step.actions, [
      { type: 'leave-alone', bundleId: TERM.bundleId },
      { type: 'show', view: againHud(TERM.name) },
    ]);
    assert.deepEqual(step.state, { phase: 'done' });
  });
});

class FakeTap implements InputTap {
  access = { listen: true, post: true };
  rules: InputRules | null = null;
  report: ((report: unknown) => void) | null = null;
  inputAccess() {
    return { ...this.access };
  }
  askInputAccess() {
    return true;
  }
  startInputTap(rules: string, report: (report: unknown) => void) {
    this.rules = JSON.parse(rules) as InputRules;
    this.report = report;
    return true;
  }
  setInputRules(rules: string) {
    if (!this.rules) return false;
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  stopInputTap() {
    this.rules = null;
    this.report = null;
  }
  /** ⌘Q pressed or let go of, as the tap says it. */
  key(kind: 'down' | 'up', app: string) {
    this.report?.({
      kind,
      id: `${HOLD_TO_QUIT_OWNER}/quit`,
      app,
      at: 0,
    });
  }
  secure(on: boolean) {
    this.report?.({ kind: 'secure', on });
  }
}

function setUp(
  options: {
    apps?: string;
    native?: Partial<HoldToQuitNative> | null;
    installed?: { bundleId: string; name: string }[];
  } = {},
) {
  const tap = new FakeTap();
  const input = new InputMonitor({ tap: () => tap, log: () => {} });
  let clock = Date.UTC(2026, 11, 9, 12);
  const timers: { at: number; run: () => void; cancelled: boolean }[] = [];
  const state = {
    front: NOTES as unknown,
    quits: [] as [number, boolean][],
    quitWorks: true,
    shown: [] as OverlayView[],
    hidden: [] as string[],
  };
  const native: HoldToQuitNative = {
    frontmostApp: () => state.front as QuitTarget,
    quitApp: (pid, force) => {
      state.quits.push([pid, force]);
      return state.quitWorks;
    },
  };
  const tweak = holdToQuitTweak({
    native: () =>
      options.native === undefined
        ? native
        : (options.native as HoldToQuitNative | null),
    apps: () => options.installed ?? [],
    overlay: (view) => {
      state.shown.push(view);
      return true;
    },
    hideOverlay: (id) => state.hidden.push(id),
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
    options: () => ({ apps: options.apps ?? '' }),
    failed: (error) => failures.push(error),
    input,
  };
  /** Moves the clock on, running each timer that comes due. */
  const wait = (ms: number) => {
    const until = clock + ms;
    for (;;) {
      const due = timers
        .filter((one) => !one.cancelled && one.at <= until)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.cancelled = true;
      clock = due.at;
      due.run();
    }
    clock = until;
  };
  const pending = () => timers.filter((one) => !one.cancelled).length;
  return { tap, input, state, tweak, ctx, failures, wait, pending };
}

const titles = (views: OverlayView[]) =>
  views.map((view) => (view.content.kind === 'hud' ? view.content.title : ''));

describe('the tweak', () => {
  test('gives the tap its one rule, leaving Finder and the apps named alone', () => {
    const t = setUp({
      apps: 'Term Box, org.example.vm',
      installed: [{ bundleId: TERM.bundleId, name: TERM.name }],
    });
    t.tweak.start(t.ctx);
    assert.deepEqual(t.tap.rules?.swallow, [
      {
        id: `${HOLD_TO_QUIT_OWNER}/quit`,
        key: QUIT_KEY,
        mods: ['cmd'],
        apps: {
          except: ['com.apple.finder', 'org.example.vm', TERM.bundleId],
        },
      },
    ]);
    t.tweak.stop();
  });

  test('held for the moment, the app in front is asked to quit as ⌘Q would', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.key('down', NOTES.bundleId);
    assert.equal(t.tweak.state().phase, 'holding');
    t.wait(HOLD_TO_QUIT_MS - HOLD_TICK_MS);
    assert.deepEqual(t.state.quits, []);
    t.wait(HOLD_TICK_MS);
    // Never forced: the app may ask about what isn't saved.
    assert.deepEqual(t.state.quits, [[NOTES.pid, false]]);
    const shown = titles(t.state.shown);
    assert.equal(shown[0], 'Hold ⌘Q to Quit Notes');
    assert.equal(shown.at(-1), 'Quitting Notes');
    const fills = t.state.shown
      .map((view) => (view.content.kind === 'hud' ? view.content.progress : 0))
      .filter((n) => n !== undefined);
    assert.deepEqual(
      fills,
      [...fills].sort((a, b) => a! - b!),
    );
    t.tap.key('up', NOTES.bundleId);
    assert.deepEqual(t.tweak.state(), HOLD_IDLE);
    assert.equal(t.pending(), 0);
    t.tweak.stop();
  });

  test('let go of early, nothing quits, and the HUD goes', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.key('down', NOTES.bundleId);
    t.wait(HOLD_TO_QUIT_MS / 2);
    t.tap.key('up', NOTES.bundleId);
    t.wait(HOLD_TO_QUIT_MS * 4);
    assert.deepEqual(t.state.quits, []);
    assert.deepEqual(t.state.hidden, [HOLD_HUD_ID]);
    assert.equal(t.pending(), 0);
    t.tweak.stop();
  });

  test('a quick press does nothing at all', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.key('down', NOTES.bundleId);
    t.tap.key('up', NOTES.bundleId);
    t.wait(HOLD_TO_QUIT_MS * 4);
    assert.deepEqual(t.state.quits, []);
    t.tweak.stop();
  });

  test('says so when macOS doesn’t take the request', () => {
    const t = setUp();
    t.state.quitWorks = false;
    t.tweak.start(t.ctx);
    t.tap.key('down', NOTES.bundleId);
    t.wait(HOLD_TO_QUIT_MS);
    assert.equal(titles(t.state.shown).at(-1), 'Notes Didn’t Quit');
    t.tweak.stop();
  });

  test('another app coming to the front quits neither', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.key('down', NOTES.bundleId);
    t.state.front = TERM;
    t.wait(HOLD_TO_QUIT_MS);
    assert.deepEqual(t.state.quits, []);
    t.tweak.stop();
  });

  test('an app in front it can’t read is never quit', () => {
    const t = setUp();
    t.state.front = { pid: -1, bundleId: 'x', name: 'X' };
    t.tweak.start(t.ctx);
    t.tap.key('down', 'x');
    t.wait(HOLD_TO_QUIT_MS * 2);
    assert.deepEqual(t.state.quits, []);
    assert.deepEqual(t.state.shown, []);
    t.tweak.stop();
  });

  test('Secure Input ends a hold, and nothing quits', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.key('down', NOTES.bundleId);
    t.tap.secure(true);
    t.wait(HOLD_TO_QUIT_MS * 2);
    assert.deepEqual(t.state.quits, []);
    assert.deepEqual(t.state.hidden, [HOLD_HUD_ID]);
    t.tweak.stop();
  });

  test('an app named but not known when the rule was given gets ⌘Q from then on', () => {
    const t = setUp({ apps: 'Term Box' });
    t.tweak.start(t.ctx);
    assert.deepEqual(t.tap.rules?.swallow[0], {
      id: `${HOLD_TO_QUIT_OWNER}/quit`,
      key: QUIT_KEY,
      mods: ['cmd'],
      apps: { except: ['com.apple.finder'] },
    });
    t.state.front = TERM;
    t.tap.key('down', TERM.bundleId);
    t.wait(HOLD_TO_QUIT_MS * 2);
    assert.deepEqual(t.state.quits, []);
    assert.deepEqual(titles(t.state.shown), ['Press ⌘Q Again']);
    assert.deepEqual(t.tap.rules?.swallow[0], {
      id: `${HOLD_TO_QUIT_OWNER}/quit`,
      key: QUIT_KEY,
      mods: ['cmd'],
      apps: { except: ['com.apple.finder', TERM.bundleId] },
    });
    assert.deepEqual(t.failures, []);
    t.tweak.stop();
  });

  test('stopped mid-hold, nothing quits, the HUD goes and so does its rule', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.key('down', NOTES.bundleId);
    t.tweak.stop();
    t.wait(HOLD_TO_QUIT_MS * 2);
    assert.deepEqual(t.state.quits, []);
    assert.deepEqual(t.state.hidden, [HOLD_HUD_ID]);
    assert.equal(t.pending(), 0);
    // The only feature watching, so the tap stops: ⌘Q is macOS's again.
    assert.equal(t.tap.rules, null);
    assert.equal(t.input.status().running, false);
    // A report from before it stopped does nothing.
    t.tap.key('down', NOTES.bundleId);
    assert.deepEqual(t.tweak.state(), HOLD_IDLE);
  });

  test('refuses to start without a native part that can quit apps', () => {
    for (const native of [null, { frontmostApp: () => NOTES }]) {
      const t = setUp({ native });
      assert.throws(() => t.tweak.start(t.ctx), /can’t quit apps/);
      assert.equal(t.tap.rules, null);
    }
  });

  test('refuses to start without an input monitor', () => {
    const t = setUp();
    assert.throws(
      () => t.tweak.start({ ...t.ctx, input: null }),
      /can’t watch keys/,
    );
  });

  test('refuses to start when another feature already keeps ⌘Q', () => {
    const t = setUp();
    t.input.set('other', {
      rules: { swallow: [{ id: 'q', key: QUIT_KEY, mods: ['cmd'] }] },
      match: () => {},
    });
    assert.throws(() => t.tweak.start(t.ctx));
    assert.deepEqual(t.tap.rules?.swallow, [
      { id: 'other/q', key: QUIT_KEY, mods: ['cmd'] },
    ]);
  });
});

describe('as a tweak', () => {
  test('is listed with what it needs and its one setting', () => {
    assert.ok(TWEAK_SPECS.includes(HOLD_TO_QUIT));
    assert.equal(HOLD_TO_QUIT.id, 'hold-to-quit');
    assert.deepEqual(HOLD_TO_QUIT.needs, ['input-monitoring', 'accessibility']);
    assert.deepEqual(optionsOf(HOLD_TO_QUIT, undefined), { apps: '' });
  });

  function tweaksWith(needs: Record<string, NeedState>) {
    const t = setUp();
    const tweaks = new Tweaks({
      file: path.join(root, `${(files += 1)}.json`),
      need: (need: TweakNeed) => needs[need] ?? 'granted',
      macos: () => '15.1',
      input: t.input,
      log: () => {},
    });
    tweaks.add(t.tweak);
    return { ...t, tweaks };
  }

  test('without Input Monitoring it doesn’t start, and says what is missing', async () => {
    const t = tweaksWith({ 'input-monitoring': 'missing' });
    await t.tweaks.start();
    const row = await t.tweaks.set({ id: HOLD_TO_QUIT.id, on: true });
    assert.equal(row.on, true);
    assert.equal(row.running, false);
    assert.deepEqual(row.missing, ['input-monitoring']);
    assert.equal(t.tap.rules, null);
    await t.tweaks.stop();
  });

  test('turned on it keeps ⌘Q, and turned off it leaves nothing behind', async () => {
    const t = tweaksWith({});
    await t.tweaks.start();
    const row = await t.tweaks.set({ id: HOLD_TO_QUIT.id, on: true });
    assert.equal(row.running, true);
    assert.equal(t.tap.rules?.swallow.length, 1);
    t.tap.key('down', NOTES.bundleId);
    await t.tweaks.set({ id: HOLD_TO_QUIT.id, on: false });
    t.wait(HOLD_TO_QUIT_MS * 2);
    assert.deepEqual(t.state.quits, []);
    assert.equal(t.tap.rules, null);
    await t.tweaks.stop();
  });

  test('a changed list of apps is given to the tap as it starts again', async () => {
    const t = tweaksWith({});
    await t.tweaks.start();
    await t.tweaks.set({ id: HOLD_TO_QUIT.id, on: true });
    await t.tweaks.set({
      id: HOLD_TO_QUIT.id,
      on: true,
      options: { apps: 'org.example.vm' },
    });
    const rule = t.tap.rules?.swallow[0] as { apps?: unknown };
    assert.deepEqual(rule.apps, {
      except: ['com.apple.finder', 'org.example.vm'],
    });
    await t.tweaks.stop();
  });
});
