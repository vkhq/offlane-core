// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { APP_COMMANDS } from '../../../shared/launcher/commands';
import { settingItems } from '../../../shared/launcher/settingsPanes';
import type { RunResult } from '../../../shared/launcher/types';
import { EVENTS, TOOL_IDS } from '../../../shared/usage/catalogue';
import { check } from '../../../shared/usage/check';
import {
  countedItem,
  createLauncherUsage,
  GIVEN_MS,
  isRun,
  type LauncherKind,
  shownVia,
  viewOpened,
} from '../../../src/launcher/usage';

const DONE: RunResult = { kind: 'done', hide: true };
const PUSHED = { kind: 'push' } as RunResult;

type Counted = { name: string; params: Record<string, unknown>; face: string };

/** A counter over a list, with the screen and the clock in the test's
 *  hands. */
function counting(face: LauncherKind | null = 'classic') {
  const events: Counted[] = [];
  const panel: boolean[] = [];
  const state = { face, now: 1_000_000 };
  const usage = createLauncherUsage({
    record: (name, params, from) => {
      events.push({ name, params: { ...params }, face: from.face });
    },
    panel: (shown) => panel.push(shown),
    face: () => state.face,
    now: () => state.now,
  });
  return { usage, events, panel, state };
}

describe('what a launcher row is counted as', () => {
  test('a tool, a command and a settings pane are named, as the catalogue lists them', () => {
    const tool = `tool:${TOOL_IDS[0]}`;
    assert.deepEqual(countedItem(tool), { item_kind: 'tool', item_id: tool });
    for (const { id } of APP_COMMANDS) {
      assert.deepEqual(countedItem(id), { item_kind: 'command', item_id: id });
    }
    const pane = settingItems[0].id;
    assert.deepEqual(countedItem(pane), {
      item_kind: 'setting',
      item_id: pane,
    });
  });

  test('an app, a file, a quicklink, a script and a copy give their kind and never their id', () => {
    const rows: [id: string, kind: string][] = [
      ['app:/Applications/Secret Project.app', 'app'],
      ['file:/Users/someone/Documents/Payslip March.pdf', 'file'],
      ['output:/Users/someone/Movies/Wedding.mp4', 'file'],
      ['quicklink:my-bank', 'quicklink'],
      [`script:${'a'.repeat(32)}`, 'script'],
      ['clip:42', 'clip'],
      [`snippet:${'b'.repeat(32)}`, 'other'],
      ['held:1:file-0', 'other'],
      ['calc:answer', 'other'],
      ['timer:new', 'other'],
      ['context:link', 'other'],
    ];
    for (const [id, kind] of rows) {
      assert.deepEqual(countedItem(id), { item_kind: kind }, id);
    }
  });

  test('an id that only looks like one of Offlane’s own is not sent', () => {
    const hostile = [
      'tool:/Users/someone/secret',
      'tool:not-a-tool',
      'command:rm -rf ~/Documents',
      'command:https://example.com/?q=private',
      'setting:someone@example.com',
      `command:${'x'.repeat(500)}`,
      '~/Documents/diary.txt',
      '',
    ];
    for (const id of hostile) {
      assert.equal('item_id' in countedItem(id), false, id);
    }
    for (const id of [null, undefined, 7, {}, ['tool:x']]) {
      assert.deepEqual(countedItem(id), { item_kind: 'other' });
    }
  });

  test('whatever a row is, what is counted passes the catalogue', () => {
    const ids = [
      `tool:${TOOL_IDS[0]}`,
      'command:history',
      'app:/Applications/Safari.app',
      'file:/tmp/a b.txt',
      'quicklink:x',
      'nothing known',
    ];
    for (const id of ids) {
      const params = countedItem(id);
      assert.ok(check({ name: 'launcher_item_run', params }), id);
    }
  });
});

describe('which actions are a run, and which open a view', () => {
  test('changing how a row is listed is not running it', () => {
    for (const action of [
      'set-alias',
      'set-hotkey',
      'pin',
      'unpin',
      'hide-item',
      'reset-ranking',
    ]) {
      assert.equal(isRun(action), false, action);
    }
    for (const action of [
      'open',
      'run',
      'reveal',
      'paste-clip',
      'run-script',
    ]) {
      assert.equal(isRun(action), true, action);
    }
    assert.equal(isRun(undefined), false);
    assert.equal(isRun({ toString: () => 'open' }), false);
  });

  test('each counted view opens from its command alone', () => {
    const views: [string, string][] = [
      ['command:clipboard-history', 'clipboard-history'],
      ['command:search-snippets', 'snippets'],
      ['command:edit-quicklinks', 'quicklinks'],
      ['command:quicklink-library', 'quicklinks'],
      ['command:timers', 'timers'],
      ['command:calc-history', 'calc-history'],
    ];
    const listed: readonly string[] =
      EVENTS.launcher_view_opened.params.view.values;
    for (const [id, view] of views) {
      assert.equal(viewOpened(id, 'run', PUSHED), view);
      assert.ok(listed.includes(view));
    }
    // Every view the catalogue lists can be opened.
    assert.deepEqual(
      [...new Set(views.map(([, view]) => view))].sort(),
      [...listed].sort(),
    );
  });

  test('a form, another action, a run that pushed nothing and a made-up id open none', () => {
    assert.equal(viewOpened('command:create-quicklink', 'run', PUSHED), null);
    assert.equal(viewOpened('command:timers', 'set-alias', PUSHED), null);
    assert.equal(viewOpened('command:timers', 'run', DONE), null);
    assert.equal(viewOpened('toString', 'run', PUSHED), null);
    assert.equal(viewOpened('__proto__', 'run', PUSHED), null);
    assert.equal(viewOpened(null, 'run', PUSHED), null);
  });
});

describe('why the panel showed', () => {
  test('files given a moment ago from the Dock or the main window say so', () => {
    assert.equal(shownVia({ via: 'dock', at: 1000 }, 1500), 'dock');
    assert.equal(shownVia({ via: 'app', at: 1000 }, 1000 + GIVEN_MS), 'window');
  });

  test('anything else is the hotkey’s', () => {
    assert.equal(shownVia(null, 1500), 'hotkey');
    assert.equal(shownVia({ via: 'drop', at: 1000 }, 1500), 'hotkey');
    assert.equal(
      shownVia({ via: 'dock', at: 1000 }, 1001 + GIVEN_MS),
      'hotkey',
    );
    // A clock set back gives nothing to go by.
    assert.equal(shownVia({ via: 'dock', at: 2000 }, 1500), 'hotkey');
  });
});

describe('counting the launcher’s use', () => {
  test('a show is counted once, with the face of the screen attached, and the panel is in view until it hides', () => {
    const { usage, events, panel } = counting('native');
    usage.shown();
    usage.shown();
    assert.deepEqual(events, [
      { name: 'launcher_shown', params: { via: 'hotkey' }, face: 'native' },
    ]);
    assert.deepEqual(panel, [true]);
    usage.hidden();
    usage.hidden();
    assert.deepEqual(panel, [true, false]);
    usage.shown();
    assert.equal(events.length, 2);
  });

  test('files from the Dock just before a show are why it showed, once', () => {
    const { usage, events, state } = counting();
    usage.given('dock');
    state.now += 300;
    usage.shown();
    usage.hidden();
    state.now += 300;
    usage.shown();
    assert.deepEqual(
      events.map(({ params }) => params.via),
      ['dock', 'hotkey'],
    );
  });

  test('with no screen attached nothing is counted, and no panel is in view', () => {
    const { usage, events, panel } = counting(null);
    usage.shown();
    usage.ran({ itemId: 'command:history', action: 'run' }, DONE);
    usage.actions({ itemId: 'command:history' });
    usage.pressed('command:timers', PUSHED);
    usage.hidden();
    assert.deepEqual(events, []);
    assert.deepEqual(panel, []);
  });

  test('a run names only Offlane’s own rows', () => {
    const { usage, events } = counting();
    usage.ran(
      { itemId: 'command:history', action: 'run', query: 'hist' },
      DONE,
    );
    usage.ran(
      { itemId: 'app:/Applications/Secret.app', action: 'open', query: 'sec' },
      DONE,
    );
    assert.deepEqual(events, [
      {
        name: 'launcher_item_run',
        params: { item_kind: 'command', item_id: 'command:history' },
        face: 'classic',
      },
      {
        name: 'launcher_item_run',
        params: { item_kind: 'app' },
        face: 'classic',
      },
    ]);
    // What was typed to find the row is nowhere in what is counted.
    assert.equal(JSON.stringify(events).includes('"hist"'), false);
    assert.equal(JSON.stringify(events).includes('"sec"'), false);
    assert.equal(JSON.stringify(events).includes('Secret'), false);
  });

  test('a run that only asked to be pressed again, and a change to a row’s listing, count nothing', () => {
    const { usage, events } = counting();
    usage.ran(
      { itemId: 'file:/tmp/x', action: 'trash' },
      { kind: 'done', hide: false, confirm: true },
    );
    usage.ran({ itemId: 'command:timers', action: 'set-alias' }, PUSHED);
    usage.ran({ itemId: 'command:timers', action: 'pin' }, DONE);
    assert.deepEqual(events, []);
  });

  test('a command that opens a view counts the run and the view', () => {
    const { usage, events } = counting();
    usage.ran({ itemId: 'command:clipboard-history', action: 'run' }, PUSHED);
    assert.deepEqual(
      events.map(({ name, params }) => [name, params]),
      [
        [
          'launcher_item_run',
          { item_kind: 'command', item_id: 'command:clipboard-history' },
        ],
        ['launcher_view_opened', { view: 'clipboard-history' }],
      ],
    );
  });

  test('a view opened by an item’s hotkey is a view, and no row was run', () => {
    const { usage, events } = counting();
    usage.pressed('command:clipboard-history', PUSHED);
    usage.pressed('command:create-snippet', PUSHED);
    usage.pressed(`tool:${TOOL_IDS[0]}`, DONE);
    assert.deepEqual(events, [
      {
        name: 'launcher_view_opened',
        params: { view: 'clipboard-history' },
        face: 'classic',
      },
    ]);
  });

  test('a row’s actions count once however often they are listed as their filter is typed', () => {
    const { usage, events } = counting();
    const row = { itemId: 'app:/Applications/Safari.app' };
    usage.actions(row);
    usage.actions(row);
    usage.actions(row);
    assert.deepEqual(events, [
      {
        name: 'launcher_actions_opened',
        params: { item_kind: 'app' },
        face: 'classic',
      },
    ]);
    // Another row, and the same row after something was run, count again.
    usage.actions({ itemId: 'command:history' });
    usage.ran({ itemId: 'command:history', action: 'pin' }, DONE);
    usage.actions({ itemId: 'command:history' });
    assert.equal(events.length, 3);
    usage.actions({});
    usage.actions(null);
    assert.equal(events.length, 3);
  });

  test('a recorder or a screen that fails never fails the launcher', async () => {
    const usage = createLauncherUsage({
      record: () => Promise.reject(new Error('no')),
      panel: () => {
        throw new Error('no');
      },
      face: () => 'classic',
    });
    usage.shown();
    usage.ran({ itemId: 'command:history', action: 'run' }, DONE);
    usage.hidden();
    const thrower = createLauncherUsage({
      record: () => {
        throw new Error('no');
      },
      panel: () => {},
      face: () => {
        throw new Error('no');
      },
    });
    thrower.shown();
    thrower.actions({ itemId: 'command:history' });
    // An unhandled rejection would fail the test run.
    await new Promise((resolve) => setImmediate(resolve));
  });

  test('without anywhere to count, nothing happens', () => {
    const usage = createLauncherUsage(undefined);
    usage.shown();
    usage.ran({ itemId: 'command:history', action: 'run' }, DONE);
    usage.actions({ itemId: 'command:history' });
    usage.hidden();
  });

  test('everything it counts is as the catalogue has it', () => {
    const { usage, events } = counting();
    usage.given('app');
    usage.shown();
    usage.actions({ itemId: 'quicklink:mine' });
    usage.ran({ itemId: 'quicklink:mine', action: 'open' }, DONE);
    usage.ran({ itemId: 'command:timers', action: 'run' }, PUSHED);
    usage.ran({ itemId: 'not an id at all', action: 'open' }, DONE);
    assert.equal(events.length, 6);
    for (const { name, params } of events) {
      assert.ok(check({ name, params }), name);
    }
  });
});
