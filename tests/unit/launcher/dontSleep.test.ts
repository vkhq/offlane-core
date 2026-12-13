// SPDX-License-Identifier: GPL-3.0-or-later
// Don't Sleep: its dial worked out from a phrase, with a fixed clock, and
// its rows run through the real phrase rows and Stay Awake, with a fake
// `caffeinate` that notes what it was started with and keeps nothing awake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { checkRunRequest } from '../../../shared/launcher/commands';
import {
  askedLength,
  AWAKE_STOPS,
  awakeDial,
  awakeLength,
  untilClock,
} from '../../../shared/launcher/dontSleep';
import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { RunDone } from '../../../shared/launcher/types';
import { SystemCommands } from '../../../src/launcher/features/system';
import { Scheduler } from '../../../src/launcher/scheduler';
import { CARDS } from '../../../src/launcher/system/cards';
import { dontSleepFeature } from '../../../src/launcher/system/dontSleep';
import { PhraseRows } from '../../../src/launcher/system/phrases';
import { Views } from '../../../src/launcher/views';

/** 11:35 in London on a winter's day. */
const NOW = Date.parse('2026-12-13T11:35:00Z');
const CLOCK = { now: NOW, timeZone: 'Europe/London', locale: 'en-GB' };
const MIN = 60_000;
const HOUR = 60 * MIN;

const match = (text: string) => {
  const found = readPhrase(CARDS, text, 'en-GB');
  assert.equal(found?.card, 'dont-sleep', text);
  return found as NonNullable<typeof found>;
};

describe('Don’t Sleep’s dial', () => {
  test('its own stops, at two hours, saying until when', () => {
    const { dial, lengths } = awakeDial(match('don’t sleep'), CLOCK);
    assert.deepEqual(lengths, AWAKE_STOPS);
    assert.deepEqual(
      dial.stops.map(({ label }) => label),
      ['15m', '30m', '1h', '90m', '2h', '4h', '8h', '∞'],
    );
    assert.equal(dial.at, 4);
    assert.deepEqual(dial.stops[4], {
      label: '2h',
      title: 'For 2 Hours',
      note: 'Until 13:35',
      command: 'caffeinate -di -t 7200',
    });
    assert.deepEqual(dial.stops[7], {
      label: '∞',
      title: 'For Eternity',
      note: 'Until you stop it',
      command: 'caffeinate -di',
    });
    assert.equal(dial.stops[1].title, 'For 30 Minutes');
    assert.equal(dial.stops[2].title, 'For 1 Hour');
    assert.equal(dial.stops[3].title, 'For 90 Minutes');
  });

  test('a time typed that is a stop moves the dial there', () => {
    assert.equal(awakeDial(match('awake 4h'), CLOCK).dial.at, 5);
    assert.equal(awakeDial(match('caffeinate -t 900'), CLOCK).dial.at, 0);
    assert.equal(awakeDial(match('dont sleep forever'), CLOCK).dial.at, 7);
  });

  test('a time typed that isn’t a stop is put among them, in order', () => {
    const { dial, lengths } = awakeDial(match('don’t sleep for 45 min'), CLOCK);
    assert.equal(lengths.length, AWAKE_STOPS.length + 1);
    assert.equal(lengths[dial.at], 45 * MIN);
    assert.equal(dial.at, 2);
    assert.deepEqual(dial.stops[2], {
      label: '45m',
      title: 'For 45 Minutes',
      note: 'Until 12:20',
      command: 'caffeinate -di -t 2700',
    });
    const long = awakeDial(match('caffeinate 10h'), CLOCK);
    assert.equal(long.dial.at, 7);
    assert.equal(long.dial.stops[7].title, 'For 10 Hours');
    assert.equal(long.dial.stops[8].label, '∞');
    const odd = awakeDial(match('awake 2h 30m'), CLOCK).dial;
    assert.equal(odd.stops[odd.at].title, 'For 2 Hours 30 Minutes');
    assert.equal(odd.stops[odd.at].label, '2h30m');
  });

  test('until a time of day, said that way round', () => {
    const { dial, lengths } = awakeDial(match('don’t sleep until 6pm'), CLOCK);
    assert.equal(lengths[dial.at], 6 * HOUR + 25 * MIN);
    assert.deepEqual(dial.stops[dial.at], {
      label: '18:00',
      title: 'Until 18:00',
      note: 'For 6 Hours 25 Minutes',
      command: 'caffeinate -di -t 23100',
    });
  });

  test('a time of day gone by today is tomorrow’s, and says its day', () => {
    const ms = untilClock(9 * 60, CLOCK);
    assert.equal(ms, 21 * HOUR + 25 * MIN);
    const { dial } = awakeDial(match('awake until 9am'), CLOCK);
    assert.match(dial.stops[dial.at].title, /^Until Mon 09:00$/);
    // A stop that ends tomorrow says so too.
    const late = { ...CLOCK, now: Date.parse('2026-12-13T22:00:00Z') };
    const { dial: night } = awakeDial(match('don’t sleep'), late);
    assert.match(night.stops[4].note, /^Until Mon 00:00$/);
  });

  test('a time of day across a change of the clocks is the wall’s', () => {
    // The night the clocks go back in London: 1:30 comes twice.
    const before = {
      ...CLOCK,
      now: Date.parse('2026-10-24T22:00:00Z'),
    };
    const ms = untilClock(9 * 60, before);
    assert.equal(
      new Date(before.now + ms).toISOString(),
      '2026-10-25T09:00:00.000Z',
    );
  });

  test('a length is said in hours and minutes', () => {
    assert.equal(awakeLength(MIN), '1 Minute');
    assert.equal(awakeLength(20_000), '1 Minute');
    assert.equal(awakeLength(119 * MIN), '119 Minutes');
    assert.equal(awakeLength(2 * HOUR), '2 Hours');
    assert.equal(awakeLength(3 * HOUR + MIN), '3 Hours 1 Minute');
  });

  test('a phrase that says nothing of how long asks for nothing', () => {
    assert.equal(askedLength(match('caffeinate'), CLOCK), undefined);
    assert.equal(askedLength(match('caffeinate -t 60'), CLOCK), MIN);
    assert.equal(askedLength(match("don't sleep for eternity"), CLOCK), null);
  });
});

/** The rows and Stay Awake, with a fake caffeinate. */
function setup() {
  const started: string[] = [];
  const ends: (() => void)[] = [];
  let now = NOW;
  const system = new SystemCommands({
    hidePanel: async () => {},
    quit: () => {},
    views: new Views(() => {}),
    scheduler: new Scheduler({ load: () => [], save: () => {}, run: () => {} }),
    hold: (args, ended) => {
      started.push(`caffeinate ${args.join(' ')}`);
      ends.push(ended);
      return () => void started.push(`ended ${args.join(' ')}`);
    },
    // The app picker asks System Events for the apps that are open.
    script: async () => ({ stdout: '', failure: null }),
    locale: () => 'en-GB',
    timeZone: () => 'Europe/London',
    now: () => now,
  });
  const rows = new PhraseRows({
    cards: CARDS,
    features: {
      'dont-sleep': dontSleepFeature({
        stayAwake: (request) => system.stayAwake(request),
        letSleep: () => system.run('command:system-stay-awake-stop'),
        chooseUntil: () => system.run('command:system-stay-awake-app'),
        state: () => system.awakeState(),
        now: () => now,
        timeZone: () => 'Europe/London',
        locale: () => 'en-GB',
      }),
    },
    locale: () => 'en-GB',
  });
  const run = async (
    query: string,
    row: string,
    action: 'stay-awake' | 'stay-awake-screen-off' | 'let-sleep' = 'stay-awake',
    stop?: number,
  ): Promise<RunDone> => {
    const itemId = `phrase:dont-sleep:${row}`;
    const checked = checkRunRequest(
      { itemId, action, query, ...(stop !== undefined && { stop }) },
      new Set(),
      { has: (id) => rows.has(id) },
    );
    assert.ok(checked && checked.kind === 'phrase', `${row} ${action}`);
    const result = await rows.run(checked);
    assert.equal(result.kind, 'done');
    return result as RunDone;
  };
  return {
    system,
    rows,
    started,
    ends,
    run,
    wait: (ms: number) => void (now += ms),
  };
}

describe('Don’t Sleep’s rows', () => {
  test('the dial and Until Something Finishes; a time typed makes one row', () => {
    const { rows } = setup();
    const plain = rows.search('don’t sleep');
    assert.equal(plain?.title, 'Don’t Sleep');
    assert.deepEqual(
      plain?.items.map(({ id, title, subtitle, actions }) => [
        id,
        title,
        subtitle,
        actions,
      ]),
      [
        [
          'phrase:dont-sleep:dial',
          'For 2 Hours',
          'Until 13:35',
          ['stay-awake', 'stay-awake-screen-off'],
        ],
        [
          'phrase:dont-sleep:until',
          'Until Something Finishes…',
          'Choose a command or an app',
          ['stay-awake'],
        ],
      ],
    );
    assert.equal(plain?.items[0].command, 'caffeinate -di -t 7200');
    assert.equal(plain?.items[0].dial?.at, 4);
    const timed = rows.search('awake 45m');
    assert.deepEqual(
      timed?.items.map(({ title }) => title),
      ['For 45 Minutes'],
    );
  });

  test('↵ keeps the Mac awake at the dial’s own stop, or the one chosen', async () => {
    const { rows, run, started, system } = setup();
    rows.search('don’t sleep');
    assert.equal(
      (await run('don’t sleep', 'dial')).toast,
      'The Mac stays awake until 13:35',
    );
    assert.deepEqual(started, ['caffeinate -di -t 7200']);
    // A second choice takes the place of the first.
    assert.equal(
      (await run('don’t sleep', 'dial', 'stay-awake', 7)).toast,
      'The Mac stays awake until you stop it',
    );
    assert.deepEqual(started, [
      'caffeinate -di -t 7200',
      'ended -di -t 7200',
      'caffeinate -di',
    ]);
    assert.equal(system.awakeLine(), 'Staying Awake');
  });

  test('⌘↵ lets the screen turn off while the Mac stays awake', async () => {
    const { rows, run, started } = setup();
    rows.search('caffeinate -t 5400');
    const done = await run(
      'caffeinate -t 5400',
      'dial',
      'stay-awake-screen-off',
    );
    assert.equal(
      done.toast,
      'The Mac stays awake until 13:05, but the screen may turn off',
    );
    assert.deepEqual(started, ['caffeinate -i -t 5400']);
  });

  test('while it is awake, Let the Mac Sleep Again comes first, and does', async () => {
    const { rows, run, started, system } = setup();
    rows.search('awake 1h');
    await run('awake 1h', 'dial');
    const again = rows.search('dont sleep');
    assert.deepEqual(
      again?.items.map(({ title, subtitle }) => [title, subtitle]),
      [
        ['Let the Mac Sleep Again', 'Staying Awake Until 12:35'],
        ['For 2 Hours', 'Until 13:35'],
        ['Until Something Finishes…', 'Choose a command or an app'],
      ],
    );
    assert.equal(
      (await run('dont sleep', 'stop', 'let-sleep')).toast,
      'The Mac may sleep again',
    );
    assert.deepEqual(started, ['caffeinate -di -t 3600', 'ended -di -t 3600']);
    assert.equal(system.awakeState(), null);
  });

  test('a stop that isn’t on the dial, or an action the row hasn’t, is refused', async () => {
    const { rows, run, started } = setup();
    rows.search('don’t sleep');
    await assert.rejects(
      run('don’t sleep', 'dial', 'stay-awake', 20),
      /isn’t on the dial/,
    );
    await assert.rejects(
      run('don’t sleep', 'dial', 'let-sleep'),
      /Unknown item or action/,
    );
    // Until Something Finishes has no screen-off.
    await assert.rejects(
      run('don’t sleep', 'until', 'stay-awake-screen-off'),
      /Unknown item or action/,
    );
    assert.deepEqual(started, []);
  });

  test('a stop is named only for a phrase’s row, and only as a place', () => {
    const known = { has: () => true };
    const base = {
      itemId: 'phrase:dont-sleep:dial',
      action: 'stay-awake',
      query: 'don’t sleep',
    };
    assert.equal(
      checkRunRequest({ ...base, stop: 3 }, new Set(), known)?.stop,
      3,
    );
    for (const stop of [-1, 1.5, '2', 24, null]) {
      assert.equal(
        checkRunRequest({ ...base, stop }, new Set(), known),
        null,
        String(stop),
      );
    }
    assert.equal(
      checkRunRequest(
        { itemId: 'command:system-sleep', action: 'run', query: '', stop: 0 },
        new Set(),
      ),
      null,
    );
    assert.equal(
      checkRunRequest(
        { ...base, action: 'set-hotkey', stop: 0 },
        new Set(),
        known,
      ),
      null,
    );
  });

  test('typed away from the phrase, its rows don’t run', async () => {
    const { rows, run, started } = setup();
    rows.search('don’t sleep');
    await assert.rejects(run('top', 'dial'), /typed before/);
    assert.deepEqual(started, []);
  });

  test('Until Something Finishes asks which app', async () => {
    const { rows, run } = setup();
    rows.search('caffeinate');
    // No app is open in this fake, so it says so rather than asking.
    assert.equal(
      (await run('caffeinate', 'until')).toast,
      'There are no apps open',
    );
  });
});
