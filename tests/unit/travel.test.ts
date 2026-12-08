// SPDX-License-Identifier: GPL-3.0-or-later
// Travel time in the launcher: what is read from what is typed, how an
// answer is written, what goes to and comes back from the Mac helper, and
// the view. Apple Maps is a fake: nothing goes over the network.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkHelperRequest,
  checkHelperResult,
} from '../../shared/helper/checks';
import { BASE_TIMEOUT_MS, helperTimeoutMs } from '../../shared/helper/protocol';
import { numberStyle } from '../../shared/launcher/calc/numbers';
import {
  checkItemId,
  checkRunRequest,
  type CheckedRun,
} from '../../shared/launcher/commands';
import {
  mapsLink,
  MAX_PLACE,
  placesText,
  readPlaces,
  readTravel,
  TRAVEL_ANSWER_ID,
  TRAVEL_FAILED,
  TRAVEL_KEPT_MS,
  TRAVEL_ROW_ID,
  TRAVEL_WAIT_MS,
  type TravelAnswer,
  travelProblem,
  type TravelQuestion,
  travelRowTitle,
  usesMiles,
  writeDistance,
  writeDuration,
} from '../../shared/launcher/travel';
import type { WaitTimers } from '../../shared/launcher/translate';
import type { ActionId, RunResult } from '../../shared/launcher/types';
import type { ViewPatch } from '../../shared/launcher/views';
import { HelperError } from '../../src/helper/run';
import { TravelTime } from '../../src/launcher/features/travel';
import { Views } from '../../src/launcher/views';

describe('a journey typed', () => {
  test('the shapes read, each way of travelling', () => {
    const cases: [string, TravelQuestion][] = [
      ['drive to Heathrow', { mode: 'car', from: null, to: 'Heathrow' }],
      [
        'Walk to the British Museum',
        { mode: 'walk', from: null, to: 'the British Museum' },
      ],
      [
        'train from Leeds to York',
        { mode: 'transit', from: 'Leeds', to: 'York' },
      ],
      [
        'bus to  King’s Cross ',
        { mode: 'transit', from: null, to: 'King’s Cross' },
      ],
      ['how long to drive to Leeds', { mode: 'car', from: null, to: 'Leeds' }],
      ['travel time to Brighton', { mode: 'car', from: null, to: 'Brighton' }],
      [
        'travel time from Leeds to York by train',
        { mode: 'transit', from: 'Leeds', to: 'York' },
      ],
      ['Leeds to York by car', { mode: 'car', from: 'Leeds', to: 'York' }],
      [
        'from Leeds to York on foot',
        { mode: 'walk', from: 'Leeds', to: 'York' },
      ],
      ['walk from here to Soho', { mode: 'walk', from: null, to: 'Soho' }],
    ];
    for (const [typed, journey] of cases) {
      assert.deepEqual(readTravel(typed), journey, typed);
    }
  });

  test('nothing else typed is taken for one', () => {
    for (const typed of [
      'drive',
      'drive to',
      'Google Drive',
      'convert to mp4',
      'compress video',
      '5 km to miles',
      '10 usd to eur',
      'drive to here',
      'fly to Paris',
      `drive to ${'x'.repeat(MAX_PLACE + 1)}`,
      'drive to Leeds\nrm -rf',
      '',
    ]) {
      assert.equal(readTravel(typed), null, typed);
    }
  });

  test('the view’s field: a place, or from one to another', () => {
    assert.deepEqual(readPlaces('Heathrow'), { from: null, to: 'Heathrow' });
    assert.deepEqual(readPlaces('from Leeds to York'), {
      from: 'Leeds',
      to: 'York',
    });
    // Without "from" first, all of it is where to.
    assert.deepEqual(readPlaces('Stoke to the coast'), {
      from: null,
      to: 'Stoke to the coast',
    });
    assert.equal(readPlaces('   '), null);
    assert.equal(readPlaces('here'), null);
    for (const journey of [
      { mode: 'car', from: null, to: 'Heathrow' },
      { mode: 'walk', from: 'Leeds', to: 'York' },
    ] as const) {
      assert.deepEqual(readPlaces(placesText(journey)), {
        from: journey.from,
        to: journey.to,
      });
    }
  });

  test('its row says what it is', () => {
    assert.equal(
      travelRowTitle({ mode: 'car', from: null, to: 'Heathrow' }),
      'Drive to Heathrow',
    );
    assert.equal(
      travelRowTitle({ mode: 'transit', from: 'Leeds', to: 'York' }),
      'Public Transport from Leeds to York',
    );
  });
});

describe('an answer written', () => {
  test('durations, in whole minutes', () => {
    assert.equal(writeDuration(10), '1 min');
    assert.equal(writeDuration(38 * 60 + 10), '38 min');
    assert.equal(writeDuration(3600), '1 h');
    assert.equal(writeDuration(3900), '1 h 5 min');
    assert.equal(writeDuration(27 * 3600), '1 d 3 h');
    assert.equal(writeDuration(48 * 3600), '2 d');
  });

  test('miles where roads are measured in them, else kilometres', () => {
    assert.equal(usesMiles('en-GB'), true);
    assert.equal(usesMiles('en-US'), true);
    assert.equal(usesMiles('en'), true);
    assert.equal(usesMiles('fr-FR'), false);
    assert.equal(usesMiles('de'), false);
    assert.equal(usesMiles(undefined), false);
    assert.equal(usesMiles('not a locale!'), false);
    const gb = numberStyle('system', 'en-GB');
    assert.equal(writeDistance(24_140, 'en-GB', gb), '15 mi');
    assert.equal(writeDistance(1609.344 * 2.5, 'en-GB', gb), '2.5 mi');
    assert.equal(writeDistance(10, 'en-GB', gb), '0.1 mi');
    const fr = numberStyle('system', 'fr-FR');
    assert.equal(writeDistance(24_140, 'fr-FR', fr), '24 km');
    assert.equal(writeDistance(2_450, 'fr-FR', fr), '2,5 km');
    assert.equal(writeDistance(847, 'fr-FR', fr), '850 m');
    // The decimal sign chosen in Settings is kept.
    assert.equal(
      writeDistance(2_450, 'fr-FR', numberStyle('point', 'fr-FR')),
      '2.5 km',
    );
  });

  test('why there is none, in a plain sentence', () => {
    const journey = { mode: 'car', from: 'Leeds', to: 'Nowhere' } as const;
    assert.match(
      travelProblem({ status: 'no-place', end: 'to' }, journey),
      /“Nowhere”/,
    );
    assert.match(
      travelProblem({ status: 'no-place', end: 'from' }, journey),
      /“Leeds”/,
    );
    assert.match(travelProblem({ status: 'no-route' }, journey), /by car/);
    assert.match(
      travelProblem({ status: 'no-location' }, journey),
      /Location Services/,
    );
  });

  test('a journey in Maps, from here where no start is given', () => {
    assert.equal(
      mapsLink({ mode: 'car', from: null, to: 'Heathrow Airport' }),
      'maps://?daddr=Heathrow+Airport&dirflg=d',
    );
    assert.equal(
      mapsLink({ mode: 'transit', from: 'Leeds', to: 'York & Co' }),
      'maps://?saddr=Leeds&daddr=York+%26+Co&dirflg=r',
    );
  });
});

describe('what goes to the Mac helper and comes back', () => {
  const asked = { mode: 'walk', from: null, to: 'Soho' } as const;

  test('a journey is asked about only as it should be', () => {
    assert.deepEqual(checkHelperRequest('travel-time', asked), asked);
    assert.deepEqual(
      checkHelperRequest('travel-time', { ...asked, from: 'Leeds', more: 1 }),
      { ...asked, from: 'Leeds' },
    );
    for (const bad of [
      { ...asked, mode: 'fly' },
      { ...asked, to: '' },
      { ...asked, to: '   ' },
      { ...asked, to: 'a\nb' },
      { ...asked, to: 'x'.repeat(MAX_PLACE + 1) },
      { ...asked, from: 5 },
      { mode: 'car', from: null },
    ]) {
      assert.equal(checkHelperRequest('travel-time', bad), null);
    }
  });

  test('an answer is checked against what was asked', () => {
    const found = {
      status: 'found',
      seconds: 1800,
      metres: 2400,
      from: 'Current Location',
      to: 'Soho',
    };
    assert.deepEqual(checkHelperResult('travel-time', asked, found), found);
    assert.deepEqual(
      checkHelperResult('travel-time', asked, { status: 'no-route' }),
      { status: 'no-route' },
    );
    assert.deepEqual(
      checkHelperResult('travel-time', asked, { status: 'no-location' }),
      { status: 'no-location' },
    );
    for (const bad of [
      { ...found, seconds: -1 },
      { ...found, seconds: Number.NaN },
      { ...found, metres: 'far' },
      { ...found, to: '' },
      { status: 'lost' },
      // Asked from here: there was no start to be found or not.
      { status: 'no-place', end: 'from' },
    ]) {
      assert.equal(checkHelperResult('travel-time', asked, bad), null);
    }
    const named = { ...asked, from: 'Leeds' };
    assert.deepEqual(
      checkHelperResult('travel-time', named, {
        status: 'no-place',
        end: 'from',
      }),
      { status: 'no-place', end: 'from' },
    );
    // Asked from a place by name: where the Mac is wasn't needed.
    assert.equal(
      checkHelperResult('travel-time', named, { status: 'no-location' }),
      null,
    );
  });

  test('from here, there is time for macOS to ask about Location', () => {
    assert.equal(
      helperTimeoutMs('travel-time', { ...asked, from: 'Leeds' }),
      BASE_TIMEOUT_MS,
    );
    assert.ok(helperTimeoutMs('travel-time', asked) > BASE_TIMEOUT_MS);
  });
});

/** A clock the test moves: timers fire as it passes them. */
function fakeClock() {
  let now = 0;
  let next = 1;
  const waiting = new Map<number, { at: number; fn: () => void }>();
  const timers: WaitTimers = {
    set: (fn, ms) => {
      waiting.set(next, { at: now + ms, fn });
      return next++;
    },
    clear: (timer) => void waiting.delete(timer as number),
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, { at, fn }] of waiting) {
      if (at > now) continue;
      waiting.delete(id);
      fn();
    }
  };
  return { timers, advance, now: () => now };
}

/** Lets what was promised meanwhile go on. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function harness(
  answer: (journey: TravelQuestion) => Promise<TravelAnswer> = async () => ({
    status: 'found',
    seconds: 38 * 60,
    metres: 24_140,
    from: 'Current Location',
    to: 'Heathrow Airport',
  }),
  options: { ask?: boolean } = {},
) {
  const clock = fakeClock();
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  const asked: TravelQuestion[] = [];
  const signals: AbortSignal[] = [];
  const copied: string[] = [];
  const opened: string[] = [];
  let hidden = 0;
  const travel = new TravelTime({
    ask:
      options.ask === false
        ? null
        : (journey, signal) => {
            asked.push(journey);
            signals.push(signal);
            return answer(journey);
          },
    views,
    writeText: async (text) => void copied.push(text),
    openUrl: async (url) => void opened.push(url),
    hidePanel: async () => void (hidden += 1),
    locale: () => 'en-GB',
    numbers: () => numberStyle('system', 'en-GB'),
    timers: clock.timers,
    now: clock.now,
  });
  const run = (itemId: string, action: ActionId, query = '') =>
    travel.run({ kind: 'travel', itemId, action, query } as Extract<
      CheckedRun,
      { kind: 'travel' }
    >);
  const open = async (query: string) => {
    const pushed = (await run(
      TRAVEL_ROW_ID,
      'show-travel-time',
      query,
    )) as Extract<RunResult, { kind: 'push' }>;
    assert.equal(pushed.kind, 'push');
    return pushed;
  };
  return {
    travel,
    views,
    clock,
    patches,
    asked,
    signals,
    copied,
    opened,
    hidden: () => hidden,
    run,
    open,
  };
}

/** The title of the view's one row in the patch sent last. */
function lastTitle(patches: readonly ViewPatch[]): string | undefined {
  const last = patches.at(-1);
  if (!last || last.op !== 'set-items') return undefined;
  return last.payload[0]?.items[0]?.title;
}

describe('travel time in the launcher', () => {
  test('a journey typed gets a row above the rest; anything else none', () => {
    const t = harness();
    const [row] = t.travel.search('drive to Heathrow');
    assert.equal(row?.item.id, TRAVEL_ROW_ID);
    assert.equal(row?.item.title, 'Drive to Heathrow');
    assert.ok((row?.score ?? 0) > 1);
    assert.deepEqual(t.travel.search('heathrow'), []);
    // Typing alone never asks Maps.
    assert.deepEqual(t.asked, []);
  });

  test('where nothing can ask Maps, no row is offered, and none opens', async () => {
    const t = harness(undefined, { ask: false });
    assert.deepEqual(t.travel.search('drive to Heathrow'), []);
    assert.equal(t.travel.has(TRAVEL_ROW_ID), false);
    await assert.rejects(
      t.run(TRAVEL_ROW_ID, 'show-travel-time', 'drive to Heathrow'),
      /can’t be found on this Mac/,
    );
  });

  test('its row is known only while main has it out', () => {
    const t = harness();
    const known = { has: (id: string) => t.travel.has(id) };
    assert.deepEqual(checkItemId(TRAVEL_ROW_ID, new Set(), known), {
      kind: 'travel',
      itemId: TRAVEL_ROW_ID,
    });
    assert.equal(checkItemId(TRAVEL_ANSWER_ID, new Set(), known), null);
    // An action no travel row has is refused before it is run.
    assert.equal(
      checkRunRequest(
        { itemId: TRAVEL_ROW_ID, action: 'trash', query: 'drive to York' },
        new Set(),
        known,
      ),
      null,
    );
  });

  test('↵ opens a view that asks Maps once, and shows the answer', async () => {
    const t = harness();
    const pushed = await t.open('drive to Heathrow');
    assert.equal(pushed.view.type, 'list');
    if (pushed.view.type !== 'list') return;
    assert.equal(pushed.view.query, 'Heathrow');
    assert.equal(pushed.view.filter?.value, 'car');
    assert.equal(pushed.view.sections[0]?.items[0]?.title, 'Asking Maps…');
    await settle();
    assert.deepEqual(t.asked, [{ mode: 'car', from: null, to: 'Heathrow' }]);
    assert.equal(lastTitle(t.patches), '38 min by car');
    const row = t.patches.at(-1);
    assert.ok(row?.op === 'set-items');
    if (row?.op !== 'set-items') return;
    assert.match(row.payload[0]?.items[0]?.subtitle ?? '', /^15 mi · /);
    assert.deepEqual(row.payload[0]?.items[0]?.actions, [
      'copy-travel-time',
      'open-in-maps',
    ]);
    assert.equal(t.travel.has(TRAVEL_ANSWER_ID), true);
  });

  test('a change asks again once the typing stops; one asked before is kept', async () => {
    const t = harness();
    const { viewId } = await t.open('drive to Heathrow');
    await settle();
    await t.views.search(viewId, 'Gatwick', 'car');
    t.clock.advance(TRAVEL_WAIT_MS - 1);
    assert.equal(t.asked.length, 1);
    t.clock.advance(1);
    await settle();
    assert.equal(t.asked.length, 2);
    assert.deepEqual(t.asked[1], { mode: 'car', from: null, to: 'Gatwick' });
    // Back to the first: answered from what is kept, with no wait.
    const sections = await t.views.search(viewId, 'Heathrow', 'car');
    assert.equal(sections[0]?.items[0]?.title, '38 min by car');
    t.clock.advance(TRAVEL_WAIT_MS);
    await settle();
    assert.equal(t.asked.length, 2);
    // On foot is another journey.
    await t.views.search(viewId, 'Heathrow', 'walk');
    t.clock.advance(TRAVEL_WAIT_MS);
    await settle();
    assert.equal(t.asked.at(-1)?.mode, 'walk');
    // Kept for a few minutes only: traffic changes.
    t.clock.advance(TRAVEL_KEPT_MS + 1);
    await t.views.search(viewId, 'Heathrow', 'car');
    t.clock.advance(TRAVEL_WAIT_MS);
    await settle();
    assert.equal(t.asked.at(-1)?.to, 'Heathrow');
    assert.equal(t.asked.length, 4);
  });

  test('a field with no place asks nothing, and says what to type', async () => {
    const t = harness();
    const { viewId } = await t.open('drive to Heathrow');
    await settle();
    const sections = await t.views.search(viewId, '  ', 'car');
    assert.equal(sections[0]?.items[0]?.title, 'Type Where To');
    t.clock.advance(TRAVEL_WAIT_MS * 2);
    await settle();
    assert.equal(t.asked.length, 1);
    await assert.rejects(
      t.run(TRAVEL_ANSWER_ID, 'copy-travel-time'),
      /Type where to first/,
    );
  });

  test('no place, no route, no location and no network are each said plainly', async () => {
    const answers: (TravelAnswer | Error)[] = [
      { status: 'no-place', end: 'to' },
      { status: 'no-route' },
      { status: 'no-location' },
      new HelperError('failed', 'offline'),
    ];
    const said = [
      /no place called “Atlantis”/,
      /no way there by car/,
      /Location Services/,
      new RegExp(TRAVEL_FAILED.slice(0, 20)),
    ];
    for (const [index, answer] of answers.entries()) {
      const t = harness(async () => {
        if (answer instanceof Error) throw answer;
        return answer;
      });
      await t.open('drive to Atlantis');
      await settle();
      assert.equal(lastTitle(t.patches), 'No Travel Time');
      const last = t.patches.at(-1);
      assert.ok(last?.op === 'set-items');
      if (last?.op !== 'set-items') continue;
      assert.match(last.payload[0]?.items[0]?.subtitle ?? '', said[index]);
      // Nothing to copy; Maps can still be opened.
      assert.deepEqual(last.payload[0]?.items[0]?.actions, ['open-in-maps']);
      await assert.rejects(
        t.run(TRAVEL_ANSWER_ID, 'copy-travel-time'),
        said[index],
      );
      assert.deepEqual(t.copied, []);
    }
  });

  test('↵ copies the answer; ⌘↵ opens the journey in Maps, the panel hidden first', async () => {
    const t = harness();
    await t.open('drive to Heathrow');
    await settle();
    const copied = await t.run(TRAVEL_ANSWER_ID, 'copy-travel-time');
    assert.equal(copied.kind, 'done');
    assert.deepEqual(t.copied, ['38 min by car, 15 mi']);
    await t.run(TRAVEL_ANSWER_ID, 'open-in-maps');
    assert.deepEqual(t.opened, ['maps://?daddr=Heathrow&dirflg=d']);
    assert.equal(t.hidden(), 1);
    // Straight from the search row too, without asking Maps.
    await t.run(TRAVEL_ROW_ID, 'open-in-maps', 'walk from Leeds to York');
    assert.equal(t.opened.at(-1), 'maps://?saddr=Leeds&daddr=York&dirflg=w');
    assert.equal(t.asked.length, 1);
  });

  test('copying before the answer comes waits for it', async () => {
    let release: (() => void) | null = null;
    const t = harness(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              status: 'found',
              seconds: 600,
              metres: 900,
              from: 'Leeds',
              to: 'York',
            });
        }),
    );
    await t.open('drive from Leeds to York');
    const copying = t.run(TRAVEL_ANSWER_ID, 'copy-travel-time');
    await settle();
    release!();
    await copying;
    assert.deepEqual(t.copied, ['10 min by car, 0.6 mi']);
  });

  test('a row run that isn’t a journey, or an action it hasn’t, is refused', async () => {
    const t = harness();
    await assert.rejects(
      t.run(TRAVEL_ROW_ID, 'show-travel-time', 'hello'),
      /Type a journey first/,
    );
    await assert.rejects(
      t.run(TRAVEL_ROW_ID, 'copy-travel-time', 'drive to York'),
      /Not an action/,
    );
    await assert.rejects(
      t.run(TRAVEL_ANSWER_ID, 'copy-travel-time'),
      /Open a journey first/,
    );
  });

  test('hiding the panel stops what is asked and forgets every answer', async () => {
    const t = harness(() => new Promise(() => undefined));
    await t.open('drive to Heathrow');
    await settle();
    assert.equal(t.signals[0]?.aborted, false);
    const before = t.patches.length;
    t.travel.clear();
    assert.equal(t.signals[0]?.aborted, true);
    assert.equal(t.travel.has(TRAVEL_ANSWER_ID), false);
    await settle();
    assert.equal(t.patches.length, before);
    // Opened again, it is asked again: nothing was kept.
    const again = harness();
    await again.open('drive to Heathrow');
    await settle();
    again.travel.clear();
    await again.open('drive to Heathrow');
    await settle();
    assert.equal(again.asked.length, 2);
  });

  test('the ⌘K panel lists only what the row has now', async () => {
    const t = harness();
    const ids = (itemId: string) =>
      t.travel
        .actions({ kind: 'travel', itemId })
        .map(({ id, shortcut }) => `${id}${shortcut ? ` ${shortcut}` : ''}`);
    assert.deepEqual(ids(TRAVEL_ROW_ID), [
      'show-travel-time ↵',
      'open-in-maps ⌘↵',
    ]);
    assert.deepEqual(ids(TRAVEL_ANSWER_ID), []);
    await t.open('drive to Heathrow');
    await settle();
    assert.deepEqual(ids(TRAVEL_ANSWER_ID), [
      'copy-travel-time ↵',
      'open-in-maps ⌘↵',
    ]);
  });
});
