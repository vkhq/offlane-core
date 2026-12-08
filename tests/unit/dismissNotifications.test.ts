// SPDX-License-Identifier: GPL-3.0-or-later
// Dismiss All Notifications: Notification Center's tree checked and read on
// fixture trees laid out as macOS lays them out, and others it doesn't, and
// the command pressing each close action in turn. The native part,
// Accessibility and the clock are fakes: no real notification is touched.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  actionName,
  type AxNode,
  type AxTree,
  CANT_DISMISS,
  DISMISS_NOTIFICATIONS_COMMAND,
  DISMISS_PAUSE_MS,
  dismissStatus,
  MAX_DISMISSALS,
  nextDismissal,
  NOTIFICATIONS_UNKNOWN,
  readAxTree,
} from '../../shared/launcher/notificationCenter';
import { APP_COMMANDS } from '../../shared/launcher/commands';
import { DismissNotifications } from '../../src/launcher/features/dismissNotifications';
import type { LauncherNative } from '../../src/native/launcher';

const CLOSE = 'Name:Close\nTarget:0x0\nSelector:(null)';
const CLEAR_ALL = 'Name:Clear All\nTarget:0x0\nSelector:(null)';
const SHOW = 'Name:Show Details\nTarget:0x0\nSelector:(null)';

const node = (
  role: string,
  over: Partial<Omit<AxNode, 'role'>> = {},
): AxNode => ({
  role,
  subrole: '',
  description: '',
  actions: [],
  children: [],
  ...over,
});

/** A banner, as macOS 14 and 15 lay one out. */
const banner = (description = 'Mail') =>
  node('AXGroup', {
    subrole: 'AXNotificationCenterBanner',
    description,
    actions: ['AXPress', SHOW, CLOSE],
    children: [node('AXStaticText'), node('AXImage')],
  });

/** Notification Center's window, its notifications in a scroll area. */
const window = (...notifications: AxNode[]): AxNode =>
  node('AXWindow', {
    description: 'Notification Center',
    children: [
      node('AXGroup', {
        children: [
          node('AXGroup', {
            children: [node('AXScrollArea', { children: notifications })],
          }),
        ],
      }),
    ],
  });

const tree = (...windows: AxNode[]): AxTree => ({ windows });

describe('Notification Center’s tree', () => {
  test('an action’s own name is read from macOS’s', () => {
    assert.equal(actionName(CLOSE), 'Close');
    assert.equal(actionName(CLEAR_ALL), 'Clear All');
    assert.equal(actionName('AXPress'), 'AXPress');
    assert.equal(actionName('Name:Close'), 'Close');
  });

  test('a tree from the native part is checked', () => {
    const good = tree(window(banner()));
    assert.deepEqual(readAxTree(good), good);
    assert.deepEqual(readAxTree({ windows: [] }), { windows: [] });
    for (const bad of [
      null,
      'tree',
      { windows: 'none' },
      { windows: [{ role: 'AXWindow' }] },
      { windows: [{ ...node('AXWindow'), actions: [5] }] },
      { windows: [{ ...node('AXWindow'), children: [null] }] },
      { windows: [{ ...node('AXWindow'), description: 'x'.repeat(1001) }] },
    ]) {
      assert.equal(readAxTree(bad), null, JSON.stringify(bad)?.slice(0, 60));
    }
    // Too deep to be what macOS lays out.
    let deep = node('AXGroup');
    for (let level = 0; level < 20; level++) {
      deep = node('AXGroup', { children: [deep] });
    }
    assert.equal(readAxTree({ windows: [deep] }), null);
  });

  test('the first notification’s Close is pressed, by its path', () => {
    assert.deepEqual(
      nextDismissal(tree(window(banner(), banner('Messages')))),
      {
        kind: 'press',
        path: [0, 0, 0, 0, 0],
        action: CLOSE,
      },
    );
  });

  test('a stack is cleared all at once, before any of its own', () => {
    const stack = node('AXGroup', {
      subrole: 'AXNotificationCenterAlertStack',
      actions: ['AXPress', CLEAR_ALL, CLOSE],
      children: [banner(), banner()],
    });
    assert.deepEqual(nextDismissal(tree(window(stack))), {
      kind: 'press',
      path: [0, 0, 0, 0, 0],
      action: CLEAR_ALL,
    });
  });

  test('a later window’s notification, where the first has none', () => {
    const widgets = node('AXWindow', {
      children: [node('AXGroup', { subrole: 'AXWidget' })],
    });
    assert.deepEqual(nextDismissal(tree(widgets, window(banner()))), {
      kind: 'press',
      path: [1, 0, 0, 0, 0],
      action: CLOSE,
    });
  });

  test('nothing to dismiss: no window, or no notification in one', () => {
    assert.deepEqual(nextDismissal(tree()), { kind: 'none' });
    assert.deepEqual(nextDismissal(tree(window())), { kind: 'none' });
  });

  test('a layout not known is said, and nothing is pressed', () => {
    // A notification with no action known to close it: another macOS, or
    // another language.
    const otherLanguage = node('AXGroup', {
      subrole: 'AXNotificationCenterBanner',
      actions: ['AXPress', 'Name:Schließen\nTarget:0x0\nSelector:(null)'],
    });
    assert.deepEqual(nextDismissal(tree(window(otherLanguage))), {
      kind: 'unknown',
    });
    const noActions = node('AXGroup', {
      subrole: 'AXNotificationCenterAlert',
    });
    assert.deepEqual(nextDismissal(tree(window(noActions))), {
      kind: 'unknown',
    });
    // A close action on something that isn't a notification is never
    // pressed.
    const stray = node('AXButton', { actions: [CLOSE] });
    assert.deepEqual(nextDismissal(tree(window(stray))), { kind: 'none' });
  });

  test('how it stands, for Settings', () => {
    assert.deepEqual(dismissStatus(false, false, false, true), {
      missing: [],
    });
    assert.deepEqual(dismissStatus(true, false, true, false), {
      missing: ['accessibility'],
    });
    assert.deepEqual(dismissStatus(true, true, false, false), {
      missing: [],
      problem: CANT_DISMISS,
    });
    assert.deepEqual(dismissStatus(true, true, true, true), {
      missing: [],
      problem: NOTIFICATIONS_UNKNOWN,
    });
  });

  test('its command is one of Offlane’s', () => {
    assert.ok(
      APP_COMMANDS.some(({ id }) => id === DISMISS_NOTIFICATIONS_COMMAND.id),
    );
  });
});

/** Notification Center with these notifications, each in its own window
 *  slot, closed as their actions are pressed. */
function fakeCenter(notifications: AxNode[]) {
  let shown = [...notifications];
  const pressed: { path: number[]; action: string }[] = [];
  let stuck = false;
  let readable = true;
  const native: Pick<
    LauncherNative,
    'notificationTree' | 'pressNotificationAction'
  > = {
    notificationTree: async () =>
      readable ? (shown.length > 0 ? tree(window(...shown)) : tree()) : null,
    pressNotificationAction: async (path, action) => {
      pressed.push({ path, action });
      if (stuck) return false;
      const name = actionName(action);
      // Clear All takes a stack, Close the one it is on.
      shown = name === 'Clear All' ? [] : shown.slice(1);
      return true;
    },
  };
  return {
    native,
    pressed,
    shown: () => shown,
    stick: () => (stuck = true),
    unreadable: () => (readable = false),
  };
}

function harness(
  notifications: AxNode[],
  options: { on?: boolean; trusted?: boolean; native?: boolean } = {},
) {
  const center = fakeCenter(notifications);
  const state = {
    on: options.on ?? true,
    trusted: options.trusted ?? true,
    asked: 0,
    macos: '24.1.0',
    hidden: 0,
    paused: 0,
  };
  const feature = new DismissNotifications({
    native: () => (options.native === false ? null : center.native),
    on: () => state.on,
    trusted: (ask) => {
      if (ask) state.asked += 1;
      return state.trusted;
    },
    macos: () => state.macos,
    hidePanel: async () => void (state.hidden += 1),
    pause: async (ms) => {
      assert.equal(ms, DISMISS_PAUSE_MS);
      state.paused += 1;
    },
    hidden: false,
  });
  return { center, state, feature };
}

describe('Dismiss All Notifications', () => {
  test('every notification is closed, one at a time, the panel hidden first', async () => {
    const h = harness([banner('Mail'), banner('Messages'), banner('Calendar')]);
    const done = await h.feature.run();
    assert.deepEqual(done, { kind: 'done', hide: true });
    assert.equal(h.state.hidden, 1);
    assert.equal(h.center.pressed.length, 3);
    assert.ok(h.center.pressed.every(({ action }) => action === CLOSE));
    assert.deepEqual(h.center.shown(), []);
  });

  test('with none on screen, it says so and stays', async () => {
    const h = harness([]);
    assert.deepEqual(await h.feature.run(), {
      kind: 'done',
      hide: false,
      toast: 'No notifications to dismiss',
    });
    assert.equal(h.state.hidden, 0);
    assert.deepEqual(h.center.pressed, []);
  });

  test('refused while it is off, with nothing read or pressed', async () => {
    const h = harness([banner()], { on: false });
    await assert.rejects(h.feature.run(), /Turn on Dismiss All Notifications/);
    assert.deepEqual(h.center.pressed, []);
  });

  test('without Accessibility macOS is asked, and nothing is pressed', async () => {
    const h = harness([banner()], { trusted: false });
    await assert.rejects(h.feature.run(), /needs Accessibility/);
    assert.equal(h.state.asked, 1);
    assert.deepEqual(h.center.pressed, []);
    assert.deepEqual(h.feature.status(), { missing: ['accessibility'] });
  });

  test('refused where this Mac can’t read Notification Center', async () => {
    const h = harness([banner()], { native: false });
    await assert.rejects(h.feature.run(), new RegExp(CANT_DISMISS));
    assert.throws(() => h.feature.turningOn(), new RegExp(CANT_DISMISS));
    assert.equal(h.feature.status().problem, CANT_DISMISS);
    const unreadable = harness([banner()]);
    unreadable.center.unreadable();
    await assert.rejects(unreadable.feature.run(), /couldn’t be read/);
  });

  test('a layout not known turns it off on this macOS, with a note, until another', async () => {
    const odd = node('AXGroup', {
      subrole: 'AXNotificationCenterBanner',
      actions: ['AXPress'],
    });
    const h = harness([odd]);
    await assert.rejects(h.feature.run(), new RegExp(NOTIFICATIONS_UNKNOWN));
    assert.deepEqual(h.center.pressed, []);
    assert.equal(h.state.hidden, 0);
    assert.equal(h.feature.status().problem, NOTIFICATIONS_UNKNOWN);
    // Refused again at once, without reading.
    await assert.rejects(h.feature.run(), new RegExp(NOTIFICATIONS_UNKNOWN));
    // Another macOS is looked at afresh.
    h.state.macos = '25.0.0';
    assert.equal(h.feature.status().problem, undefined);
    await assert.rejects(h.feature.run(), new RegExp(NOTIFICATIONS_UNKNOWN));
    // Turned off and on again, it looks again too.
    h.feature.turningOn();
    assert.equal(h.feature.status().problem, undefined);
  });

  test('presses that do nothing end it, so nothing is pressed for ever', async () => {
    const h = harness([banner()]);
    h.center.stick();
    await h.feature.run();
    assert.equal(h.center.pressed.length, 3);
  });

  test('never more than its limit in one go', async () => {
    const many = Array.from({ length: MAX_DISMISSALS + 10 }, () => banner());
    const h = harness(many);
    await h.feature.run();
    assert.equal(h.center.pressed.length, MAX_DISMISSALS);
  });

  test('a second ↵ meanwhile waits for the first, and presses nothing more', async () => {
    const h = harness([banner(), banner()]);
    const [first, second] = await Promise.all([
      h.feature.run(),
      h.feature.run(),
    ]);
    assert.deepEqual(first, second);
    assert.equal(h.center.pressed.length, 2);
  });
});
