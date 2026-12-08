// SPDX-License-Identifier: GPL-3.0-or-later
// Idle App Closer: which chosen apps are due, what keeps one open, and that
// nothing happens to an app that wasn't chosen. The native part is a fake,
// as are the clock and the look each minute: no real app is watched or
// quit.
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import type { RunningApp } from '../../shared/launcher/appActions';
import { APP_COMMANDS, checkItemId } from '../../shared/launcher/commands';
import {
  appsDue,
  IDLE_CLOSER_COMMAND,
  type IdleCloserKept,
  mayQuit,
  playsSound,
  readIdleCloser,
  readRunning,
  readSoundPlayers,
  type SoundPlayer,
  usedNow,
} from '../../shared/launcher/idleCloser';
import type { RunDone } from '../../shared/launcher/types';
import type { FormValues, FormView } from '../../shared/launcher/views';
import {
  IDLE_CHECK_MS,
  IdleCloser,
} from '../../src/launcher/features/idleCloser';
import { LauncherStore } from '../../src/launcher/store';
import type { SubmitForm } from '../../src/launcher/views';

const MINUTE = 60_000;
const OWN = 'app.offlane.Offlane';
const MUSIC = { bundleId: 'com.example.music', name: 'Music Box' };
const CHAT = { bundleId: 'com.example.chat', name: 'Chat' };
const EDITOR = { bundleId: 'com.example.editor', name: 'Editor' };

const app = (
  pid: number,
  bundleId: string,
  more: Partial<RunningApp> = {},
): RunningApp => ({
  pid,
  bundleId,
  path: `/Applications/${bundleId.split('.').pop()}.app`,
  hidden: false,
  front: false,
  ...more,
});

describe('what is kept of the choice, made safe', () => {
  test('a time it offers, and apps with a bundle id and a name', () => {
    assert.deepEqual(readIdleCloser({ minutes: 30, apps: [CHAT] }), {
      minutes: 30,
      apps: [CHAT],
    });
    assert.deepEqual(
      readIdleCloser({
        minutes: 7,
        apps: [CHAT, { bundleId: 'no spaces', name: 'X' }, { name: 'Y' }, 3],
      }),
      { minutes: 60, apps: [CHAT] },
    );
    for (const bad of [undefined, null, 'on', 5, []]) {
      assert.deepEqual(readIdleCloser(bad), { minutes: 60, apps: [] });
    }
  });

  test('what runs and what plays sound, each entry checked', () => {
    assert.deepEqual(readRunning([app(1, CHAT.bundleId), { pid: 'x' }, 5]), [
      app(1, CHAT.bundleId),
    ]);
    assert.deepEqual(readRunning(null), []);
    assert.deepEqual(
      readSoundPlayers([
        { pid: 4, bundleId: '' },
        { pid: -1, bundleId: '' },
      ]),
      [{ pid: 4, bundleId: '' }],
    );
    assert.equal(readSoundPlayers(null), null);
    assert.equal(readSoundPlayers({}), null);
  });
});

describe('when an app counts as used', () => {
  test('one in front is used now; one not seen before counts from now', () => {
    const used = new Map([
      [1, 100],
      [2, 100],
      [9, 50],
    ]);
    const next = usedNow(
      used,
      [app(1, 'a', { front: true }), app(2, 'b'), app(3, 'c')],
      1000,
    );
    // One that quit is forgotten.
    assert.deepEqual(
      [...next],
      [
        [1, 1000],
        [2, 100],
        [3, 1000],
      ],
    );
  });
});

describe('which apps are due', () => {
  const now = 10 * 60 * MINUTE;
  const long = now - 61 * MINUTE;

  test('a chosen app unused for the time chosen, with all its copies', () => {
    const running = [app(1, CHAT.bundleId), app(2, CHAT.bundleId)];
    const used = new Map([
      [1, long],
      [2, long],
    ]);
    assert.deepEqual(appsDue([CHAT], running, used, 60, now), [
      { ...CHAT, pids: [1, 2] },
    ]);
  });

  test('not before its time, nor while any copy was used lately', () => {
    const running = [app(1, CHAT.bundleId), app(2, CHAT.bundleId)];
    assert.deepEqual(
      appsDue([CHAT], running, new Map([[1, now - 59 * MINUTE]]), 60, now),
      [],
    );
    // A copy not seen before counts from now.
    assert.deepEqual(
      appsDue([CHAT], running, new Map([[1, long]]), 60, now),
      [],
    );
    const later = now + 60 * MINUTE;
    assert.deepEqual(
      appsDue(
        [CHAT],
        running,
        new Map([
          [1, long],
          [2, now],
        ]),
        60,
        later,
      ),
      [{ ...CHAT, pids: [1, 2] }],
    );
  });

  test('never one in front, nor one that isn’t running', () => {
    const used = new Map([[1, long]]);
    assert.deepEqual(
      appsDue([CHAT], [app(1, CHAT.bundleId, { front: true })], used, 60, now),
      [],
    );
    assert.deepEqual(appsDue([CHAT], [], used, 60, now), []);
  });

  test('a hidden app is as unused as any other', () => {
    assert.deepEqual(
      appsDue(
        [CHAT],
        [app(1, CHAT.bundleId, { hidden: true })],
        new Map([[1, long]]),
        60,
        now,
      ),
      [{ ...CHAT, pids: [1] }],
    );
  });

  test('nothing happens to apps that aren’t chosen', () => {
    const running = [app(1, CHAT.bundleId), app(2, MUSIC.bundleId)];
    const used = new Map([
      [1, long],
      [2, long],
    ]);
    assert.deepEqual(appsDue([], running, used, 15, now), []);
    assert.deepEqual(
      appsDue([MUSIC], running, used, 15, now).map(({ bundleId }) => bundleId),
      [MUSIC.bundleId],
    );
  });

  test('Finder and Offlane itself are never quit, whatever was kept', () => {
    const finder = { bundleId: 'com.apple.finder', name: 'Finder' };
    const own = { bundleId: OWN, name: 'Offlane' };
    const running = [app(1, finder.bundleId), app(2, OWN)];
    const used = new Map([
      [1, long],
      [2, long],
    ]);
    assert.deepEqual(appsDue([finder, own], running, used, 60, now, OWN), []);
  });
});

describe('what keeps a due app open', () => {
  const players = (...list: SoundPlayer[]) => list;

  test('sound from the app, or from a helper of its own', () => {
    const chat = { bundleId: CHAT.bundleId, pids: [10] };
    assert.equal(playsSound(chat, players({ pid: 10, bundleId: '' })), true);
    assert.equal(
      playsSound(chat, players({ pid: 99, bundleId: CHAT.bundleId })),
      true,
    );
    assert.equal(
      playsSound(
        chat,
        players({ pid: 99, bundleId: 'com.example.chat.helper' }),
      ),
      true,
    );
    // Another app whose id only starts the same way isn't its helper.
    assert.equal(
      playsSound(chat, players({ pid: 99, bundleId: 'com.example.chatter' })),
      false,
    );
    assert.equal(playsSound(chat, []), false);
  });

  test('it is quit only when both sound and unsaved changes are known to be absent', () => {
    assert.equal(mayQuit(false, false), true);
    for (const [playing, edited] of [
      [true, false],
      [false, true],
      [null, false],
      [false, null],
      [null, null],
    ] as const) {
      assert.equal(mayQuit(playing, edited), false);
    }
  });
});

/** A fake native part, a clock, the look each minute and the form, run by
 *  hand. */
function harness(
  options: {
    kept?: IdleCloserKept;
    running?: RunningApp[];
    trusted?: boolean;
    hidden?: boolean;
    native?: boolean;
  } = {},
) {
  const state = {
    now: 0,
    running: options.running ?? [],
    kept: options.kept ?? { minutes: 60 as const, apps: [CHAT] },
    trusted: options.trusted ?? true,
    asked: 0,
    players: [] as SoundPlayer[] | null,
    edited: new Map<number, boolean | null>(),
    editedAsked: [] as number[],
    quit: [] as [number, boolean][],
    watcher: null as ((pid: number) => void) | null,
    tick: null as (() => void) | null,
    form: null as { view: FormView; submit: SubmitForm } | null,
  };
  const native = {
    runningApps: () => state.running,
    quitApp: (pid: number, force: boolean) => {
      state.quit.push([pid, force]);
      return true;
    },
    watchActivations: (fn: ((pid: number) => void) | null) => {
      state.watcher = fn;
      return fn !== null;
    },
    soundPlayers: () => state.players,
    editedDocument: (pid: number) => {
      state.editedAsked.push(pid);
      return state.edited.has(pid) ? (state.edited.get(pid) ?? null) : false;
    },
  };
  const closer = new IdleCloser({
    native: () => (options.native === false ? null : native),
    kept: () => state.kept,
    keep: (kept) => {
      state.kept = kept;
    },
    trusted: (ask) => {
      if (ask) state.asked++;
      return state.trusted;
    },
    views: {
      pushForm: (view, submit) => {
        state.form = { view, submit };
        return { kind: 'push', viewId: 'v1', view };
      },
    },
    nameOf: (bundleId) => (bundleId === EDITOR.bundleId ? EDITOR.name : null),
    ownBundleId: OWN,
    hidden: options.hidden ?? false,
    now: () => state.now,
    every: (fn, ms) => {
      assert.equal(ms, IDLE_CHECK_MS);
      state.tick = fn;
      return () => {
        state.tick = null;
      };
    },
  });
  /** Moves the clock on, a minute at a time, looking each minute. */
  const pass = (minutes: number) => {
    for (let at = 0; at < minutes; at++) {
      state.now += MINUTE;
      state.tick?.();
    }
  };
  /** An app comes to the front, as macOS would tell of it. */
  const activate = (pid: number) => {
    state.running = state.running.map((one) => ({
      ...one,
      front: one.pid === pid,
    }));
    state.watcher?.(pid);
  };
  const submit = async (values: FormValues) => {
    assert.ok(state.form);
    return (await state.form.submit(values)) as RunDone;
  };
  return { state, closer, pass, submit, activate };
}

describe('the closer', () => {
  test('quits a chosen app politely once it has gone unused, and only it', () => {
    const { state, closer, pass } = harness({
      running: [app(1, CHAT.bundleId), app(2, MUSIC.bundleId)],
    });
    closer.start();
    assert.ok(closer.watching());
    pass(59);
    assert.equal(state.quit.length, 0);
    pass(1);
    assert.deepEqual(state.quit, [[1, false]]);
    // The app that wasn't chosen is never asked anything.
    pass(240);
    assert.ok(state.quit.every(([pid]) => pid === 1));
    assert.ok(state.editedAsked.every((pid) => pid === 1));
  });

  test('an app brought to the front has its full time again', () => {
    const { state, closer, pass, activate } = harness({
      running: [app(1, CHAT.bundleId), app(5, 'com.example.other')],
    });
    closer.start();
    pass(50);
    activate(1);
    pass(5);
    // In front five minutes, then another app is.
    activate(5);
    pass(59);
    assert.equal(state.quit.length, 0);
    pass(1);
    assert.deepEqual(state.quit, [[1, false]]);
  });

  test('even a moment in front between two looks counts', () => {
    const { state, closer, pass, activate } = harness({
      running: [app(1, CHAT.bundleId), app(5, 'com.example.other')],
    });
    closer.start();
    pass(50);
    state.now += 10_000;
    activate(1);
    activate(5);
    pass(59);
    assert.equal(state.quit.length, 0);
    pass(1);
    assert.deepEqual(state.quit, [[1, false]]);
  });

  test('one in front is never quit, however long it stays there', () => {
    const { state, closer, pass } = harness({
      running: [app(1, CHAT.bundleId, { front: true })],
    });
    closer.start();
    pass(300);
    assert.equal(state.quit.length, 0);
  });

  test('sound counts as use: it is quit once the sound has stopped a while', () => {
    const { state, closer, pass } = harness({
      running: [app(1, CHAT.bundleId)],
    });
    state.players = [{ pid: 77, bundleId: 'com.example.chat.helper' }];
    closer.start();
    pass(90);
    assert.equal(state.quit.length, 0);
    state.players = [];
    pass(59);
    assert.equal(state.quit.length, 0);
    pass(1);
    assert.deepEqual(state.quit, [[1, false]]);
  });

  test('one with unsaved changes is left open, and quit once they are saved', () => {
    const { state, closer, pass } = harness({
      running: [app(1, CHAT.bundleId)],
    });
    state.edited.set(1, true);
    closer.start();
    pass(120);
    assert.equal(state.quit.length, 0);
    state.edited.set(1, false);
    pass(1);
    assert.deepEqual(state.quit, [[1, false]]);
  });

  test('where sound or unsaved changes can’t be told, it is left open', () => {
    const { state, closer, pass } = harness({
      running: [app(1, CHAT.bundleId)],
    });
    state.players = null;
    closer.start();
    pass(120);
    assert.equal(state.quit.length, 0);
    state.players = [];
    state.edited.set(1, null);
    pass(120);
    assert.equal(state.quit.length, 0);
  });

  test('without Accessibility none is quit, and no app is asked', () => {
    const { state, closer, pass } = harness({
      running: [app(1, CHAT.bundleId)],
      trusted: false,
    });
    closer.start();
    pass(300);
    assert.equal(state.quit.length, 0);
    assert.equal(state.editedAsked.length, 0);
    // Nor is macOS asked for it by itself: only when the person chooses.
    assert.equal(state.asked, 0);
  });

  test('one that didn’t quit is asked again only after its full time', () => {
    const { state, closer, pass } = harness({
      running: [app(1, CHAT.bundleId)],
    });
    closer.start();
    pass(60);
    assert.equal(state.quit.length, 1);
    pass(59);
    assert.equal(state.quit.length, 1);
    pass(1);
    assert.equal(state.quit.length, 2);
  });

  test('a copy opened again starts afresh', () => {
    const { state, closer, pass } = harness({
      running: [app(1, CHAT.bundleId)],
    });
    closer.start();
    pass(30);
    state.running = [app(2, CHAT.bundleId)];
    // First seen at the next look, a minute on.
    pass(60);
    assert.equal(state.quit.length, 0);
    pass(1);
    assert.deepEqual(state.quit, [[2, false]]);
  });

  test('off, hidden, or with nothing chosen, nothing is watched', () => {
    const none = harness({ kept: { minutes: 60, apps: [] } });
    none.closer.start();
    assert.equal(none.closer.watching(), false);
    assert.equal(none.state.watcher, null);

    const hidden = harness({ hidden: true, running: [app(1, CHAT.bundleId)] });
    hidden.closer.start();
    hidden.pass(120);
    assert.equal(hidden.closer.watching(), false);
    assert.equal(hidden.state.quit.length, 0);

    const off = harness({ running: [app(1, CHAT.bundleId)] });
    off.closer.sync();
    assert.equal(off.closer.watching(), false);

    const missing = harness({ native: false });
    missing.closer.start();
    assert.equal(missing.closer.watching(), false);
  });

  test('stopping leaves nothing: no watch, no look, and no time remembered', () => {
    const { state, closer, pass } = harness({
      running: [app(1, CHAT.bundleId)],
    });
    closer.start();
    pass(50);
    closer.stop();
    assert.equal(closer.watching(), false);
    assert.equal(state.watcher, null);
    assert.equal(state.tick, null);
    closer.check();
    // Started again, the app has its full time from then.
    closer.start();
    pass(59);
    assert.equal(state.quit.length, 0);
    pass(1);
    assert.deepEqual(state.quit, [[1, false]]);
  });

  test('forgotten by a reset, the watch ends when told', () => {
    const { state, closer } = harness({ running: [app(1, CHAT.bundleId)] });
    closer.start();
    state.kept = { minutes: 60, apps: [] };
    closer.sync();
    assert.equal(closer.watching(), false);
    assert.equal(state.watcher, null);
  });
});

describe('the choice, in a form', () => {
  test('those chosen, then those running by name; never Finder or Offlane', () => {
    const { closer, state } = harness({
      running: [
        app(1, CHAT.bundleId),
        app(2, EDITOR.bundleId),
        app(3, 'com.apple.finder'),
        app(4, OWN),
        app(5, 'com.example.zebra'),
        app(6, ''),
      ],
    });
    const result = closer.form();
    assert.equal(result.kind, 'push');
    const fields = state.form?.view.fields ?? [];
    assert.deepEqual(
      fields.map((field) => [field.id, field.label, field.value]),
      [
        ['minutes', 'Quit After', '60'],
        ['app:com.example.chat', 'Chat', true],
        ['app:com.example.editor', 'Editor', false],
        ['app:com.example.zebra', 'zebra', false],
      ],
    );
  });

  test('saving keeps it and starts the watch; with Accessibility nothing is asked', async () => {
    const { closer, state, submit } = harness({
      kept: { minutes: 60, apps: [] },
      running: [app(2, EDITOR.bundleId)],
    });
    closer.start();
    closer.form();
    const done = await submit({
      minutes: '30',
      'app:com.example.editor': true,
    });
    assert.deepEqual(state.kept, { minutes: 30, apps: [EDITOR] });
    assert.ok(closer.watching());
    assert.equal(done.toast, 'Editor will be quit after 30 minutes unused');
    assert.equal(state.asked, 0);
  });

  test('without Accessibility macOS is asked, and the person told', async () => {
    const { closer, state, submit } = harness({
      kept: { minutes: 60, apps: [] },
      running: [app(1, CHAT.bundleId), app(2, EDITOR.bundleId)],
      trusted: false,
    });
    closer.form();
    const done = await submit({
      minutes: '60',
      'app:com.example.chat': true,
      'app:com.example.editor': true,
    });
    assert.equal(state.kept.apps.length, 2);
    assert.equal(state.asked, 1);
    assert.match(done.toast ?? '', /needs Accessibility/);
  });

  test('none ticked turns it off, and the watch ends', async () => {
    const { closer, state, submit } = harness({
      running: [app(1, CHAT.bundleId)],
    });
    closer.start();
    closer.form();
    const done = await submit({ minutes: '60', 'app:com.example.chat': false });
    assert.deepEqual(state.kept, { minutes: 60, apps: [] });
    assert.equal(closer.watching(), false);
    assert.equal(state.watcher, null);
    assert.equal(done.toast, 'Idle App Closer is off');
    assert.equal(state.asked, 0);
  });

  test('refused where the native part can’t, or there is nothing to choose', () => {
    const missing = harness({ native: false });
    assert.deepEqual(missing.closer.form(), {
      kind: 'done',
      hide: false,
      toast: 'Apps can’t be closed when idle on this Mac',
    });
    const empty = harness({ kept: { minutes: 60, apps: [] } });
    assert.deepEqual(empty.closer.form(), {
      kind: 'done',
      hide: false,
      toast: 'There are no apps open to choose from',
    });
  });
});

describe('the choice in the launcher’s file', () => {
  async function folder() {
    return realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-idle-')));
  }

  test('is kept across a restart, checked as it is read', async () => {
    const dir = await folder();
    try {
      const file = path.join(dir, 'launcher.json');
      const store = new LauncherStore(file);
      assert.deepEqual(store.idleCloser(), { minutes: 60, apps: [] });
      store.saveIdleCloser({ minutes: 120, apps: [CHAT, MUSIC] });
      assert.deepEqual(new LauncherStore(file).idleCloser(), {
        minutes: 120,
        apps: [CHAT, MUSIC],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a reset forgets it; a backup neither carries nor replaces it', async () => {
    const dir = await folder();
    try {
      const store = new LauncherStore(path.join(dir, 'launcher.json'));
      store.saveIdleCloser({ minutes: 15, apps: [CHAT] });
      assert.ok(!('idleCloser' in store.backup()));
      store.restore(
        { ...store.backup(), idleCloser: { minutes: 30, apps: [MUSIC] } },
        false,
      );
      assert.deepEqual(store.idleCloser(), { minutes: 15, apps: [CHAT] });
      store.reset();
      assert.deepEqual(store.idleCloser(), { minutes: 60, apps: [] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the command', () => {
  test('is listed, and passes as a command', () => {
    assert.ok(
      APP_COMMANDS.some((command) => command.id === IDLE_CLOSER_COMMAND.id),
    );
    assert.equal(
      checkItemId(IDLE_CLOSER_COMMAND.id, new Set(), { has: () => false })
        ?.kind,
      'command',
    );
  });
});
