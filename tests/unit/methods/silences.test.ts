// SPDX-License-Identifier: GPL-3.0-or-later
// Where Cut Silences would cut, for its page: worked out as a run works it
// out, a file's loudness read once and shared, a read nobody waits for
// stopped, and never for an AI app, a launcher or a path.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addSilenceMethods,
  LoudnessReads,
  type PausesView,
  pausesView,
  type SilenceMethodsDeps,
} from '../../../src/methods/silences';
import { errorCodes } from '../../../shared/core/errors';
import { MAX_CUTS } from '../../../shared/media/silences';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';
import { SNAP_STEP, type Loudness } from '../../../shared/text/words';

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'pauses-')));
after(() => rmSync(dir, { recursive: true, force: true }));

const context = (
  principal: Principal,
  signal = new AbortController().signal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner:
    principal.kind === 'app' ? localOwner(1) : ownerKey('c1', principal.kind),
  signal,
  audit: () => {},
});

const app = context({ kind: 'app' });

const value = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};
const errorOf = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

const RATE = 1 / SNAP_STEP;

/** Speech for a second, then `pause` seconds of quiet, `times` times,
 *  then a second of speech. */
function talk(times: number, pause: number): Loudness {
  const levels: number[] = [];
  for (let index = 0; index <= times; index++) {
    for (let at = 0; at < RATE; at++) levels.push(0.1 + (at % 7) / 100);
    if (index < times) {
      for (let at = 0; at < pause * RATE; at++) levels.push(0.0005);
    }
  }
  return { rate: RATE, levels: Float32Array.from(levels) };
}

/** Methods over a token, reading loudness through `read`. */
function made(extra: Partial<SilenceMethodsDeps> = {}) {
  const file = path.join(dir, `talk-${randomUUID()}.mp4`);
  writeFileSync(file, 'x');
  const asked: string[] = [];
  const registry = new Registry({ hidden: [dir] });
  addSilenceMethods(registry, {
    fileOfToken: (token) => (token === 'tok' ? file : null),
    queue: { outputsOf: () => [], ownerOf: () => undefined },
    download: () => undefined,
    ffmpeg: () => '/fake/ffmpeg',
    read: async (program, at, options) => {
      asked.push(`${program} ${at} ${options?.track ?? 0}`);
      return talk(3, 1);
    },
    stat: () => ({ size: 1, mtimeMs: 1 }),
    ...extra,
  });
  return { registry, asked, file };
}

const media = { source: 'file', token: 'tok' };

describe('where Cut Silences would cut', () => {
  test('is the pauses shortened to what is left, and how much would go', async () => {
    const { registry, asked, file } = made();
    const view = value<PausesView>(
      await registry.call('media.pauses', app, {
        media,
        shortest: 0.5,
        leave: 0.2,
      }),
    );
    assert.equal(view.length, 7);
    assert.equal(view.pauses, 3);
    assert.equal(view.cuts.length, 3);
    assert.equal(view.limited, false);
    assert.equal(view.noQuiet, false);
    for (const [index, cut] of view.cuts.entries()) {
      const pause = 1 + index * 2;
      assert.ok(cut.start >= pause && cut.end <= pause + 1, String(index));
    }
    assert.ok(Math.abs(view.removed - 2.4) < 0.1, String(view.removed));
    assert.equal(view.removes, 'Removes 2 s');
    assert.deepEqual(asked, [`/fake/ffmpeg ${file} 0`]);
  });

  test('a file is read once, whatever the settings, and again once changed', async () => {
    let changed = 1;
    const { registry, asked } = made({
      stat: () => ({ size: 1, mtimeMs: changed }),
    });
    for (const leave of [0, 0.2, 0.5]) {
      value(
        await registry.call('media.pauses', app, {
          media,
          shortest: 0.5,
          leave,
        }),
      );
    }
    assert.equal(asked.length, 1);
    changed = 2;
    value(
      await registry.call('media.pauses', app, {
        media,
        shortest: 1,
        leave: 0,
      }),
    );
    assert.equal(asked.length, 2);
    value(
      await registry.call('media.pauses', app, {
        media,
        shortest: 1,
        leave: 0,
        track: 1,
      }),
    );
    assert.equal(asked.length, 3);
    assert.match(asked[2], / 1$/);
  });

  test('an AI app or a launcher may not ask, and nothing is read', async () => {
    const { registry, asked } = made();
    for (const caller of [
      context(
        { kind: 'grant', grant: 'g1', name: 'An AI App' },
        undefined,
        new Set(scopes),
      ),
      context({ kind: 'launcher' }, undefined, new Set(scopes)),
    ]) {
      assert.equal(
        errorOf(
          await registry.call('media.pauses', caller, {
            media,
            shortest: 0.5,
            leave: 0.2,
          }),
        ).code,
        errorCodes.forbidden,
      );
    }
    assert.deepEqual(asked, []);
  });

  test('a path, a bad number or a bad track is refused', async () => {
    const { registry, asked } = made();
    for (const params of [
      { media: { source: 'file', path: '/etc/passwd' }, shortest: 1, leave: 0 },
      { media, shortest: Number.NaN, leave: 0 },
      { media, shortest: '1', leave: 0 },
      { media, shortest: 1 },
      { media, shortest: 1, leave: 0, track: -1 },
      { media, shortest: 1, leave: 0, track: 1.5 },
      { media, shortest: 1, leave: 0, track: 256 },
    ]) {
      assert.equal(
        errorOf(await registry.call('media.pauses', app, params)).code,
        errorCodes.badParams,
        JSON.stringify(params),
      );
    }
    const unknown = errorOf(
      await registry.call('media.pauses', app, {
        media: { source: 'file', token: 'nope' },
        shortest: 1,
        leave: 0,
      }),
    );
    assert.equal(unknown.message, 'That file is no longer available.');
    assert.deepEqual(asked, []);
  });

  test('without FFmpeg, or sound, the person is told so', async () => {
    const none = made({ ffmpeg: () => null });
    assert.equal(
      errorOf(
        await none.registry.call('media.pauses', app, {
          media,
          shortest: 1,
          leave: 0,
        }),
      ).message,
      'FFmpeg isn’t installed yet.',
    );
    const silent = made({ read: async () => null });
    assert.equal(
      errorOf(
        await silent.registry.call('media.pauses', app, {
          media,
          shortest: 1,
          leave: 0,
        }),
      ).message,
      'This file has no sound.',
    );
  });

  test('lists the cuts a run makes, at most MAX_CUTS, and says so', () => {
    const view = pausesView(talk(MAX_CUTS + 3, 1), 0.5, 0.2);
    assert.equal(view.cuts.length, MAX_CUTS);
    assert.equal(view.limited, true);
    assert.ok(JSON.stringify(view).length < 1024 * 1024);
  });
});

describe('reads of loudness', () => {
  /** A read that ends only when told, or when stopped. */
  function pending() {
    const started: AbortSignal[] = [];
    let finish: (value: Loudness) => void = () => {};
    const start = (signal: AbortSignal) => {
      started.push(signal);
      return new Promise<Loudness | null>((resolve, reject) => {
        finish = resolve;
        signal.addEventListener('abort', () => reject(new Error('Cancelled')));
      });
    };
    return { started, start, finish: (value: Loudness) => finish(value) };
  }

  test('are shared by callers of the same file', async () => {
    const reads = new LoudnessReads();
    const read = pending();
    const one = reads.get('a', read.start, new AbortController().signal);
    const two = reads.get('a', read.start, new AbortController().signal);
    read.finish(talk(1, 1));
    assert.equal(await one, await two);
    assert.equal(read.started.length, 1);
  });

  test('one caller giving up never stops another’s; the last does', async () => {
    const reads = new LoudnessReads();
    const read = pending();
    const first = new AbortController();
    const second = new AbortController();
    const one = reads.get('a', read.start, first.signal);
    const two = reads.get('a', read.start, second.signal);
    first.abort();
    await assert.rejects(one, /Cancelled/);
    assert.equal(read.started[0].aborted, false);
    second.abort();
    await assert.rejects(two, /Cancelled/);
    assert.equal(read.started[0].aborted, true);
    // Read again when asked again.
    const again = pending();
    const three = reads.get('a', again.start, new AbortController().signal);
    again.finish(talk(1, 1));
    await three;
    assert.equal(again.started.length, 1);
  });

  test('keep only the last files, stopping none that is waited for', async () => {
    const reads = new LoudnessReads();
    const kept = pending();
    const waited = reads.get('a', kept.start, new AbortController().signal);
    for (const key of ['b', 'c', 'd']) {
      const read = pending();
      const got = reads.get(key, read.start, new AbortController().signal);
      read.finish(talk(1, 1));
      await got;
    }
    assert.equal(kept.started[0].aborted, false);
    kept.finish(talk(1, 1));
    await waited;
    // "b" was let go, so it is read again.
    const b = pending();
    const got = reads.get('b', b.start, new AbortController().signal);
    b.finish(talk(1, 1));
    await got;
    assert.equal(b.started.length, 1);
  });

  test('a new read is never let go for being one too many', async () => {
    const reads = new LoudnessReads();
    const all = ['a', 'b', 'c'].map((key) => {
      const read = pending();
      return {
        read,
        got: reads.get(key, read.start, new AbortController().signal),
      };
    });
    for (const { read } of all) assert.equal(read.started[0].aborted, false);
    for (const { read, got } of all) {
      read.finish(talk(1, 1));
      await got;
    }
  });

  test('a failed read isn’t kept, and stopping all stops what is under way', async () => {
    const reads = new LoudnessReads();
    await assert.rejects(
      reads.get(
        'a',
        () => Promise.reject(new Error('FFmpeg failed')),
        new AbortController().signal,
      ),
      /FFmpeg failed/,
    );
    const read = pending();
    const waiting = reads.get('a', read.start, new AbortController().signal);
    assert.equal(read.started.length, 1);
    reads.stopAll();
    assert.equal(read.started[0].aborted, true);
    await assert.rejects(waiting, /Cancelled/);
  });
});
