// SPDX-License-Identifier: GPL-3.0-or-later
// The watch for a face: with no app or launcher connected for the grace, the
// app is started in the background; an app or launcher connected, or
// something else already starting the app, puts it off; it starts the app at
// most three times in ten minutes and then stops trying, saying why; and it
// never starts one while the core stops, nor where it may not.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { Principal } from '../../../shared/core/principal';
import {
  FACE_GRACE_MS,
  FaceWatch,
  type FaceWatchDeps,
  isFace,
  START_WAIT_MS,
  START_WINDOW_MS,
  STARTS_MAX,
} from '../../../src/lifecycle/faces';

const settle = () => new Promise((resolve) => setImmediate(resolve));

const app: Principal = { kind: 'app' };
const launcher: Principal = { kind: 'launcher' };
const grant: Principal = { kind: 'grant', grant: 'grt_1', name: 'Claude' };

function watched(more: Partial<FaceWatchDeps> = {}) {
  let now = 1_000_000;
  let clients: Principal[] = [];
  let stopping = false;
  let busy = false;
  let fails = false;
  let look: (() => void) | null = null;
  const started: number[] = [];
  const logged: string[] = [];
  const watch = new FaceWatch({
    clients: () => clients,
    startApp: async () => {
      started.push(now);
      if (fails) throw new Error('Opening Offlane failed (1).');
    },
    mayStart: true,
    stopping: () => stopping,
    busy: () => busy,
    now: () => now,
    log: (line) => void logged.push(line),
    clock: {
      setInterval: (fn) => {
        look = fn;
        return 1;
      },
      clearInterval: () => {
        look = null;
      },
    },
    ...more,
  });
  return {
    watch,
    started,
    logged,
    watching: () => look !== null,
    /** Moves the clock on and looks, letting a start settle. */
    async after(ms: number) {
      now += ms;
      look?.();
      await settle();
    },
    setClients: (list: Principal[]) => (clients = list),
    setStopping: (value: boolean) => (stopping = value),
    setBusy: (value: boolean) => (busy = value),
    setFails: (value: boolean) => (fails = value),
  };
}

describe('the watch for a face', () => {
  test('counts the app and a launcher, never an AI app', () => {
    assert.equal(isFace(app), true);
    assert.equal(isFace(launcher), true);
    assert.equal(isFace(grant), false);
  });

  test('starts the app once no face has been connected for the grace', async () => {
    const w = watched();
    w.watch.start();
    assert.equal(w.watching(), true);
    await w.after(FACE_GRACE_MS - 1);
    assert.equal(w.started.length, 0);
    await w.after(1);
    assert.equal(w.started.length, 1);
    assert.ok(w.logged.some((line) => line.includes('starting the app')));
  });

  test('an AI app connected is no face: the app is still started', async () => {
    const w = watched();
    w.setClients([grant]);
    w.watch.start();
    await w.after(FACE_GRACE_MS);
    assert.equal(w.started.length, 1);
  });

  test('the app or a launcher connected puts it off, and the grace starts again once it goes', async () => {
    for (const face of [app, launcher]) {
      const w = watched();
      w.watch.start();
      await w.after(FACE_GRACE_MS - 1000);
      w.setClients([face]);
      await w.after(60 * 60_000);
      assert.equal(w.started.length, 0);
      // It went, as a crash would take it.
      w.setClients([]);
      await w.after(1000);
      await w.after(FACE_GRACE_MS - 1000);
      assert.equal(w.started.length, 0);
      await w.after(1000);
      assert.equal(w.started.length, 1);
    }
  });

  test('waits while something else starts the app, then gives it the grace', async () => {
    const w = watched();
    w.setBusy(true);
    w.watch.start();
    await w.after(60_000);
    assert.equal(w.started.length, 0);
    w.setBusy(false);
    await w.after(FACE_GRACE_MS - 1);
    assert.equal(w.started.length, 0);
    await w.after(1);
    assert.equal(w.started.length, 1);
  });

  test('gives an app it started time to connect before starting another', async () => {
    const w = watched();
    w.watch.start();
    await w.after(FACE_GRACE_MS);
    assert.equal(w.started.length, 1);
    await w.after(START_WAIT_MS - 1);
    assert.equal(w.started.length, 1);
    await w.after(1);
    assert.equal(w.started.length, 2);
  });

  test('starts the app at most three times in ten minutes, then stops trying and says why', async () => {
    const w = watched();
    w.watch.start();
    await w.after(FACE_GRACE_MS);
    for (let i = 1; i < STARTS_MAX; i += 1) await w.after(START_WAIT_MS);
    assert.equal(w.started.length, STARTS_MAX);
    assert.equal(w.watch.gaveUp, false);
    await w.after(START_WAIT_MS);
    assert.equal(w.started.length, STARTS_MAX);
    assert.equal(w.watch.gaveUp, true);
    assert.equal(w.watching(), false);
    assert.ok(
      w.logged.some((line) => line.includes('won’t be started again')),
      w.logged.join('\n'),
    );
    // Long after, still nothing.
    await w.after(START_WINDOW_MS * 6);
    assert.equal(w.started.length, STARTS_MAX);
  });

  /** Starts the app as often as it may and lets the watch give up. */
  async function giveUp(w: ReturnType<typeof watched>) {
    w.watch.start();
    await w.after(FACE_GRACE_MS);
    for (let i = 0; i < STARTS_MAX; i += 1) await w.after(START_WAIT_MS);
    assert.equal(w.watch.gaveUp, true);
  }

  test('giving up, it says what may have kept the app away', async () => {
    const w = watched({
      explain: () =>
        '12 connection(s) were turned away, the last as unknown-code.',
    });
    await giveUp(w);
    assert.equal(
      w.logged.at(-1),
      'No app or launcher connected after starting the app 3 times in 10 minutes; it won’t be started again by this core. 12 connection(s) were turned away, the last as unknown-code.',
    );
  });

  test('Offlane updated beneath it, the core ends to start again instead of giving up', async () => {
    const w = watched({ updated: () => true });
    await giveUp(w);
    assert.equal(w.watching(), false);
    assert.equal(
      w.logged.at(-1),
      'No app or launcher connected after starting the app 3 times in 10 minutes; Offlane was updated, so this core ends to start again from the new version.',
    );
  });

  test('a question that throws as it gives up doesn’t keep it from saying so', async () => {
    const w = watched({
      updated: () => {
        throw new Error('no bundle');
      },
      explain: () => {
        throw new Error('no count');
      },
    });
    await giveUp(w);
    assert.ok(
      w.logged.at(-1)?.endsWith('it won’t be started again by this core.'),
    );
  });

  test('starts spread over more than ten minutes are not capped', async () => {
    const w = watched();
    w.watch.start();
    await w.after(FACE_GRACE_MS);
    for (let i = 1; i < STARTS_MAX * 3; i += 1) {
      // The app came, and went again later.
      w.setClients([app]);
      await w.after(START_WINDOW_MS / 2);
      w.setClients([]);
      await w.after(1);
      await w.after(FACE_GRACE_MS);
    }
    assert.equal(w.started.length, STARTS_MAX * 3);
    assert.equal(w.watch.gaveUp, false);
  });

  test('a start that fails is said, and counts toward the cap', async () => {
    const w = watched();
    w.setFails(true);
    w.watch.start();
    await w.after(FACE_GRACE_MS);
    assert.ok(w.logged.some((line) => line.includes('couldn’t be started')));
    for (let i = 0; i < STARTS_MAX; i += 1) await w.after(START_WAIT_MS);
    assert.equal(w.started.length, STARTS_MAX);
    assert.equal(w.watch.gaveUp, true);
  });

  test('a start that throws at once is caught too', async () => {
    const w = watched({
      startApp: () => {
        throw new Error('no app');
      },
    });
    w.watch.start();
    await w.after(FACE_GRACE_MS);
    assert.ok(w.logged.some((line) => line.includes('no app')));
  });

  test('never starts the app while the core stops, or once stopped', async () => {
    const w = watched();
    w.watch.start();
    w.setStopping(true);
    await w.after(60 * 60_000);
    assert.equal(w.started.length, 0);
    assert.equal(w.watching(), false);

    const other = watched();
    other.watch.start();
    other.watch.stop();
    assert.equal(other.watching(), false);
    other.watch.look();
    await other.after(60 * 60_000);
    assert.equal(other.started.length, 0);
    // Not started again once stopped.
    other.watch.start();
    assert.equal(other.watching(), false);
  });

  test('never starts the app where it may not: the tests’ hidden mode, or a checkout', async () => {
    const w = watched({ mayStart: false });
    w.watch.start();
    assert.equal(w.watching(), false);
    w.watch.look();
    await w.after(60 * 60_000);
    assert.equal(w.started.length, 0);
  });
});
