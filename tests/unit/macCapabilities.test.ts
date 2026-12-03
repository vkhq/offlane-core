// What main keeps of what this Mac can do: checked as it comes from the
// helper, asked again when old, and never left "checking" for ever.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkCapabilities,
  MacCapabilities,
  RECHECK_GAP_MS,
  SETTINGS_URLS,
  STALE_AFTER_MS,
} from '../../main/helper/capabilities';
import type { Capabilities } from '../../shared/helper/protocol';
import type { MacState } from '../../shared/helper/reasons';

const answer: Capabilities = {
  macos: '26.4',
  text: { available: true, languages: ['en-US', 'fr-FR'] },
  subject: { available: true },
  speech: { available: true, languages: ['en-US'], installed: ['en-US'] },
  translation: { available: true, languages: ['en', 'fr'] },
  model: { availability: 'not-enabled', contextSize: null },
};

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('the Mac’s answer, as main keeps it', () => {
  test('a good one is kept as it is', () => {
    assert.deepEqual(checkCapabilities(structuredClone(answer)), answer);
  });

  test('anything else is refused', () => {
    const broken: ((c: Record<string, unknown>) => void)[] = [
      (c) => (c.macos = 27),
      (c) => (c.macos = '27; rm -rf'),
      (c) => delete c.speech,
      (c) => (c.text = { available: 'yes', languages: [] }),
      (c) => (c.text = { available: true, languages: ['en', 4] }),
      (c) => (c.text = { available: true, languages: ['<b>en</b>'] }),
      (c) => (c.translation = { available: true, languages: 'en' }),
      (c) =>
        (c.speech = {
          available: true,
          languages: Array(501).fill('en'),
          installed: [],
        }),
      (c) => (c.model = { availability: 'maybe', contextSize: null }),
      (c) => (c.model = { availability: 'available', contextSize: -1 }),
      (c) => (c.model = { availability: 'available', contextSize: 1.5 }),
    ];
    for (const breakIt of broken) {
      const value = structuredClone(answer) as unknown as Record<
        string,
        unknown
      >;
      breakIt(value);
      assert.equal(checkCapabilities(value), null, JSON.stringify(value));
    }
    for (const value of [null, undefined, 'x', [], 3]) {
      assert.equal(checkCapabilities(value), null);
    }
  });

  test('a language counts as downloaded only if it is one it can do', () => {
    const kept = checkCapabilities({
      ...answer,
      speech: { available: true, languages: ['en-US'], installed: ['fr-FR'] },
    });
    assert.deepEqual(kept?.speech.installed, []);
  });
});

describe('asking the Mac', () => {
  test('with no helper to ask, it is unknown at once', () => {
    const changes: MacState[] = [];
    const mac = new MacCapabilities({
      ask: null,
      onChange: (state) => changes.push(state),
    });
    assert.equal(mac.current().status, 'checking');
    mac.refresh();
    assert.deepEqual(mac.current(), { status: 'unknown' });
    assert.deepEqual(changes, [{ status: 'unknown' }]);
  });

  test('an answer is known once it comes', async () => {
    const mac = new MacCapabilities({ ask: async () => answer });
    mac.refresh();
    assert.equal(mac.current().status, 'checking');
    await tick();
    assert.deepEqual(mac.current(), {
      status: 'known',
      capabilities: answer,
    });
  });

  test('a failure, a bad answer or none in time leaves it unknown', async () => {
    let stopped = false;
    for (const ask of [
      () => Promise.reject(new Error('crashed')),
      () => Promise.resolve({ macos: 'nope' }),
      // Never answers: the time limit ends it, and tells the ask to stop.
      (signal: AbortSignal) =>
        new Promise<never>(() => {
          signal.addEventListener('abort', () => {
            stopped = true;
          });
        }),
    ]) {
      const mac = new MacCapabilities({ ask, timeoutMs: 20 });
      mac.refresh();
      for (let i = 0; i < 100 && mac.current().status === 'checking'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.deepEqual(mac.current(), { status: 'unknown' });
    }
    assert.ok(stopped);
  });

  test('asked once at a time; an answer overtaken is dropped', async () => {
    let asks = 0;
    const answers: ((value: unknown) => void)[] = [];
    const mac = new MacCapabilities({
      ask: () => {
        asks++;
        return new Promise((resolve) => answers.push(resolve));
      },
    });
    mac.refresh();
    mac.refresh();
    mac.refreshIfStale();
    assert.equal(asks, 1);
    answers[0](answer);
    await tick();
    assert.equal(mac.current().status, 'known');
  });

  test('coming back after a while asks again, keeping what was known meanwhile', async () => {
    let now = 1_000;
    let macos = '26.4';
    let asks = 0;
    const changes: string[] = [];
    const mac = new MacCapabilities({
      ask: async () => {
        asks++;
        return { ...answer, macos };
      },
      now: () => now,
      onChange: (state) => changes.push(state.status),
    });
    mac.refreshIfStale();
    await tick();
    assert.equal(asks, 1);
    now += STALE_AFTER_MS - 1;
    mac.refreshIfStale();
    assert.equal(asks, 1);
    now += 1;
    macos = '27.0';
    mac.refreshIfStale();
    // Still shown as known while it is asked again: no flicker.
    assert.equal(mac.current().status, 'known');
    await tick();
    assert.equal(asks, 2);
    const state = mac.current();
    assert.equal(state.status === 'known' && state.capabilities.macos, '27.0');
    assert.deepEqual(changes, ['checking', 'known', 'known']);
  });

  test('Try Again after unknown says it is checking until it hears', async () => {
    let fail = true;
    const mac = new MacCapabilities({
      ask: async () => {
        if (fail) throw new Error('no');
        return answer;
      },
    });
    mac.refresh();
    await tick();
    assert.equal(mac.current().status, 'unknown');
    fail = false;
    mac.refresh();
    assert.equal(mac.current().status, 'checking');
    await tick();
    assert.equal(mac.current().status, 'known');
  });
});

describe('Try Again from a page', () => {
  test('asks again, but not over and over', async () => {
    let now = 0;
    let asks = 0;
    const mac = new MacCapabilities({
      ask: async () => {
        asks++;
        throw new Error('no');
      },
      now: () => now,
    });
    mac.recheck();
    await tick();
    assert.equal(asks, 1);
    for (let i = 0; i < 20; i++) mac.recheck();
    await tick();
    assert.equal(asks, 1);
    now += RECHECK_GAP_MS;
    mac.recheck();
    await tick();
    assert.equal(asks, 2);
  });

  test('a listener that throws changes nothing of what is known', async () => {
    const mac = new MacCapabilities({
      ask: async () => answer,
      onChange: () => {
        throw new Error('window gone');
      },
    });
    const logged = console.error;
    let said = 0;
    console.error = () => void said++;
    try {
      mac.refresh();
      await tick();
      await tick();
    } finally {
      console.error = logged;
    }
    // Told of checking, then of the answer: both failed, and were said.
    assert.equal(said, 2);
    assert.equal(mac.current().status, 'known');
  });
});

describe('the settings a reason opens', () => {
  test('are System Settings panes, from a fixed list', () => {
    for (const url of Object.values(SETTINGS_URLS)) {
      assert.match(url, /^x-apple\.systempreferences:com\.apple\.[\w.-]+$/);
    }
  });
});
