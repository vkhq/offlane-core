// SPDX-License-Identifier: GPL-3.0-or-later
// Restore, gaps, Exact Size, saved layouts and the person's own window
// commands as the launcher runs them, over a pretend Mac with several
// windows whose native part only does what it is asked. Also what is
// refused: no Accessibility, a native part built before these, a window in
// full screen, another window in front by the time a form is sent, a name
// already taken, and a layout whose apps have no window open.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CheckedRun } from '../../shared/launcher/commands';
import type { RunResult } from '../../shared/launcher/types';
import type { FormResult, FormView } from '../../shared/launcher/views';
import type { Gaps, Rect } from '../../shared/windows/layout';
import {
  commandItemId,
  layoutItemId,
  type WindowSets,
} from '../../shared/windows/saved';
import {
  type WindowLayoutDeps,
  WindowLayouts,
} from '../../src/launcher/features/windowLayouts';

const rect = (x: number, y: number, width: number, height: number): Rect => ({
  x,
  y,
  width,
  height,
});

const DISPLAY = {
  id: 1,
  frame: rect(0, 0, 1440, 900),
  visible: rect(0, 25, 1440, 805),
};

interface FakeWindow {
  pid: number;
  bundleId: string;
  app: string;
  title: string;
  frame: Rect;
  fullScreen?: boolean;
}

type Native = NonNullable<ReturnType<WindowLayoutDeps['native']>>;

const OWN = 'app.offlane.Offlane';

/** A Mac of pretend windows, the first in front. */
function setup(
  given: {
    windows?: FakeWindow[];
    trusted?: boolean;
    native?: Partial<Native> | null;
    gaps?: Gaps;
    sets?: WindowSets;
    /** An app that won't move any window. */
    stuck?: boolean;
  } = {},
) {
  const windows: FakeWindow[] = given.windows ?? [
    {
      pid: 42,
      bundleId: 'com.apple.Notes',
      app: 'Notes',
      title: 'Draft',
      frame: rect(300, 200, 800, 500),
    },
  ];
  const done: string[] = [];
  const asked: boolean[] = [];
  const forms: { view: FormView; submit: (values: never) => unknown }[] = [];
  let sets: WindowSets = given.sets ?? { layouts: [], commands: [] };
  const forgotten: string[] = [];
  const used: string[] = [];
  let ids = 0;
  const show = (frame: Rect) =>
    `${frame.x},${frame.y} ${frame.width}×${frame.height}`;
  const whole: Native = {
    focusedWindow: () => {
      const front = windows[0];
      return front
        ? {
            pid: front.pid,
            ...front.frame,
            resizable: true,
            fullScreen: front.fullScreen ?? false,
          }
        : null;
    },
    setWindowFrame: (pid, frame) => {
      done.push(`move ${pid}: ${show(frame)}`);
      if (given.stuck || windows[0]?.pid !== pid) return null;
      windows[0].frame = { ...frame };
      return frame;
    },
    screens: () => [DISPLAY],
    appWindows: () => {
      const apps = new Map<number, FakeWindow[]>();
      for (const window of windows) {
        apps.set(window.pid, [...(apps.get(window.pid) ?? []), window]);
      }
      return [...apps].map(([pid, own]) => ({
        pid,
        bundleId: own[0].bundleId,
        name: own[0].app,
        windows: own.map((window) => ({
          title: window.title,
          ...window.frame,
          minimised: false,
          fullScreen: window.fullScreen ?? false,
        })),
      }));
    },
    setAppWindowFrame: (pid, index, title, frame) => {
      done.push(`place ${pid}#${index} ${title}: ${show(frame)}`);
      const window = windows.filter((one) => one.pid === pid)[index];
      if (given.stuck || !window || window.title !== title) return null;
      window.frame = { ...frame };
      return frame;
    },
  };
  const native = given.native === null ? null : { ...whole, ...given.native };
  const layouts = new WindowLayouts({
    native: () => native,
    trusted: (ask) => {
      asked.push(ask);
      return given.trusted ?? true;
    },
    hidePanel: async () => void done.push('hide'),
    gaps: () => given.gaps ?? { between: 0, edge: 0 },
    views: {
      pushForm: (view, submit) => {
        forms.push({ view, submit: submit as never });
        return { kind: 'push', viewId: `view-${forms.length}`, view };
      },
    },
    kept: () => sets,
    keep: (next) => {
      sets = next;
    },
    forget: (itemId) => void forgotten.push(itemId),
    learnt: () => ({ frecency: {}, affinity: {}, aliases: {} }),
    recordUse: (itemId) => void used.push(itemId),
    ownBundleId: OWN,
    now: () => 1000,
    newId: () => `id${String(++ids).padStart(8, '0')}`,
  });
  /** Sends the form shown last. */
  const send = (values: Record<string, string | boolean>) =>
    forms.at(-1)?.submit(values as never) as Promise<FormResult> | FormResult;
  return {
    layouts,
    done,
    asked,
    forms,
    send,
    windows,
    sets: () => sets,
    forgotten,
    used,
  };
}

const toastOf = (result: RunResult | FormResult) =>
  result.kind === 'done' ? result.toast : undefined;

const runOf = (
  itemId: string,
  action: 'run' | 'delete-window-set' = 'run',
): Extract<CheckedRun, { kind: 'window-layout' }> => ({
  kind: 'window-layout',
  itemId,
  set: itemId.startsWith('window-layout:') ? 'layout' : 'command',
  id: itemId.slice(itemId.indexOf(':') + 1),
  action,
  query: '',
});

describe('Restore', () => {
  test('puts the window back, and back again, then has nowhere left', async () => {
    const { layouts, windows } = setup();
    await layouts.run('command:window-left-half');
    await layouts.run('command:window-top-right-quarter');
    assert.deepEqual(windows[0].frame, rect(720, 25, 720, 403));
    await layouts.restore();
    assert.deepEqual(windows[0].frame, rect(0, 25, 720, 805));
    await layouts.restore();
    assert.deepEqual(windows[0].frame, rect(300, 200, 800, 500));
    assert.equal(
      toastOf(await layouts.restore()),
      'There is nowhere to put this window back to',
    );
  });

  test('a window moved by hand since is left where the person put it', async () => {
    const { layouts, windows, done } = setup();
    await layouts.run('command:window-fill');
    windows[0].frame = rect(10, 40, 600, 400);
    assert.equal(
      toastOf(await layouts.restore()),
      'There is nowhere to put this window back to',
    );
    assert.equal(done.length, 2);
  });

  test('the half starts again after it', async () => {
    const { layouts, windows } = setup();
    await layouts.run('command:window-left-half');
    await layouts.restore();
    await layouts.run('command:window-left-half');
    assert.deepEqual(windows[0].frame, rect(0, 25, 720, 805));
  });

  test('is forgotten with the launcher', async () => {
    const { layouts } = setup();
    await layouts.run('command:window-fill');
    layouts.forget();
    assert.equal(
      toastOf(await layouts.restore()),
      'There is nowhere to put this window back to',
    );
  });

  test('runs as a command', async () => {
    const { layouts, windows } = setup();
    await layouts.run('command:window-fill');
    assert.deepEqual(await layouts.runMore('command:window-restore'), {
      kind: 'done',
      hide: true,
    });
    assert.deepEqual(windows[0].frame, rect(300, 200, 800, 500));
  });
});

describe('gaps', () => {
  test('commands keep the gaps chosen', async () => {
    const { layouts, windows } = setup({ gaps: { between: 10, edge: 8 } });
    await layouts.run('command:window-left-half');
    assert.deepEqual(windows[0].frame, rect(8, 33, 707, 789));
  });
});

describe('Exact Size', () => {
  test('starts at the window’s size, and gives it the one asked for', async () => {
    const { layouts, forms, send, windows } = setup();
    const pushed = await layouts.runMore('command:window-exact-size');
    assert.equal(pushed.kind, 'push');
    const fields = forms[0].view.fields;
    assert.deepEqual(
      fields.map(({ id }) => id),
      ['width', 'height', 'place', 'x', 'y'],
    );
    assert.equal(fields[0].value, '800');
    assert.equal(fields[1].value, '500');
    assert.deepEqual(
      await send({
        width: '1000',
        height: '600',
        place: 'centre',
        x: '',
        y: '',
      }),
      { kind: 'done', hide: true },
    );
    assert.deepEqual(windows[0].frame, rect(220, 128, 1000, 600));
    // And can be put back.
    await layouts.restore();
    assert.deepEqual(windows[0].frame, rect(300, 200, 800, 500));
  });

  test('what is wrong is said by field, and nothing moves', async () => {
    const { layouts, send, done } = setup();
    await layouts.exactSizeForm();
    const result = await send({ width: 'wide', height: '600', place: 'keep' });
    assert.equal(result.kind, 'errors');
    assert.deepEqual(done, []);
  });

  test('another window in front by the time it is sent is not moved', async () => {
    const { layouts, send, windows, done } = setup({
      windows: [
        {
          pid: 42,
          bundleId: 'com.apple.Notes',
          app: 'Notes',
          title: 'Draft',
          frame: rect(300, 200, 800, 500),
        },
        {
          pid: 7,
          bundleId: 'com.apple.Safari',
          app: 'Safari',
          title: 'Start',
          frame: rect(0, 25, 900, 700),
        },
      ],
    });
    await layouts.exactSizeForm();
    windows.reverse();
    await assert.rejects(
      Promise.resolve(send({ width: '1000', height: '600', place: 'keep' })),
      /has changed/,
    );
    assert.deepEqual(done, []);
  });

  test('a window in full screen gets no form', async () => {
    const { layouts, forms } = setup({
      windows: [
        {
          pid: 42,
          bundleId: 'com.apple.TV',
          app: 'TV',
          title: 'Film',
          frame: rect(0, 0, 1440, 900),
          fullScreen: true,
        },
      ],
    });
    assert.equal(
      toastOf(await layouts.runMore('command:window-exact-size')),
      'A window in full screen can’t be moved',
    );
    assert.equal(forms.length, 0);
  });
});

const NOTES: FakeWindow = {
  pid: 42,
  bundleId: 'com.apple.Notes',
  app: 'Notes',
  title: 'Draft',
  frame: rect(0, 25, 720, 805),
};
const TERMINAL_A: FakeWindow = {
  pid: 50,
  bundleId: 'com.apple.Terminal',
  app: 'Terminal',
  title: 'offlane — build',
  frame: rect(720, 25, 720, 403),
};
const TERMINAL_B: FakeWindow = {
  pid: 50,
  bundleId: 'com.apple.Terminal',
  app: 'Terminal',
  title: 'offlane — tests',
  frame: rect(720, 428, 720, 402),
};
const OFFLANE: FakeWindow = {
  pid: 9,
  bundleId: OWN,
  app: 'Offlane',
  title: 'Offlane',
  frame: rect(100, 100, 900, 600),
};

describe('saving a layout', () => {
  test('keeps every window open but Offlane’s own, by name', async () => {
    const { layouts, send, sets } = setup({
      windows: [NOTES, TERMINAL_A, TERMINAL_B, OFFLANE].map((one) => ({
        ...one,
      })),
    });
    await layouts.runMore('command:window-save-layout');
    const result = await send({ name: ' Writing ' });
    assert.equal(result.kind, 'done');
    assert.match(toastOf(result) ?? '', /^Saved “Writing”/);
    assert.deepEqual(sets().layouts, [
      {
        id: 'id00000001',
        name: 'Writing',
        windows: [NOTES, TERMINAL_A, TERMINAL_B].map(
          ({ bundleId, app, title, frame }) => ({
            bundleId,
            app,
            title,
            frame,
          }),
        ),
      },
    ]);
  });

  test('the same name again replaces it, keeping its id and so its hotkey', async () => {
    const { layouts, send, sets, windows } = setup({
      windows: [{ ...NOTES }],
    });
    await layouts.saveLayoutForm();
    await send({ name: 'Writing' });
    windows[0].frame = rect(0, 25, 1440, 805);
    await layouts.saveLayoutForm();
    assert.match(toastOf(await send({ name: 'writing' })) ?? '', /^Replaced/);
    assert.equal(sets().layouts.length, 1);
    assert.equal(sets().layouts[0].id, 'id00000001');
    assert.deepEqual(
      sets().layouts[0].windows[0].frame,
      rect(0, 25, 1440, 805),
    );
  });

  test('refused: no name, or no window open', async () => {
    const empty = setup({ windows: [] });
    await empty.layouts.saveLayoutForm();
    assert.deepEqual(await empty.send({ name: 'Nothing' }), {
      kind: 'errors',
      errors: { name: 'There are no windows open to save' },
    });
    const { layouts, send, sets } = setup();
    await layouts.saveLayoutForm();
    assert.deepEqual(await send({ name: '  ' }), {
      kind: 'errors',
      errors: { name: 'Give it a name' },
    });
    assert.deepEqual(sets().layouts, []);
  });

  test('refused without Accessibility, which macOS is asked for', async () => {
    const { layouts, forms, asked } = setup({ trusted: false });
    assert.throws(() => layouts.saveLayoutForm(), /needs Accessibility/);
    assert.deepEqual(asked, [false, true]);
    assert.equal(forms.length, 0);
  });

  test('refused by a native part built before there were layouts', async () => {
    for (const native of [
      null,
      { appWindows: undefined },
      { setAppWindowFrame: undefined },
    ]) {
      const { layouts, forms } = setup({ native });
      assert.throws(() => layouts.saveLayoutForm(), /can’t be saved/);
      assert.equal(forms.length, 0);
    }
  });
});

describe('applying a layout', () => {
  const saved = (): WindowSets => ({
    layouts: [
      {
        id: 'layout0001',
        name: 'Writing',
        windows: [NOTES, TERMINAL_A, TERMINAL_B].map(
          ({ bundleId, app, title, frame }) => ({
            bundleId,
            app,
            title,
            frame,
          }),
        ),
      },
    ],
    commands: [],
  });

  test('puts each window back where it was, found again by its title', async () => {
    const { layouts, windows, done, used } = setup({
      sets: saved(),
      windows: [
        { ...NOTES, title: 'Draft — Edited', frame: rect(50, 50, 500, 500) },
        // The two Terminal windows, listed the other way round.
        { ...TERMINAL_B, frame: rect(0, 25, 600, 400) },
        { ...TERMINAL_A, frame: rect(0, 25, 600, 400) },
      ],
    });
    const itemId = layoutItemId('layout0001');
    assert.deepEqual(await layouts.runItem(runOf(itemId)), {
      kind: 'done',
      hide: true,
    });
    assert.deepEqual(done, [
      'hide',
      'place 42#0 Draft — Edited: 0,25 720×805',
      'place 50#1 offlane — build: 720,25 720×403',
      'place 50#0 offlane — tests: 720,428 720×402',
    ]);
    assert.deepEqual(
      windows.map(({ frame }) => frame),
      [NOTES.frame, TERMINAL_B.frame, TERMINAL_A.frame],
    );
    assert.deepEqual(used, [itemId]);
    // The window in front can be put back from there.
    await layouts.restore();
    assert.deepEqual(windows[0].frame, rect(50, 50, 500, 500));
  });

  test('apps with no window open are left alone; none at all is said', async () => {
    const some = setup({
      sets: saved(),
      windows: [{ ...NOTES, frame: rect(1, 1, 300, 300) }],
    });
    await some.layouts.runItem(runOf(layoutItemId('layout0001')));
    assert.equal(some.done.length, 2);
    const none = setup({
      sets: saved(),
      windows: [
        { ...NOTES, pid: 3, bundleId: 'com.apple.Safari', app: 'Safari' },
      ],
    });
    assert.equal(
      toastOf(await none.layouts.runItem(runOf(layoutItemId('layout0001')))),
      'None of this layout’s apps has a window open',
    );
    assert.deepEqual(none.done, []);
  });

  test('a window already in its place isn’t moved', async () => {
    const { layouts, done } = setup({ sets: saved(), windows: [{ ...NOTES }] });
    await layouts.runItem(runOf(layoutItemId('layout0001')));
    assert.deepEqual(done, ['hide']);
  });

  test('a place off every display now goes onto one', async () => {
    const off = saved();
    off.layouts[0].windows = [
      { ...off.layouts[0].windows[0], frame: rect(2000, 25, 720, 805) },
    ];
    const { layouts, windows } = setup({
      sets: off,
      windows: [{ ...NOTES, frame: rect(5, 30, 400, 400) }],
    });
    await layouts.runItem(runOf(layoutItemId('layout0001')));
    assert.deepEqual(windows[0].frame, rect(720, 25, 720, 805));
  });

  test('apps that move nothing: said', async () => {
    const { layouts } = setup({
      sets: saved(),
      stuck: true,
      windows: [{ ...NOTES, frame: rect(5, 30, 400, 400) }],
    });
    await assert.rejects(
      layouts.runItem(runOf(layoutItemId('layout0001'))),
      /None of those windows could be moved/,
    );
  });

  test('one deleted is not there to run', async () => {
    const { layouts } = setup();
    await assert.rejects(
      layouts.runItem(runOf(layoutItemId('layout0001'))),
      /isn’t there any more/,
    );
  });
});

describe('the person’s own commands', () => {
  test('made from a form, then run on the window in front', async () => {
    const { layouts, forms, send, sets, windows } = setup();
    await layouts.runMore('command:window-new-command');
    assert.deepEqual(
      forms[0].view.fields.map(({ id }) => id),
      ['name', 'left', 'top', 'width', 'height'],
    );
    const made = await send({
      name: 'Left Two-Fifths',
      left: '0',
      top: '0',
      width: '2/5',
      height: '100%',
    });
    assert.match(toastOf(made) ?? '', /^Created “Left Two-Fifths”/);
    assert.deepEqual(sets().commands, [
      {
        id: 'id00000001',
        name: 'Left Two-Fifths',
        part: { x: 0, y: 0, width: 0.4, height: 1 },
      },
    ]);
    const itemId = commandItemId('id00000001');
    assert.equal(layouts.titleOf(itemId), 'Left Two-Fifths');
    assert.deepEqual(await layouts.runItem(runOf(itemId)), {
      kind: 'done',
      hide: true,
    });
    assert.deepEqual(windows[0].frame, rect(0, 25, 576, 805));
  });

  test('a name taken, or a part that isn’t one, is said by field', async () => {
    const { layouts, send, sets } = setup({
      sets: {
        layouts: [],
        commands: [
          {
            id: 'command001',
            name: 'Wide',
            part: { x: 0, y: 0, width: 1, height: 1 },
          },
        ],
      },
    });
    await layouts.newCommandForm();
    const result = await send({
      name: 'wide',
      left: '1/2',
      top: '0',
      width: '3/4',
      height: 'all',
    });
    assert.equal(result.kind, 'errors');
    assert.deepEqual(
      Object.keys(result.kind === 'errors' ? result.errors : {}).sort(),
      ['height', 'name'],
    );
    assert.equal(sets().commands.length, 1);
  });

  test('without Accessibility nothing is moved', async () => {
    const { layouts, done } = setup({
      trusted: false,
      sets: {
        layouts: [],
        commands: [
          {
            id: 'command001',
            name: 'Wide',
            part: { x: 0, y: 0, width: 1, height: 1 },
          },
        ],
      },
    });
    await assert.rejects(
      layouts.runItem(runOf(commandItemId('command001'))),
      /needs Accessibility/,
    );
    assert.deepEqual(done, []);
  });
});

describe('found and deleted', () => {
  const kept: WindowSets = {
    layouts: [
      {
        id: 'layout0001',
        name: 'Writing',
        windows: [
          {
            bundleId: 'com.apple.Notes',
            app: 'Notes',
            title: 'Draft',
            frame: rect(0, 25, 720, 805),
          },
        ],
      },
    ],
    commands: [
      {
        id: 'command001',
        name: 'Left Two-Fifths',
        part: { x: 0, y: 0, width: 0.4, height: 1 },
      },
    ],
  };

  test('found by name, and a layout by its apps', () => {
    const { layouts } = setup({ sets: kept });
    assert.deepEqual(
      layouts.search('writ').map(({ item }) => [item.id, item.source]),
      [[layoutItemId('layout0001'), 'window-layout']],
    );
    assert.deepEqual(
      layouts.search('notes').map(({ item }) => item.title),
      ['Writing'],
    );
    assert.deepEqual(
      layouts.search('fifths').map(({ item }) => item.title),
      ['Left Two-Fifths'],
    );
    assert.deepEqual(layouts.search('  '), []);
    assert.ok(layouts.has(commandItemId('command001')));
    assert.equal(layouts.has(commandItemId('command999')), false);
  });

  test('deleted only on a second ↵, with its alias, hotkey and ranking', async () => {
    const { layouts, sets, forgotten } = setup({ sets: kept });
    const itemId = layoutItemId('layout0001');
    const first = await layouts.runItem(runOf(itemId, 'delete-window-set'));
    assert.equal(first.kind === 'done' && first.confirm, true);
    assert.equal(sets().layouts.length, 1);
    assert.equal(
      toastOf(await layouts.runItem(runOf(itemId, 'delete-window-set'))),
      'Layout deleted',
    );
    assert.deepEqual(sets(), { layouts: [], commands: kept.commands });
    assert.deepEqual(forgotten, [itemId]);
    assert.equal(layouts.titleOf(itemId), null);
  });

  test('a command is deleted as a command, leaving the layouts', async () => {
    const { layouts, sets } = setup({ sets: kept });
    const itemId = commandItemId('command001');
    await layouts.runItem(runOf(itemId, 'delete-window-set'));
    assert.equal(
      toastOf(await layouts.runItem(runOf(itemId, 'delete-window-set'))),
      'Command deleted',
    );
    assert.deepEqual(sets(), { layouts: kept.layouts, commands: [] });
  });
});
