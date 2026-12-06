// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { UsageConfig } from '../../../src/usage/config';
import {
  createUsageQueue,
  MAX_AGE_MS,
  type QueuedEvent,
} from '../../../src/usage/queue';
import {
  BATCH_MAX,
  buildBody,
  collectUrl,
  countryOf,
  createUsageSender,
  retryDelay,
  RETRY_MAX_MS,
  SEND_AFTER_MS,
  SEND_AT,
  SHUTDOWN_MS,
  TIMEOUT_MS,
  type CollectBody,
  type UsageAbout,
  type UsageFetch,
} from '../../../src/usage/send';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'usage-send-')));
after(() => rmSync(root, { recursive: true, force: true }));

const START = 1_800_000_000_000;
const MINUTE = 60_000;
const ID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
const CONFIG: UsageConfig = {
  measurementId: 'G-TEST',
  apiSecret: 'test-secret',
  env: 'prod',
};
const ABOUT: UsageAbout = {
  properties: {
    app_version: '1.2.3',
    core_version: '1.6.7',
    launcher_kind: 'classic',
    macos: '15',
    arch: 'arm64',
    locale: 'en-GB',
  },
  country: 'GB',
  osVersion: '15.1',
  language: 'en-GB',
};

/** Values that must never get into a request, whatever carries them. */
const HOSTILE = [
  '/Users/someone/Documents/tax-2026.pdf',
  '~/Desktop/notes.txt',
  'https://example.com/private?token=abc',
  'someone@example.com',
  'x'.repeat(500),
];

const event = (at: number, via = 'hotkey'): QueuedEvent => ({
  name: 'launcher_shown',
  params: { via },
  face: 'classic',
  session_id: Math.floor(at / 1000),
  engagement_time_msec: 1,
  at,
});

type Answer = 'ok' | 'throw' | 'hang' | number;

let made = 0;

/** A sender over a clock, timers and a network that the test controls. */
async function rig(options: { config?: UsageConfig; id?: string | null } = {}) {
  const dir = path.join(root, String((made += 1)), 'usage');
  mkdirSync(dir, { recursive: true });

  let at = START;
  let timers: { due: number; run: () => void }[] = [];

  const calls: {
    url: string;
    headers: Record<string, string>;
    body: CollectBody;
  }[] = [];
  let answer: Answer = 'ok';
  let aborted = 0;
  // Resolved each time a request is made, for tests where it never ends.
  let heard = () => {};
  const fetch: UsageFetch = (url, init) => {
    calls.push({
      url,
      headers: init.headers,
      body: JSON.parse(init.body) as CollectBody,
    });
    heard();
    if (answer === 'throw') {
      // As a real failure would be: its text quotes the address.
      return Promise.reject(new Error(`fetch failed: ${url}`));
    }
    if (answer === 'hang') {
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          aborted += 1;
          reject(new Error('aborted'));
        });
      });
    }
    const status = answer === 'ok' ? 204 : answer;
    return Promise.resolve({ ok: status >= 200 && status < 300, status });
  };

  const queue = createUsageQueue({ dir });
  await queue.open(at);

  let installId = options.id === undefined ? ID : options.id;
  let told = 0;
  const sender = createUsageSender({
    config: options.config ?? CONFIG,
    queue,
    fetch,
    now: () => at,
    timers: {
      set(run, ms) {
        const timer = { due: at + ms, run };
        timers.push(timer);
        return timer;
      },
      clear(handle) {
        timers = timers.filter((timer) => timer !== handle);
      },
    },
    installId: () => installId,
    about: () => ABOUT,
    onSent: () => {
      told += 1;
    },
  });

  return {
    dir,
    queue,
    sender,
    calls,
    now: () => at,
    told: () => told,
    aborted: () => aborted,
    timers: () => timers.length,
    answer(next: Answer) {
      answer = next;
    },
    setId(next: string | null) {
      installId = next;
    },
    /** The next request being made. */
    request: () =>
      new Promise<void>((resolve) => {
        heard = resolve;
      }),
    /** Adds events happening now, then wakes the sender as the service
     *  does, and waits for any sending to end. */
    async add(count: number, wait = true) {
      const adds: Promise<void>[] = [];
      for (let i = 0; i < count; i += 1) adds.push(queue.add(event(at)));
      await Promise.all(adds);
      sender.wake();
      if (wait) await sender.settled();
    },
    /** Moves the clock, running each timer as its time comes. */
    async pass(ms: number, wait = true) {
      const end = at + ms;
      for (;;) {
        const next = timers
          .filter((timer) => timer.due <= end)
          .sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        timers = timers.filter((timer) => timer !== next);
        at = next.due;
        next.run();
        if (wait) await sender.settled();
      }
      at = end;
    },
    /** Moves the clock without running timers. */
    jump(ms: number) {
      at += ms;
    },
  };
}

const sizes = (calls: { body: CollectBody }[]) =>
  calls.map((call) => call.body.events.length);

describe('the address and the body', () => {
  test('the address carries the id and the secret', () => {
    assert.equal(
      collectUrl(CONFIG),
      'https://www.google-analytics.com/mp/collect?measurement_id=G-TEST&api_secret=test-secret',
    );
    // A secret with characters an address can't hold as they are.
    const url = new URL(collectUrl({ ...CONFIG, apiSecret: 'a&b=c#d' }));
    assert.equal(url.searchParams.get('api_secret'), 'a&b=c#d');
    assert.equal(url.searchParams.get('measurement_id'), 'G-TEST');
    assert.equal(url.hash, '');
  });

  test('the body is as the Measurement Protocol has it', () => {
    const now = START + 5_000;
    assert.deepEqual(
      buildBody({
        installId: ID,
        events: [event(START), event(START + 2_000, 'dock')],
        about: ABOUT,
        env: 'prod',
        now,
      }),
      {
        client_id: ID,
        timestamp_micros: (START + 2_000) * 1000,
        user_properties: {
          app_version: { value: '1.2.3' },
          core_version: { value: '1.6.7' },
          launcher_kind: { value: 'classic' },
          macos: { value: '15' },
          arch: { value: 'arm64' },
          locale: { value: 'en-GB' },
        },
        consent: { ad_user_data: 'DENIED', ad_personalization: 'DENIED' },
        device: {
          category: 'desktop',
          operating_system: 'macOS',
          operating_system_version: '15.1',
          language: 'en-GB',
        },
        events: [
          {
            name: 'launcher_shown',
            params: {
              via: 'hotkey',
              face: 'classic',
              session_id: START / 1000,
              engagement_time_msec: 1,
            },
            timestamp_micros: START * 1000,
          },
          {
            name: 'launcher_shown',
            params: {
              via: 'dock',
              face: 'classic',
              session_id: START / 1000 + 2,
              engagement_time_msec: 1,
            },
            timestamp_micros: (START + 2_000) * 1000,
          },
        ],
        user_location: { country_id: 'GB' },
      },
    );
  });

  test('only a trial build asks for the debug view', () => {
    const input = {
      installId: ID,
      events: [event(START)],
      about: ABOUT,
      now: START,
    };
    const dev = buildBody({ ...input, env: 'dev' });
    const prod = buildBody({ ...input, env: 'prod' });
    assert.equal(dev?.events[0].params.debug_mode, 1);
    assert.equal(
      Object.hasOwn(prod?.events[0].params ?? {}, 'debug_mode'),
      false,
    );
  });

  test('neither the id nor the secret is in the body', () => {
    const body = JSON.stringify(
      buildBody({
        installId: ID,
        events: [event(START)],
        about: ABOUT,
        env: 'dev',
        now: START,
      }),
    );
    assert.equal(body.includes(CONFIG.apiSecret), false);
    assert.equal(body.includes(CONFIG.measurementId), false);
  });

  test('without a valid install id there is no body', () => {
    for (const bad of [null, '', 'someone@example.com', ...HOSTILE]) {
      assert.equal(
        buildBody({
          installId: bad,
          events: [event(START)],
          about: ABOUT,
          env: 'prod',
          now: START,
        }),
        null,
      );
    }
  });

  test('a fact about the install that is not as expected is left out', () => {
    for (const text of HOSTILE) {
      const body = buildBody({
        installId: ID,
        events: [event(START)],
        about: {
          properties: {
            app_version: text,
            macos: text,
            locale: text,
            arch: text,
            user_name: text,
            [text]: 'x',
          },
          country: text,
          osVersion: text,
          language: text,
        },
        env: 'prod',
        now: START,
      });
      assert.ok(body);
      assert.deepEqual(body.user_properties, {});
      assert.equal(body.user_location, undefined);
      assert.deepEqual(body.device, {
        category: 'desktop',
        operating_system: 'macOS',
      });
      assert.equal(JSON.stringify(body).includes(text), false);
    }
    // Close to right is not right.
    const near = buildBody({
      installId: ID,
      events: [event(START)],
      about: {
        country: 'gb',
        osVersion: '15.1 (24B83)',
        language: 'en_GB',
        properties: null,
      },
      env: 'prod',
      now: START,
    });
    assert.equal(near?.user_location, undefined);
    assert.deepEqual(near?.device, {
      category: 'desktop',
      operating_system: 'macOS',
    });
    for (const about of [{}, { country: 3, osVersion: {}, language: [] }]) {
      const body = buildBody({
        installId: ID,
        events: [event(START)],
        about,
        env: 'prod',
        now: START,
      });
      assert.equal(body?.user_location, undefined);
    }
  });

  test('an event that does not pass the check is not in the body', () => {
    for (const text of HOSTILE) {
      const bad = [
        { ...event(START), params: { via: text } },
        { ...event(START), name: text },
        { ...event(START), face: text },
        { ...event(START), params: { via: 'hotkey', file: text } },
        { ...event(START), note: text },
      ] as unknown as QueuedEvent[];
      const input = {
        installId: ID,
        about: ABOUT,
        env: 'prod',
        now: START,
      } as const;
      assert.equal(buildBody({ ...input, events: bad }), null);
      const body = buildBody({ ...input, events: [...bad, event(START)] });
      assert.equal(body?.events.length, 1);
      assert.equal(JSON.stringify(body).includes(text), false);
    }
  });

  test('a body holds 25 events at most', () => {
    const events = Array.from({ length: 40 }, (_, i) => event(START + i));
    const body = buildBody({
      installId: ID,
      events,
      about: ABOUT,
      env: 'prod',
      now: START + 40,
    });
    assert.equal(body?.events.length, BATCH_MAX);
  });

  test('a time is never ahead of now, nor further back than is taken', () => {
    const now = START + 100 * 60 * MINUTE;
    const body = buildBody({
      installId: ID,
      events: [event(START), event(now + 5_000)],
      about: ABOUT,
      env: 'prod',
      now,
    });
    assert.equal(body?.events[0].timestamp_micros, (now - MAX_AGE_MS) * 1000);
    assert.equal(body?.events[1].timestamp_micros, now * 1000);
    assert.equal(body?.timestamp_micros, now * 1000);
  });

  test('the country is the region of a locale, or nothing', () => {
    assert.equal(countryOf('en-GB'), 'GB');
    assert.equal(countryOf('zh-Hant-TW'), 'TW');
    assert.equal(countryOf('en'), null);
    assert.equal(countryOf('es-419'), null);
    assert.equal(countryOf(''), null);
    for (const text of HOSTILE) assert.equal(countryOf(text), null);
  });

  test('the wait after failures doubles from a minute to an hour', () => {
    assert.deepEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 50, 5000].map((n) => retryDelay(n) / MINUTE),
      [1, 2, 4, 8, 16, 32, 60, 60, 60, 60],
    );
    assert.equal(retryDelay(0), MINUTE);
    assert.equal(retryDelay(Number.NaN), MINUTE);
    assert.equal(RETRY_MAX_MS, 60 * MINUTE);
  });
});

describe('when events are sent', () => {
  test('one event goes 60 seconds after it happened, not before', async () => {
    const t = await rig();
    await t.add(1);
    await t.pass(SEND_AFTER_MS - 1);
    assert.equal(t.calls.length, 0);
    await t.pass(1);
    assert.deepEqual(sizes(t.calls), [1]);
    assert.equal(t.queue.size(), 0);
    assert.equal(t.sender.lastSent(), START + SEND_AFTER_MS);
    assert.equal(t.told(), 1);
    assert.equal(t.queue.recent().length, 1);
    assert.equal(t.timers(), 0);
  });

  test('the 60 seconds run from the first event waiting', async () => {
    const t = await rig();
    await t.add(1);
    await t.pass(40_000);
    await t.add(1);
    await t.pass(20_000);
    assert.deepEqual(sizes(t.calls), [2]);
    // The next one starts its own minute.
    await t.add(1);
    await t.pass(SEND_AFTER_MS - 1);
    assert.deepEqual(sizes(t.calls), [2]);
    await t.pass(1);
    assert.deepEqual(sizes(t.calls), [2, 1]);
  });

  test('19 waiting are not sent early; the 20th sends them at once', async () => {
    const t = await rig();
    await t.add(SEND_AT - 1);
    assert.equal(t.calls.length, 0);
    await t.add(1);
    assert.deepEqual(sizes(t.calls), [SEND_AT]);
    assert.equal(t.queue.size(), 0);
    assert.equal(t.timers(), 0);
  });

  test('a request holds 25 at most', async () => {
    const t = await rig();
    await t.add(60);
    // Two full requests at once; the ten left are fewer than 20 and wait.
    assert.deepEqual(sizes(t.calls), [25, 25]);
    assert.equal(t.queue.size(), 10);
    await t.pass(SEND_AFTER_MS);
    assert.deepEqual(sizes(t.calls), [25, 25, 10]);
    assert.equal(t.queue.size(), 0);
  });

  test('what was left from before is sent when the sender is woken', async () => {
    const t = await rig();
    await t.queue.add(event(START - 5 * MINUTE));
    t.sender.wake();
    await t.sender.settled();
    assert.deepEqual(sizes(t.calls), [1]);
  });

  test('the request is a POST of JSON to the address, with nothing else', async () => {
    const t = await rig();
    await t.add(SEND_AT);
    const [call] = t.calls;
    assert.equal(call.url, collectUrl(CONFIG));
    assert.deepEqual(call.headers, { 'content-type': 'application/json' });
    assert.equal(call.body.client_id, ID);
    assert.equal(call.body.user_location?.country_id, 'GB');
    const rest = JSON.stringify([call.headers, call.body]);
    assert.equal(rest.includes('test-secret'), false);
    assert.equal(rest.includes('G-TEST'), false);
  });

  test('events 71 hours old are never sent', async () => {
    const t = await rig();
    await t.add(1);
    // The Mac sleeps through the minute, and for three days after.
    t.sender.stop();
    t.jump(MAX_AGE_MS);
    await t.add(SEND_AT);
    assert.deepEqual(sizes(t.calls), [SEND_AT]);
    for (const sent of t.calls[0].body.events) {
      assert.equal(sent.timestamp_micros, t.now() * 1000);
    }
    assert.equal(t.queue.size(), 0);
    assert.equal(t.queue.recent().length, SEND_AT);
  });

  test('nothing is sent without an install id', async () => {
    const t = await rig({ id: null });
    await t.add(SEND_AT + 5);
    await t.pass(10 * MINUTE);
    assert.equal(t.calls.length, 0);
    assert.equal(t.timers(), 0);
    // Not a valid id either.
    t.setId('someone@example.com');
    t.sender.wake();
    await t.sender.settled();
    assert.equal(t.calls.length, 0);
    t.setId(ID);
    t.sender.wake();
    await t.sender.settled();
    assert.deepEqual(sizes(t.calls), [25]);
  });
});

describe('when sending fails', () => {
  test('it is tried again after 1 minute, doubling to 1 hour', async () => {
    const t = await rig();
    t.answer('throw');
    await t.add(SEND_AT);
    assert.equal(t.calls.length, 1);
    assert.equal(t.queue.size(), SEND_AT);

    let tries = 1;
    for (const minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
      await t.pass(minutes * MINUTE - 1);
      assert.equal(t.calls.length, tries, `too early after ${minutes} min`);
      await t.pass(1);
      tries += 1;
      assert.equal(t.calls.length, tries, `not tried after ${minutes} min`);
    }
    assert.equal(t.queue.size(), SEND_AT);
    assert.equal(t.sender.lastSent(), null);
    assert.equal(t.queue.recent().length, 0);

    // Once one goes through, the wait starts from a minute again.
    t.answer('ok');
    await t.pass(60 * MINUTE);
    assert.equal(t.queue.size(), 0);
    t.answer('throw');
    await t.add(SEND_AT);
    const before = t.calls.length;
    await t.pass(MINUTE);
    assert.equal(t.calls.length, before + 1);
  });

  test('more events during the wait do not cause a try', async () => {
    const t = await rig();
    t.answer('throw');
    await t.add(1);
    await t.pass(SEND_AFTER_MS);
    assert.equal(t.calls.length, 1);
    t.answer('ok');
    await t.add(3 * SEND_AT);
    assert.equal(t.calls.length, 1);
    await t.pass(MINUTE);
    // The eleven left have waited their minute already.
    assert.deepEqual(sizes(t.calls), [1, 25, 25, 11]);
  });

  test('no answer in 10 seconds is a failure, and the events are kept', async () => {
    const t = await rig();
    t.answer('hang');
    const made = t.request();
    await t.add(SEND_AT, false);
    await made;
    await t.pass(TIMEOUT_MS - 1, false);
    assert.equal(t.aborted(), 0);
    await t.pass(1, false);
    await t.sender.settled();
    assert.equal(t.aborted(), 1);
    assert.equal(t.queue.size(), SEND_AT);
    t.answer('ok');
    await t.pass(MINUTE);
    assert.equal(t.queue.size(), 0);
  });

  test('a server in trouble is tried again with the same events', async () => {
    for (const status of [500, 503, 429, 408]) {
      const t = await rig();
      t.answer(status);
      await t.add(SEND_AT);
      assert.equal(t.queue.size(), SEND_AT, String(status));
      t.answer('ok');
      await t.pass(MINUTE);
      assert.deepEqual(sizes(t.calls), [SEND_AT, SEND_AT]);
      assert.equal(t.queue.recent().length, SEND_AT);
    }
  });

  test('events the server refuses are let go, and not listed as sent', async () => {
    const t = await rig();
    t.answer(400);
    await t.add(SEND_AT);
    assert.equal(t.calls.length, 1);
    assert.equal(t.queue.size(), 0);
    assert.equal(t.queue.recent().length, 0);
    assert.equal(t.sender.lastSent(), null);
    // The next ones still wait their turn.
    t.answer('ok');
    await t.add(SEND_AT);
    assert.equal(t.calls.length, 1);
    await t.pass(MINUTE);
    assert.equal(t.calls.length, 2);
  });
});

describe('turning off and shutting down', () => {
  test('an answer that comes after stopping changes nothing', async () => {
    const t = await rig();
    t.answer('hang');
    const made = t.request();
    await t.add(SEND_AT, false);
    await made;

    // As turning sharing off does: stop, then clear.
    t.sender.stop();
    await t.queue.clear();
    await t.sender.settled();

    assert.equal(t.aborted(), 1);
    assert.equal(t.sender.lastSent(), null);
    assert.equal(t.told(), 0);
    assert.deepEqual(t.queue.recent(), []);
    assert.deepEqual(readdirSync(t.dir), []);
    assert.equal(t.timers(), 0);
    await t.pass(2 * 60 * MINUTE);
    assert.equal(t.calls.length, 1);
  });

  test('stopping drops the time that was set, and when events last went', async () => {
    const t = await rig();
    await t.add(SEND_AT);
    assert.equal(t.sender.lastSent(), START);
    await t.add(1);
    assert.equal(t.timers(), 1);
    t.sender.stop();
    assert.equal(t.timers(), 0);
    assert.equal(t.sender.lastSent(), null);
    await t.pass(10 * MINUTE);
    assert.equal(t.calls.length, 1);
  });

  test('shutting down sends what is waiting at once', async () => {
    const t = await rig();
    await t.add(30);
    assert.deepEqual(sizes(t.calls), [25]);
    await t.add(1);
    await t.sender.flush();
    assert.deepEqual(sizes(t.calls), [25, 6]);
    assert.equal(t.queue.size(), 0);
    assert.equal(t.timers(), 0);
  });

  test('shutting down tries once even while waiting to retry', async () => {
    const t = await rig();
    t.answer('throw');
    await t.add(SEND_AT);
    t.answer('ok');
    await t.sender.flush();
    assert.deepEqual(sizes(t.calls), [SEND_AT, SEND_AT]);
    assert.equal(t.queue.size(), 0);
  });

  test('shutting down waits 2 seconds at most, and keeps what did not go', async () => {
    const t = await rig();
    await t.add(3);
    t.answer('hang');
    const made = t.request();
    const flushed = t.sender.flush();
    await made;
    let ended = false;
    void flushed.then(() => {
      ended = true;
    });
    await t.pass(SHUTDOWN_MS - 1, false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ended, false);
    await t.pass(1, false);
    await flushed;
    assert.equal(t.aborted(), 1);
    assert.equal(t.queue.size(), 3);

    const again = createUsageQueue({ dir: t.dir });
    await again.open(t.now());
    assert.equal(again.size(), 3);
  });

  test('nothing is sent after shutting down', async () => {
    const t = await rig();
    await t.sender.flush();
    await t.add(3 * SEND_AT);
    await t.pass(10 * MINUTE);
    assert.equal(t.calls.length, 0);
    assert.equal(t.timers(), 0);
  });

  test('a failure tells the caller nothing', async () => {
    const t = await rig();
    t.answer('throw');
    await t.add(SEND_AT);
    // Nothing was thrown or rejected to get here, and shutting down with
    // the network still gone ends quietly as well.
    await t.sender.flush();
    assert.equal(t.queue.size(), SEND_AT);
  });
});
