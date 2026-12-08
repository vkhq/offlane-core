// SPDX-License-Identifier: GPL-3.0-or-later
// The input monitor in JavaScript: rules go down, matches come up. The tap
// is a fake: no event tap is made, and Input Monitoring and Accessibility
// are never asked for.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { InputMatch, InputRules } from '../../shared/input/rules';
import {
  type InputFeature,
  InputMonitor,
  type InputTap,
  inputTapOf,
} from '../../src/input/monitor';

class FakeTap implements InputTap {
  access = { listen: true, post: true };
  /** What asking gives; asking is recorded. */
  grants = true;
  asked: string[] = [];
  starts = 0;
  stops = 0;
  rules: InputRules | null = null;
  report: ((report: unknown) => void) | null = null;
  /** Whether setInputRules takes new rules without a new start. */
  swaps = true;
  refuseStart = false;

  inputAccess() {
    return { ...this.access };
  }
  askInputAccess(what: 'listen' | 'post') {
    this.asked.push(what);
    if (this.grants) this.access[what] = true;
    return this.access[what];
  }
  startInputTap(rules: string, report: (report: unknown) => void) {
    if (this.refuseStart) return false;
    this.starts++;
    this.rules = JSON.parse(rules) as InputRules;
    this.report = report;
    return true;
  }
  setInputRules(rules: string) {
    if (!this.report || !this.swaps) return false;
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  stopInputTap() {
    this.stops++;
    this.rules = null;
    this.report = null;
  }
}

function setUp(tap: InputTap | null = new FakeTap()) {
  const logs: string[] = [];
  const monitor = new InputMonitor({
    tap: () => tap,
    log: (m) => logs.push(m),
  });
  return { monitor, logs, tap: tap as FakeTap };
}

function feature(rules: InputFeature['rules']) {
  const matches: InputMatch[] = [];
  const secure: boolean[] = [];
  const value: InputFeature = {
    rules,
    match: (m) => matches.push(m),
    secureInput: (on) => secure.push(on),
  };
  return { value, matches, secure };
}

const watchTab = { keys: [{ id: 'tab', key: 48, mods: ['opt' as const] }] };
const holdQuit = { swallow: [{ id: 'q', key: 12, mods: ['cmd' as const] }] };

describe('starting and stopping', () => {
  test('nothing starts, and nothing is asked, with no rules', () => {
    const { monitor, tap } = setUp();
    monitor.sync();
    assert.equal(tap.starts, 0);
    assert.deepEqual(tap.asked, []);
    assert.equal(monitor.status().running, false);
  });

  test('a feature’s rules start the tap, with its ids prefixed', () => {
    const { monitor, tap } = setUp();
    assert.deepEqual(monitor.set('cycler', feature(watchTab).value), {
      ok: true,
      value: undefined,
    });
    assert.equal(tap.starts, 1);
    assert.deepEqual(tap.rules?.keys, [
      { id: 'cycler/tab', key: 48, mods: ['opt'] },
    ]);
    assert.deepEqual(tap.asked, []);
  });

  test('without Input Monitoring it doesn’t start, and doesn’t ask', () => {
    const { monitor, tap } = setUp();
    tap.access = { listen: false, post: true };
    monitor.set('cycler', feature(watchTab).value);
    assert.equal(tap.starts, 0);
    assert.deepEqual(tap.asked, []);
    assert.deepEqual(monitor.status().missing, ['listen']);
  });

  test('dropping keys without Accessibility doesn’t start either', () => {
    const { monitor, tap } = setUp();
    tap.access = { listen: true, post: false };
    monitor.set('quit', feature(holdQuit).value);
    assert.equal(tap.starts, 0);
    const status = monitor.status();
    assert.deepEqual(status.needs, ['listen', 'post']);
    assert.deepEqual(status.missing, ['post']);
  });

  test('asking, when a feature is turned on, starts it once allowed', () => {
    const { monitor, tap } = setUp();
    tap.access = { listen: false, post: false };
    monitor.set('cycler', feature(watchTab).value);
    assert.equal(monitor.ask('listen'), true);
    assert.deepEqual(tap.asked, ['listen']);
    assert.equal(tap.starts, 1);
  });

  test('a refusal to ask leaves it stopped', () => {
    const { monitor, tap } = setUp();
    tap.access = { listen: false, post: false };
    tap.grants = false;
    monitor.set('cycler', feature(watchTab).value);
    assert.equal(monitor.ask('listen'), false);
    assert.equal(tap.starts, 0);
  });

  test('a permission taken away stops it at the next look', () => {
    const { monitor, tap } = setUp();
    monitor.set('cycler', feature(watchTab).value);
    tap.access.listen = false;
    monitor.sync();
    assert.equal(tap.stops, 1);
    assert.equal(monitor.status().running, false);
  });

  test('the last feature removed stops the tap', () => {
    const { monitor, tap } = setUp();
    monitor.set('cycler', feature(watchTab).value);
    monitor.set('quit', feature(holdQuit).value);
    monitor.remove('cycler');
    assert.equal(
      tap.stops,
      1,
      'started again to drop keys, not yet stopped for good',
    );
    monitor.remove('quit');
    assert.equal(tap.stops, 2);
    assert.equal(tap.rules, null);
    assert.equal(monitor.status().running, false);
  });

  test('stopping the core leaves nothing running', () => {
    const { monitor, tap } = setUp();
    monitor.set('cycler', feature(watchTab).value);
    monitor.stop();
    assert.equal(tap.report, null);
    monitor.sync();
    assert.equal(tap.starts, 1);
  });

  test('a Mac without a tap: nothing runs, and asking gives false', () => {
    const { monitor } = setUp(null);
    monitor.set('cycler', feature(watchTab).value);
    assert.equal(monitor.status().available, false);
    assert.equal(monitor.ask('listen'), false);
  });

  test('a native part missing a call is no tap', () => {
    const { stopInputTap: _, ...partial } = new FakeTap();
    assert.equal(inputTapOf(partial as Partial<InputTap>), null);
    assert.equal(inputTapOf(null), null);
    const whole = new FakeTap();
    assert.equal(inputTapOf(whole), whole);
  });

  test('a tap that won’t start is logged, and tried again later', () => {
    const { monitor, tap, logs } = setUp();
    tap.refuseStart = true;
    monitor.set('cycler', feature(watchTab).value);
    assert.equal(monitor.status().running, false);
    assert.equal(logs.length, 1);
    tap.refuseStart = false;
    monitor.sync();
    assert.equal(monitor.status().running, true);
  });

  test('a tap that throws is stopped and logged, and the core goes on', () => {
    const { monitor, tap, logs } = setUp();
    tap.startInputTap = () => {
      throw new Error('boom');
    };
    monitor.set('cycler', feature(watchTab).value);
    assert.equal(monitor.status().running, false);
    assert.match(logs[0], /failed: boom/);
  });
});

describe('changing the rules', () => {
  test('new rules are swapped in whole, without a new start', () => {
    const { monitor, tap } = setUp();
    monitor.set('cycler', feature(watchTab).value);
    monitor.set(
      'double',
      feature({ keys: [{ id: 'd', double: 'opt', ms: 300 }] }).value,
    );
    assert.equal(tap.starts, 1);
    assert.deepEqual(
      tap.rules?.keys.map((k) => k.id),
      ['cycler/tab', 'double/d'],
    );
  });

  test('the same rules again aren’t pushed', () => {
    const { monitor, tap } = setUp();
    let swaps = 0;
    const set = tap.setInputRules.bind(tap);
    tap.setInputRules = (rules) => {
      swaps++;
      return set(rules);
    };
    const cycler = feature(watchTab).value;
    monitor.set('cycler', cycler);
    monitor.set('cycler', cycler);
    monitor.sync();
    assert.equal(swaps, 0);
  });

  test('going from watching to dropping keys starts the tap again', () => {
    const { monitor, tap } = setUp();
    monitor.set('cycler', feature(watchTab).value);
    monitor.set('quit', feature(holdQuit).value);
    assert.equal(tap.starts, 2);
    assert.equal(tap.stops, 1);
    assert.equal(tap.rules?.swallow[0].id, 'quit/q');
  });

  test('watching the mouse needs Input Monitoring; dropping a button or turning scrolling round needs Accessibility too', () => {
    const { monitor, tap } = setUp();
    tap.access = { listen: true, post: false };
    monitor.set(
      'watch',
      feature({
        buttons: [{ id: 'b', button: 3 }],
        drags: [{ id: 'd', button: 0 }],
        scroll: [{ id: 's' }],
      }).value,
    );
    assert.equal(tap.starts, 1);
    assert.deepEqual(tap.rules?.mouse, {
      buttons: [{ id: 'watch/b', button: 3 }],
      drags: [{ id: 'watch/d', button: 0 }],
    });
    for (const part of [
      { buttons: [{ id: 'b', button: 4, drop: true }] },
      { scroll: [{ id: 's', continuous: false, change: 'invert' as const }] },
    ]) {
      monitor.set('change', feature(part).value);
      assert.deepEqual(monitor.status().missing, ['post']);
      assert.equal(monitor.status().running, false);
      monitor.remove('change');
    }
    // Watching alone starts again once the change is gone.
    assert.equal(monitor.status().running, true);
    assert.deepEqual(tap.asked, []);
  });

  test('a feature dropping a button another drops is refused', () => {
    const { monitor } = setUp();
    const back = { buttons: [{ id: 'back', button: 3, drop: true }] };
    assert.ok(monitor.set('one', feature(back).value).ok);
    assert.deepEqual(monitor.set('two', feature(back).value), {
      ok: false,
      error: 'two: button already used by one',
    });
  });

  test('a tap that won’t swap is started again with the rules', () => {
    const { monitor, tap } = setUp();
    tap.swaps = false;
    monitor.set('cycler', feature(watchTab).value);
    monitor.set('more', feature({ keys: [{ id: 'k', key: 1 }] }).value);
    assert.equal(tap.starts, 2);
    assert.equal(tap.rules?.keys.length, 2);
  });

  test('a feature taking a key another drops is refused, and nothing changes', () => {
    const { monitor, tap } = setUp();
    monitor.set('quit', feature(holdQuit).value);
    const before = JSON.stringify(tap.rules);
    const result = monitor.set(
      'other',
      feature({ swallow: [{ id: 'x', key: 12, mods: ['cmd'] }] }).value,
    );
    assert.deepEqual(result, {
      ok: false,
      error: 'other: key already used by quit',
    });
    assert.equal(JSON.stringify(tap.rules), before);
    assert.equal(tap.starts, 1);
  });

  test('malformed rules are refused, and nothing changes', () => {
    const { monitor, tap } = setUp();
    const result = monitor.set(
      'bad',
      feature({ keys: [{ id: 'k', key: 500 }] }).value,
    );
    assert.equal(result.ok, false);
    assert.equal(tap.starts, 0);
    assert.equal(monitor.set('Bad Name', feature(watchTab).value).ok, false);
  });
});

describe('what comes back', () => {
  test('each match goes to its own feature, with its own id', () => {
    const { monitor, tap } = setUp();
    const cycler = feature(watchTab);
    const quit = feature(holdQuit);
    monitor.set('cycler', cycler.value);
    monitor.set('quit', quit.value);
    tap.report?.({ kind: 'down', id: 'quit/q', app: 'com.example.a', at: 10 });
    tap.report?.({ kind: 'up', id: 'quit/q', app: 'com.example.a', at: 900 });
    tap.report?.({
      kind: 'down',
      id: 'cycler/tab',
      app: 'com.example.a',
      at: 20,
    });
    assert.deepEqual(quit.matches, [
      { kind: 'down', id: 'q', app: 'com.example.a', at: 10 },
      { kind: 'up', id: 'q', app: 'com.example.a', at: 900 },
    ]);
    assert.deepEqual(cycler.matches, [
      { kind: 'down', id: 'tab', app: 'com.example.a', at: 20 },
    ]);
  });

  test('a click carries where it was, and scrolling how much and from what', () => {
    const { monitor, tap } = setUp();
    const mapper = feature({
      buttons: [{ id: 'middle', button: 2, up: true }],
      drags: [{ id: 'move', button: 0 }],
      scroll: [{ id: 'wheel', continuous: false }],
    });
    monitor.set('mapper', mapper.value);
    const app = 'com.example.a';
    tap.report?.({
      kind: 'down',
      id: 'mapper/middle',
      app,
      at: 1,
      x: 10,
      y: 20,
    });
    tap.report?.({
      kind: 'drag',
      id: 'mapper/move',
      app,
      at: 2,
      x: 11.5,
      y: 21,
    });
    tap.report?.({
      kind: 'scroll',
      id: 'mapper/wheel',
      app,
      at: 3,
      dx: 0,
      dy: -30,
      continuous: false,
      device: '4294969871',
    });
    // A drag without a point, or scrolling without its device, is ignored.
    tap.report?.({ kind: 'drag', id: 'mapper/move', app, at: 4 });
    tap.report?.({
      kind: 'scroll',
      id: 'mapper/wheel',
      app,
      at: 5,
      dx: 0,
      dy: 1,
      continuous: false,
    });
    assert.deepEqual(mapper.matches, [
      { kind: 'down', id: 'middle', app, at: 1, point: { x: 10, y: 20 } },
      { kind: 'drag', id: 'move', app, at: 2, point: { x: 11.5, y: 21 } },
      {
        kind: 'scroll',
        id: 'wheel',
        app,
        at: 3,
        scroll: { dx: 0, dy: -30, continuous: false, device: '4294969871' },
      },
    ]);
  });

  test('unknown features, malformed reports and old taps are ignored', () => {
    const { monitor, tap } = setUp();
    const cycler = feature(watchTab);
    monitor.set('cycler', cycler.value);
    const old = tap.report;
    tap.report?.({ kind: 'down', id: 'gone/tab', app: '', at: 1 });
    tap.report?.({ kind: 'down', id: 'cycler/tab' });
    tap.report?.('down');
    monitor.set('quit', feature(holdQuit).value);
    old?.({ kind: 'down', id: 'cycler/tab', app: '', at: 1 });
    assert.deepEqual(cycler.matches, []);
  });

  test('a feature that throws doesn’t stop the others', () => {
    const { monitor, tap, logs } = setUp();
    const good = feature({ keys: [{ id: 'k', key: 1 }] });
    monitor.set('bad', {
      rules: { keys: [{ id: 'k', key: 1 }] },
      match: () => {
        throw new Error('oops');
      },
    });
    monitor.set('good', good.value);
    tap.report?.({ kind: 'down', id: 'bad/k', app: '', at: 1 });
    tap.report?.({ kind: 'down', id: 'good/k', app: '', at: 2 });
    assert.equal(good.matches.length, 1);
    assert.match(logs[0], /bad failed on a match: oops/);
  });

  test('Secure Input is passed on to every feature, and ends with the tap', () => {
    const { monitor, tap } = setUp();
    const one = feature(watchTab);
    const two = feature({ keys: [{ id: 'k', key: 1 }] });
    monitor.set('one', one.value);
    monitor.set('two', two.value);
    tap.report?.({ kind: 'secure', on: true });
    tap.report?.({ kind: 'secure', on: true });
    assert.equal(monitor.status().secureInput, true);
    assert.deepEqual(one.secure, [true]);
    assert.deepEqual(two.secure, [true]);
    // The tap stops, here for want of a permission: Secure Input can no
    // longer be seen, so it is said to have ended.
    tap.access.listen = false;
    monitor.sync();
    assert.deepEqual(one.secure, [true, false]);
    assert.deepEqual(two.secure, [true, false]);
    assert.equal(monitor.status().secureInput, false);
  });

  test('the tap turned back on by macOS is counted and logged', () => {
    const { monitor, tap, logs } = setUp();
    monitor.set('cycler', feature(watchTab).value);
    tap.report?.({ kind: 'restarted', count: 1 });
    tap.report?.({ kind: 'restarted', count: 2 });
    assert.equal(monitor.status().restarts, 2);
    assert.equal(logs.length, 2);
    assert.match(logs[1], /2 so far/);
  });
});
