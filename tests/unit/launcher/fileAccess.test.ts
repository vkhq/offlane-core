// SPDX-License-Identifier: GPL-3.0-or-later
// Asking for access to files: the view's words, the state machine, and the
// wait for Full Disk Access, with a fake clock and a fake check, so no file
// is read and no time passes.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  CHECK_EVERY_MS,
  checkFileAccessChoice,
  FILE_ACCESS_NOTE,
  FILE_ACCESS_WAITING,
  type FileAccessState,
  fileAccessView,
  FULL_DISK_SETTINGS_URL,
  nextFileAccess,
  WAIT_UP_TO_MS,
} from '../../../shared/launcher/fileAccess';
import type { Effect } from '../../../shared/launcher/effects';
import { FileAccess } from '../../../src/launcher/fileAccess';
import type { Clock } from '../../../src/launcher/scheduler';

/** A clock whose time passes only when told, a second at a time. */
function fakeClock() {
  let now = 1_000_000;
  let timers: { at: number; run: () => void }[] = [];
  const clock: Clock = {
    now: () => now,
    wait: (ms, then) => {
      const timer = { at: now + ms, run: then };
      timers.push(timer);
      return () => {
        timers = timers.filter((one) => one !== timer);
      };
    },
  };
  return {
    clock,
    pending: () => timers.length,
    /** Moves time on by `ms`, running what comes due, and lets the checks
     *  they start finish. */
    async pass(ms: number) {
      const end = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const due = timers[0];
        if (!due || due.at > end) break;
        timers.shift();
        now = due.at;
        due.run();
        for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      }
      now = end;
    },
  };
}

/** A FileAccess with everything it touches faked. `grantedAt` is how many
 *  checks find access off before it is on (never, with Infinity). */
function made({
  grantedAt = Infinity,
  answered = false,
  check,
}: {
  grantedAt?: number;
  answered?: boolean;
  check?: () => Promise<boolean | null>;
} = {}) {
  const time = fakeClock();
  const said: Effect[][] = [];
  const told: unknown[] = [];
  const state = { answered, checks: 0, started: 0 };
  const access = new FileAccess({
    answered: () => state.answered,
    check:
      check ??
      (async () => {
        state.checks += 1;
        return state.checks >= grantedAt;
      }),
    startIndex: async () => {
      state.answered = true;
      state.started += 1;
    },
    effects: (...effects) => void said.push(effects),
    tell: (answer) => void told.push(answer),
    clock: time.clock,
    log: () => {},
  });
  return { access, time, said, told, state };
}

describe('the view that asks for access to files', () => {
  test('says what Offlane keeps, and offers three buttons', () => {
    const view = fileAccessView(false);
    assert.equal(view.title, 'Search Your Files with Offlane');
    assert.match(view.body, /on this Mac only/);
    assert.match(view.body, /Full Disk Access/);
    assert.deepEqual(
      view.buttons.map(({ choice, label, keys }) => [choice, label, keys]),
      [
        ['fullDisk', 'Allow Full Disk Access', ['↵']],
        ['homeOnly', 'Home Folder Only', undefined],
        ['notNow', 'Not Now', ['Esc']],
      ],
    );
    assert.equal(view.note, FILE_ACCESS_NOTE);
    assert.equal(view.waiting, false);
    assert.equal(fileAccessView(true).note, FILE_ACCESS_WAITING);
    assert.equal(fileAccessView(true).waiting, true);
  });

  test('takes only its own three choices', () => {
    for (const choice of ['fullDisk', 'homeOnly', 'notNow']) {
      assert.equal(checkFileAccessChoice(choice), choice);
    }
    for (const bad of [
      'FullDisk',
      'toString',
      '__proto__',
      '',
      null,
      undefined,
      1,
      ['homeOnly'],
      { choice: 'homeOnly' },
    ]) {
      assert.equal(checkFileAccessChoice(bad), null);
    }
  });
});

describe('where asking stands', () => {
  const unasked: FileAccessState = { kind: 'unasked' };
  const answered: FileAccessState = { kind: 'answered' };

  test('Allow Full Disk Access opens Settings and starts waiting', () => {
    const step = nextFileAccess(unasked, {
      type: 'choose',
      choice: 'fullDisk',
      now: 5,
    });
    assert.deepEqual(step.state, { kind: 'waiting', since: 5 });
    assert.deepEqual(step.tasks, ['openSettings', 'startWait']);
    assert.deepEqual(step.answer, { next: 'view', view: fileAccessView(true) });
  });

  test('chosen again while waiting, the three minutes start afresh', () => {
    const step = nextFileAccess(
      { kind: 'waiting', since: 5 },
      { type: 'choose', choice: 'fullDisk', now: 60_000 },
    );
    assert.deepEqual(step.state, { kind: 'waiting', since: 60_000 });
    assert.deepEqual(step.tasks, ['stopWait', 'openSettings', 'startWait']);
  });

  test('Home Folder Only starts the index at once', () => {
    for (const state of [unasked, { kind: 'waiting', since: 0 } as const]) {
      const step = nextFileAccess(state, {
        type: 'choose',
        choice: 'homeOnly',
        now: 0,
      });
      assert.deepEqual(step.state, answered);
      assert.ok(step.tasks.includes('startIndex'));
      assert.ok(!step.tasks.includes('openSettings'));
      assert.deepEqual(step.answer, { next: 'files' });
    }
  });

  test('Not Now goes back, starts nothing, and leaves it unasked', () => {
    const step = nextFileAccess(unasked, {
      type: 'choose',
      choice: 'notNow',
      now: 0,
    });
    assert.deepEqual(step, {
      state: unasked,
      tasks: [],
      answer: { next: 'back' },
    });
    const waiting = nextFileAccess(
      { kind: 'waiting', since: 0 },
      { type: 'choose', choice: 'notNow', now: 1 },
    );
    assert.deepEqual(waiting.tasks, ['stopWait']);
    assert.deepEqual(waiting.state, unasked);
  });

  test('access found while waiting starts the index and brings the launcher back', () => {
    const step = nextFileAccess(
      { kind: 'waiting', since: 0 },
      { type: 'checked', granted: true, now: 5_000 },
    );
    assert.deepEqual(step.state, answered);
    assert.deepEqual(step.tasks, ['stopWait', 'startIndex', 'bringBack']);
    assert.deepEqual(step.answer, { next: 'files' });
  });

  test('access not found keeps waiting, up to three minutes', () => {
    for (const granted of [false, null]) {
      const before = nextFileAccess(
        { kind: 'waiting', since: 0 },
        { type: 'checked', granted, now: WAIT_UP_TO_MS - 1 },
      );
      assert.deepEqual(before.state, { kind: 'waiting', since: 0 });
      assert.deepEqual(before.tasks, []);
      assert.equal(before.answer, null);
      const after = nextFileAccess(
        { kind: 'waiting', since: 0 },
        { type: 'checked', granted, now: WAIT_UP_TO_MS },
      );
      assert.deepEqual(after.state, unasked);
      assert.deepEqual(after.tasks, ['stopWait']);
      assert.deepEqual(after.answer, {
        next: 'view',
        view: fileAccessView(false),
      });
    }
  });

  test('a check that comes when nothing waits changes nothing', () => {
    const step = nextFileAccess(unasked, {
      type: 'checked',
      granted: true,
      now: 0,
    });
    assert.deepEqual(step, { state: unasked, tasks: [], answer: null });
  });

  test('the panel hiding ends the wait', () => {
    const step = nextFileAccess(
      { kind: 'waiting', since: 0 },
      { type: 'hidden' },
    );
    assert.deepEqual(step, {
      state: unasked,
      tasks: ['stopWait'],
      answer: null,
    });
    assert.deepEqual(nextFileAccess(unasked, { type: 'hidden' }).tasks, []);
  });

  test('once answered, nothing asks again', () => {
    for (const choice of ['fullDisk', 'homeOnly', 'notNow'] as const) {
      const step = nextFileAccess(answered, { type: 'choose', choice, now: 0 });
      assert.deepEqual(step, {
        state: answered,
        tasks: [],
        answer: { next: 'files' },
      });
    }
    for (const granted of [true, false, null]) {
      assert.deepEqual(
        nextFileAccess(answered, { type: 'checked', granted, now: 0 }).tasks,
        [],
      );
    }
    assert.deepEqual(nextFileAccess(answered, { type: 'hidden' }).tasks, []);
  });
});

describe('waiting for Full Disk Access', () => {
  test('the view is shown until the person answers', async () => {
    const { access } = made();
    assert.deepEqual(access.view(), fileAccessView(false));
    // Shown again however often the files view opens, until answered.
    assert.deepEqual(access.view(), fileAccessView(false));
  });

  test('is never shown once answered', async () => {
    const { access, said, state } = made({ answered: true });
    assert.equal(access.view(), null);
    // A launcher that sends a button anyway is told to show the files, and
    // nothing is opened or started.
    assert.deepEqual(await access.choose('fullDisk'), { next: 'files' });
    assert.deepEqual(said, []);
    assert.equal(state.started, 0);
    assert.equal(access.waiting, false);
  });

  test('Home Folder Only starts the index and shows the files', async () => {
    const { access, said, state, time } = made();
    assert.deepEqual(await access.choose('homeOnly'), { next: 'files' });
    assert.equal(state.started, 1);
    assert.equal(state.checks, 0);
    assert.deepEqual(said, []);
    assert.equal(access.view(), null);
    assert.equal(time.pending(), 0);
  });

  test('Not Now goes back, and the view shows again next time', async () => {
    const { access, said, state, time } = made();
    assert.deepEqual(await access.choose('notNow'), { next: 'back' });
    assert.equal(state.started, 0);
    assert.deepEqual(said, []);
    assert.equal(time.pending(), 0);
    assert.deepEqual(access.view(), fileAccessView(false));
  });

  test('given at second 5: the index starts, the launcher comes back, and the files show', async () => {
    const { access, said, told, state, time } = made({ grantedAt: 5 });
    const answer = await access.choose('fullDisk');
    assert.deepEqual(answer, { next: 'view', view: fileAccessView(true) });
    assert.deepEqual(access.view(), fileAccessView(true));
    // System Settings opens at Full Disk Access, with the panel kept.
    assert.deepEqual(said, [
      [{ kind: 'keepOpen' }, { kind: 'open', url: FULL_DISK_SETTINGS_URL }],
    ]);
    await time.pass(4 * CHECK_EVERY_MS);
    assert.equal(state.checks, 4);
    assert.equal(state.started, 0);
    assert.deepEqual(told, []);
    await time.pass(CHECK_EVERY_MS);
    assert.equal(state.checks, 5);
    assert.equal(state.started, 1);
    assert.deepEqual(said.at(-1), [{ kind: 'show' }]);
    assert.deepEqual(told, [{ next: 'files' }]);
    assert.equal(access.view(), null);
    // No more checks.
    assert.equal(time.pending(), 0);
    await time.pass(10 * CHECK_EVERY_MS);
    assert.equal(state.checks, 5);
  });

  test('never given: it stops at three minutes, the view stays, and nothing is indexed', async () => {
    const { access, said, told, state, time } = made();
    await access.choose('fullDisk');
    await time.pass(WAIT_UP_TO_MS - CHECK_EVERY_MS);
    assert.equal(access.waiting, true);
    assert.deepEqual(told, []);
    await time.pass(CHECK_EVERY_MS);
    assert.equal(state.checks, WAIT_UP_TO_MS / CHECK_EVERY_MS);
    assert.equal(access.waiting, false);
    assert.deepEqual(told, [{ next: 'view', view: fileAccessView(false) }]);
    assert.equal(state.started, 0);
    assert.equal(state.answered, false);
    // Only Settings was opened: the launcher was never brought back.
    assert.equal(said.length, 1);
    assert.equal(time.pending(), 0);
    await time.pass(60 * CHECK_EVERY_MS);
    assert.equal(state.checks, WAIT_UP_TO_MS / CHECK_EVERY_MS);
    assert.deepEqual(access.view(), fileAccessView(false));
  });

  test('the launcher closed during the wait: the wait stops', async () => {
    const { access, told, state, time } = made({ grantedAt: 10 });
    await access.choose('fullDisk');
    await time.pass(3 * CHECK_EVERY_MS);
    access.hidden();
    await Promise.resolve();
    assert.equal(access.waiting, false);
    assert.equal(time.pending(), 0);
    await time.pass(30 * CHECK_EVERY_MS);
    assert.equal(state.checks, 3);
    assert.equal(state.started, 0);
    assert.deepEqual(told, []);
    assert.deepEqual(access.view(), fileAccessView(false));
  });

  test('the core stopping ends the wait', async () => {
    const { access, state, time } = made({ grantedAt: 10 });
    await access.choose('fullDisk');
    access.stop();
    await Promise.resolve();
    await time.pass(30 * CHECK_EVERY_MS);
    assert.equal(state.checks, 0);
    assert.equal(state.started, 0);
  });

  test('a check that answers after the panel hid is let go', async () => {
    let finish: (granted: boolean) => void = () => {};
    let asked = 0;
    const { access, told, state, time } = made({
      check: () => {
        asked += 1;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    await access.choose('fullDisk');
    await time.pass(CHECK_EVERY_MS);
    assert.equal(asked, 1);
    access.hidden();
    finish(true);
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    assert.equal(state.started, 0);
    assert.deepEqual(told, []);
    assert.equal(time.pending(), 0);
  });

  test('a check that fails counts as not yet', async () => {
    let asked = 0;
    const { access, state, time } = made({
      check: async () => {
        asked += 1;
        if (asked < 3) throw new Error('EIO');
        return true;
      },
    });
    await access.choose('fullDisk');
    await time.pass(2 * CHECK_EVERY_MS);
    assert.equal(state.started, 0);
    assert.equal(access.waiting, true);
    await time.pass(CHECK_EVERY_MS);
    assert.equal(state.started, 1);
  });

  test('Home Folder Only while waiting ends the wait', async () => {
    const { access, state, time } = made();
    await access.choose('fullDisk');
    await time.pass(2 * CHECK_EVERY_MS);
    assert.deepEqual(await access.choose('homeOnly'), { next: 'files' });
    assert.equal(time.pending(), 0);
    assert.equal(state.started, 1);
    await time.pass(10 * CHECK_EVERY_MS);
    assert.equal(state.checks, 2);
  });

  test('an index that can’t start still answers, and the files view says why', async () => {
    const time = fakeClock();
    const logged: string[] = [];
    let answered = false;
    const access = new FileAccess({
      answered: () => answered,
      check: async () => true,
      startIndex: async () => {
        answered = true;
        throw new Error('disk full');
      },
      effects: () => {},
      tell: () => {},
      clock: time.clock,
      log: (message) => void logged.push(message),
    });
    assert.deepEqual(await access.choose('homeOnly'), { next: 'files' });
    assert.equal(logged.length, 1);
  });
});
