// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { createUsageService } from '../../../src/usage';
import type { UsageConfig } from '../../../src/usage/config';
import { CONSENT_FILE } from '../../../src/usage/consent';
import { INSTALL_FILE } from '../../../src/usage/install';
import {
  SEND_AFTER_MS,
  type CollectBody,
  type UsageFetch,
} from '../../../src/usage/send';
import type { UsageState } from '../../../shared/usage/api';
import { PAGES, TOOL_IDS } from '../../../shared/usage/catalogue';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'usage-service-')));
after(() => rmSync(root, { recursive: true, force: true }));

const START = 1_800_000_000_000;
const CONFIG: UsageConfig = {
  measurementId: 'G-TEST',
  apiSecret: 'test-secret',
  env: 'prod',
};
const IDS = [
  '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b',
  '7c9e6679-7425-40de-944b-e07fc1f90ae7',
];
const [PAGE, TITLE] = [...PAGES][0];
const TOOL = TOOL_IDS[0];

/** A screen of the main window showing, as the app reports it. */
const pageView = {
  name: 'page_view',
  params: { page_location: PAGE, page_title: TITLE },
};

/** Values that must never be kept or sent, whatever carries them. */
const HOSTILE = [
  '/Users/someone/Documents/tax-2026.pdf',
  '~/Desktop/notes.txt',
  'https://example.com/private?token=abc',
  'someone@example.com',
  'x'.repeat(500),
];

/** Waits for work that touches the disk, which no fake clock moves. */
async function until(done: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 400; tries += 1) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`never happened: ${what}`);
}

/** Lets what was begun settle, where the point is that nothing follows. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 60));

let made = 0;

/** A service over a folder, a clock, timers and a network the test holds. */
function rig(
  options: { config?: UsageConfig | null; dir?: string; ids?: string[] } = {},
) {
  const dir = options.dir ?? path.join(root, String((made += 1)), 'usage');
  const config = options.config === undefined ? CONFIG : options.config;

  let at = START;
  let timers: { due: number; run: () => void }[] = [];
  const calls: { url: string; text: string; body: CollectBody }[] = [];
  let hang = false;
  const waiting: (() => void)[] = [];
  const fetch: UsageFetch = (url, init) => {
    calls.push({
      url,
      text: init.body,
      body: JSON.parse(init.body) as CollectBody,
    });
    if (!hang) return Promise.resolve({ ok: true, status: 204 });
    return new Promise((resolve) => {
      waiting.push(() => resolve({ ok: true, status: 204 }));
    });
  };

  const ids = [...(options.ids ?? IDS)];
  const states: UsageState[] = [];
  const service = createUsageService({
    dir,
    config: async () => config,
    fetch,
    now: () => at,
    timers: {
      set: (run, ms) => {
        const timer = { due: at + ms, run };
        timers.push(timer);
        return timer;
      },
      clear: (handle) => {
        timers = timers.filter((timer) => timer !== handle);
      },
    },
    about: () => ({
      properties: {
        app_version: '1.2.3',
        core_version: '1.6.7',
        macos: '15',
        arch: 'arm64',
        locale: 'en-GB',
      },
      country: 'GB',
      osVersion: '15.1',
      language: 'en-GB',
    }),
    onState: (state) => states.push(state),
    makeId: () => ids.shift() ?? '',
  });

  return {
    dir,
    service,
    calls,
    states,
    /** The state last told, if any was. */
    last: (): UsageState | undefined => states.at(-1),
    files: () => (existsSync(dir) ? readdirSync(dir).sort() : null),
    /** Everything in the folder, as one text to look through. */
    kept: () =>
      (existsSync(dir) ? readdirSync(dir) : [])
        .map((name) => readFileSync(path.join(dir, name), 'utf8'))
        .join('\n'),
    /** Moves the clock on, running what falls due on the way. */
    advance(ms: number) {
      const end = at + ms;
      for (;;) {
        const next = timers
          .filter((timer) => timer.due <= end)
          .sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        timers = timers.filter((timer) => timer !== next);
        at = Math.max(at, next.due);
        next.run();
      }
      at = end;
    },
    hang: (value: boolean) => {
      hang = value;
    },
    /** Answers every request that was left hanging. */
    answer: () => {
      for (const release of waiting.splice(0)) release();
    },
    timers: () => timers.length,
  };
}

/** A folder as a run before left it, with sharing on. */
function folderTurnedOn(id: string | null): string {
  const dir = path.join(root, String((made += 1)), 'usage');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, CONSENT_FILE),
    JSON.stringify({ on: true, asked: true }),
  );
  if (id) writeFileSync(path.join(dir, INSTALL_FILE), JSON.stringify({ id }));
  return dir;
}

describe('sharing usage, before the person says yes', () => {
  test('keeps and sends nothing, and makes no folder', async () => {
    const r = rig();
    await r.service.start();
    assert.deepEqual(await r.service.state(), {
      available: true,
      on: false,
      asked: false,
      queued: 0,
      lastSent: null,
    });
    await r.service.report(pageView, 'app');
    await r.service.record(
      'launcher_shown',
      { via: 'hotkey' },
      { face: 'classic' },
    );
    r.advance(24 * 60 * 60_000);
    await pause();
    assert.equal(r.calls.length, 0);
    assert.equal(r.timers(), 0);
    assert.equal(r.files(), null);
    assert.equal((await r.service.state()).queued, 0);
    assert.deepEqual(await r.service.recent(), []);
  });

  test('“Not Now” keeps only the answer, and still sends nothing', async () => {
    const r = rig();
    const state = await r.service.asked();
    assert.equal(state.asked, true);
    assert.equal(state.on, false);
    assert.deepEqual(r.files(), [CONSENT_FILE]);
    await r.service.report(pageView, 'app');
    r.advance(SEND_AFTER_MS * 10);
    await pause();
    assert.equal(r.calls.length, 0);
    assert.deepEqual(r.files(), [CONSENT_FILE]);
  });
});

describe('sharing usage, in a build with nowhere to send to', () => {
  test('can’t be turned on, and keeps and sends nothing', async () => {
    const r = rig({ config: null });
    const state = await r.service.set(true);
    assert.deepEqual(state, {
      available: false,
      on: false,
      asked: false,
      queued: 0,
      lastSent: null,
    });
    await r.service.report(pageView, 'app');
    await r.service.record(
      'launcher_shown',
      { via: 'hotkey' },
      { face: 'native' },
    );
    r.advance(24 * 60 * 60_000);
    await pause();
    assert.equal(r.calls.length, 0);
    assert.equal(r.files(), null);
  });

  test('keeps nothing new even where a yes was left by another build', async () => {
    const dir = folderTurnedOn(IDS[0]);
    const r = rig({ config: null, dir });
    await r.service.start();
    const state = await r.service.state();
    assert.equal(state.available, false);
    assert.equal(state.on, true);
    await r.service.report(pageView, 'app');
    r.advance(24 * 60 * 60_000);
    await pause();
    assert.equal(r.calls.length, 0);
    assert.deepEqual(r.files(), [CONSENT_FILE, INSTALL_FILE]);
    // And it can still be turned off, which deletes the id.
    assert.equal((await r.service.set(false)).on, false);
    assert.deepEqual(r.files(), [CONSENT_FILE]);
  });
});

describe('sharing usage, turned on', () => {
  test('makes an id, says so once, and sends after a minute', async () => {
    const r = rig();
    const state = await r.service.set(true);
    assert.equal(state.on, true);
    assert.equal(state.asked, true);
    assert.equal(state.queued, 1);
    // A second yes is the first one still: no new id, no second event.
    assert.equal((await r.service.set(true)).queued, 1);
    assert.equal(r.calls.length, 0);

    await r.service.report(pageView, 'app');
    r.advance(SEND_AFTER_MS);
    await until(() => r.calls.length === 1, 'a request');
    const [call] = r.calls;
    assert.equal(call.body.client_id, IDS[0]);
    assert.deepEqual(
      call.body.events.map((event) => [event.name, event.params.face]),
      [
        ['usage_on', 'core'],
        ['page_view', 'window'],
      ],
    );
    // The address holds the id and the secret, and the body neither.
    assert.match(call.url, /measurement_id=G-TEST/);
    assert.match(call.url, /api_secret=test-secret/);
    assert.doesNotMatch(call.text, /G-TEST|test-secret/);

    await until(() => r.last()?.queued === 0, 'the state after sending');
    const after = await r.service.state();
    assert.equal(after.lastSent, START + SEND_AFTER_MS);
    assert.deepEqual(
      (await r.service.recent()).map((event) => event.name),
      ['usage_on', 'page_view'],
    );
  });

  test('tells the state each time it changes, and not when it doesn’t', async () => {
    const r = rig();
    await r.service.start();
    assert.deepEqual(r.states, []);
    await r.service.asked();
    await r.service.asked();
    assert.deepEqual(
      r.states.map(({ on, asked, queued }) => ({ on, asked, queued })),
      [{ on: false, asked: true, queued: 0 }],
    );
    await r.service.set(true);
    assert.deepEqual(r.last(), {
      available: true,
      on: true,
      asked: true,
      queued: 1,
      lastSent: null,
    });
    const told = r.states.length;
    // Dropped, so nothing changed and nothing is told.
    await r.service.report({ name: 'no_such_event' }, 'app');
    assert.equal(r.states.length, told);
    await r.service.report(pageView, 'app');
    assert.equal(r.last()?.queued, 2);
    await r.service.set(false);
    assert.deepEqual(r.last(), {
      available: true,
      on: false,
      asked: true,
      queued: 0,
      lastSent: null,
    });
  });

  test('takes from a client only what the main window alone sees', async () => {
    const r = rig();
    await r.service.set(true);
    const refused: [unknown, 'app' | 'launcher' | 'grant'][] = [
      // The core's own events, which no client may report.
      [{ name: 'usage_on' }, 'app'],
      [{ name: 'core_started', params: { start: 'login' } }, 'app'],
      [{ name: 'launcher_shown', params: { via: 'hotkey' } }, 'app'],
      [
        {
          name: 'tool_run',
          params: {
            tool_id: TOOL,
            source: 'window',
            outcome: 'done',
            duration: '<1s',
          },
        },
        'app',
      ],
      // The window's events from anyone but the app.
      [pageView, 'launcher'],
      [pageView, 'grant'],
      [{ name: 'launcher_shown', params: { via: 'hotkey' } }, 'launcher'],
      // Not events at all.
      [null, 'app'],
      ['page_view', 'app'],
      [[pageView], 'app'],
      [{ name: 'no_such_event' }, 'app'],
      [{ ...pageView, face: 'core' }, 'app'],
    ];
    for (const [raw, by] of refused) await r.service.report(raw, by);
    assert.equal((await r.service.state()).queued, 1);

    await r.service.report(pageView, 'app');
    await r.service.report(
      { name: 'tool_opened', params: { tool_id: TOOL, via: 'home' } },
      'app',
    );
    assert.equal((await r.service.state()).queued, 3);
  });

  test('drops anything personal, from a client and from the core', async () => {
    const r = rig();
    await r.service.set(true);
    for (const value of HOSTILE) {
      const tries: unknown[] = [
        { name: value },
        {
          name: 'page_view',
          params: { page_location: value, page_title: TITLE },
        },
        {
          name: 'page_view',
          params: { page_location: PAGE, page_title: value },
        },
        { name: 'tool_opened', params: { tool_id: value, via: 'home' } },
        { name: 'tool_opened', params: { tool_id: TOOL, via: value } },
        {
          name: 'tool_opened',
          params: { tool_id: TOOL, via: 'home', file: value },
        },
        {
          name: 'tool_opened',
          params: { tool_id: TOOL, via: 'home' },
          note: value,
        },
        { name: 'window_shown', params: { via: 'dock', [value]: 'dock' } },
      ];
      for (const raw of tries) await r.service.report(raw, 'app');
      await r.service.record(
        'launcher_shown',
        { via: value as 'hotkey' },
        { face: 'classic' },
      );
      await r.service.record(
        'launcher_item_run',
        { item_kind: 'file', item_id: value },
        { face: 'native' },
      );
    }
    assert.equal((await r.service.state()).queued, 1);
    // A setting's value off its list is counted, but never as itself.
    await r.service.report(
      {
        name: 'setting_changed',
        params: { setting: 'launcher_show_on', value: HOSTILE[0] },
      },
      'app',
    );
    assert.equal((await r.service.state()).queued, 2);

    r.advance(SEND_AFTER_MS);
    await until(() => r.calls.length === 1, 'a request');
    await until(() => r.last()?.queued === 0, 'the state after sending');
    const everything = [
      ...r.calls.map((call) => call.url + call.text),
      r.kept(),
      JSON.stringify(await r.service.recent()),
      JSON.stringify(r.states),
    ].join('\n');
    for (const value of HOSTILE) {
      assert.equal(everything.includes(value), false, value);
    }
    assert.deepEqual(
      r.calls[0].body.events.map((event) => event.params.value),
      [undefined, 'changed'],
    );
  });

  test('says which launcher is used once the app has said', async () => {
    const r = rig();
    await r.service.set(true);
    await r.service.report(
      {
        name: 'desktop_loaded',
        params: { start: 'user', launcher_kind: 'native' },
      },
      'app',
    );
    r.advance(SEND_AFTER_MS);
    await until(() => r.calls.length === 1, 'a request');
    assert.deepEqual(r.calls[0].body.user_properties.launcher_kind, {
      value: 'native',
    });
  });

  test('counts time in view from the window’s focus, until its connection goes', async () => {
    const r = rig();
    await r.service.set(true);
    r.service.focus(true, 'c1');
    r.advance(5_000);
    // Another connection's window losing focus says nothing of this one.
    r.service.focus(false, 'c2');
    r.advance(5_000);
    await r.service.report(pageView, 'app');
    r.service.forgetConnection('c2');
    r.advance(2_000);
    r.service.forgetConnection('c1');
    r.advance(20_000);
    await r.service.report(pageView, 'app');
    r.advance(SEND_AFTER_MS);
    await until(() => r.calls.length === 1, 'a request');
    assert.deepEqual(
      r.calls[0].body.events.map((event) => event.params.engagement_time_msec),
      [1, 10_000, 2_000],
    );
  });

  test('sends what is waiting when the core stops, and takes nothing after', async () => {
    const r = rig();
    await r.service.set(true);
    await r.service.shutdown();
    assert.equal(r.calls.length, 1);
    await r.service.report(pageView, 'app');
    assert.equal((await r.service.state()).queued, 0);
    r.advance(SEND_AFTER_MS * 10);
    await pause();
    assert.equal(r.calls.length, 1);
  });

  test('picks up at the next start what didn’t go before', async () => {
    const first = rig();
    await first.service.set(true);
    await first.service.report(pageView, 'app');
    await until(
      () => first.kept().includes('page_view'),
      'the event kept on disk',
    );

    const second = rig({ dir: first.dir });
    await second.service.start();
    const state = await second.service.state();
    assert.equal(state.on, true);
    assert.equal(state.queued, 2);
    second.advance(SEND_AFTER_MS);
    await until(() => second.calls.length === 1, 'a request');
    assert.equal(second.calls[0].body.client_id, IDS[0]);
    assert.equal(second.calls[0].body.events.length, 2);
  });
});

describe('sharing usage, turned off again', () => {
  test('leaves only the answer, and nothing waiting is sent', async () => {
    const r = rig();
    await r.service.set(true);
    await r.service.report(pageView, 'app');
    assert.ok(r.files()?.includes(INSTALL_FILE));

    const state = await r.service.set(false);
    assert.deepEqual(state, {
      available: true,
      on: false,
      asked: true,
      queued: 0,
      lastSent: null,
    });
    assert.deepEqual(r.files(), [CONSENT_FILE]);
    assert.deepEqual(JSON.parse(r.kept()), { on: false, asked: true });
    assert.deepEqual(await r.service.recent(), []);

    await r.service.report(pageView, 'app');
    r.advance(24 * 60 * 60_000);
    await pause();
    assert.equal(r.calls.length, 0);
    assert.equal(r.timers(), 0);
    assert.deepEqual(r.files(), [CONSENT_FILE]);
  });

  test('forgets the list of what was sent', async () => {
    const r = rig();
    await r.service.set(true);
    r.advance(SEND_AFTER_MS);
    await until(() => r.last()?.queued === 0, 'the state after sending');
    assert.equal((await r.service.recent()).length, 1);
    await r.service.set(false);
    assert.deepEqual(await r.service.recent(), []);
    assert.equal((await r.service.state()).lastSent, null);
    assert.deepEqual(r.files(), [CONSENT_FILE]);
  });

  test('keeps nothing that was reported while it was being turned off', async () => {
    const r = rig();
    await r.service.set(true);
    const before = r.service.report(pageView, 'app');
    const off = r.service.set(false);
    const during = r.service.report(pageView, 'app');
    const core = r.service.record(
      'launcher_shown',
      { via: 'hotkey' },
      { face: 'classic' },
    );
    await Promise.all([before, off, during, core]);
    await pause();
    assert.equal((await r.service.state()).queued, 0);
    assert.deepEqual(r.files(), [CONSENT_FILE]);
    r.advance(24 * 60 * 60_000);
    await pause();
    assert.equal(r.calls.length, 0);
  });

  test('takes nothing from the answer to a request that was under way', async () => {
    const r = rig();
    r.hang(true);
    await r.service.set(true);
    r.advance(SEND_AFTER_MS);
    await until(() => r.calls.length === 1, 'a request');
    await r.service.set(false);
    r.answer();
    await pause();
    assert.deepEqual(r.files(), [CONSENT_FILE]);
    const state = await r.service.state();
    assert.equal(state.lastSent, null);
    assert.equal(state.queued, 0);
    assert.deepEqual(await r.service.recent(), []);
  });

  test('starts as a stranger when turned on again', async () => {
    const r = rig();
    await r.service.set(true);
    await r.service.set(false);
    await r.service.set(true);
    r.advance(SEND_AFTER_MS);
    await until(() => r.calls.length === 1, 'a request');
    assert.equal(r.calls[0].body.client_id, IDS[1]);
    assert.equal(r.calls[0].text.includes(IDS[0]), false);
    assert.deepEqual(
      r.calls[0].body.events.map((event) => event.name),
      ['usage_on'],
    );
  });

  test('is off at the next start, with what a crash left deleted', async () => {
    const dir = path.join(root, String((made += 1)), 'usage');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, CONSENT_FILE),
      JSON.stringify({ on: false, asked: true }),
    );
    writeFileSync(path.join(dir, INSTALL_FILE), JSON.stringify({ id: IDS[0] }));
    writeFileSync(path.join(dir, 'queue.jsonl'), 'left behind\n');
    const r = rig({ dir });
    await r.service.start();
    assert.equal((await r.service.state()).on, false);
    assert.deepEqual(r.files(), [CONSENT_FILE]);
  });

  test('a yes with no id is a no, not a new id', async () => {
    const r = rig({ dir: folderTurnedOn(null) });
    await r.service.start();
    const state = await r.service.state();
    assert.equal(state.on, false);
    assert.equal(state.asked, true);
    assert.deepEqual(r.files(), [CONSENT_FILE]);
    await r.service.report(pageView, 'app');
    r.advance(24 * 60 * 60_000);
    await pause();
    assert.equal(r.calls.length, 0);
  });

  test('a failure to turn it on leaves it off, and says nothing of where', async () => {
    const r = rig({ ids: ['not an id'] });
    await assert.rejects(r.service.set(true), (error: Error) => {
      assert.equal(error.message, 'Couldn’t turn sharing on.');
      return true;
    });
    const state = await r.service.state();
    assert.equal(state.on, false);
    assert.equal(state.queued, 0);
    assert.equal(r.files()?.includes(INSTALL_FILE) ?? false, false);
  });
});

describe('Erase All', () => {
  test('removes the folder, the answer with it, and stops sending', async () => {
    const r = rig();
    await r.service.set(true);
    await r.service.report(pageView, 'app');
    await r.service.erase();
    assert.equal(r.files(), null);
    assert.deepEqual(await r.service.state(), {
      available: true,
      on: false,
      asked: false,
      queued: 0,
      lastSent: null,
    });
    await r.service.report(pageView, 'app');
    r.advance(24 * 60 * 60_000);
    await pause();
    assert.equal(r.calls.length, 0);
    assert.equal(r.files(), null);
  });
});
