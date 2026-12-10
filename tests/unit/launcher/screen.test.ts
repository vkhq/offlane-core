// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's screen as the service reaches it: the safe answers with
// none, a screen on a connection told by events addressed to it alone, its
// answers taken only from it and only to what was asked, what it is asked
// ending in time if it never answers, and everything it held going with it.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type {
  LauncherScreenRequest,
  LauncherTopic,
} from '../../../shared/core/launcherApi';
import {
  connectionOf,
  type OwnerKey,
  pageOf,
} from '../../../shared/core/owner';
import type { Principal } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';
import { launcherTopicNames } from '../../../shared/core/launcherApi';
import { topicRules } from '../../../shared/core/topics';
import {
  MAX_OVERLAYS,
  type OverlayView,
} from '../../../shared/launcher/overlay';
import type { LauncherSettingsState } from '../../../shared/launcher/types';
import type { LauncherFace } from '../../../src/launcher';
import {
  LauncherScreens,
  MAX_PENDING,
  MAX_SELECTION,
  type ScreenNative,
} from '../../../src/launcher/screen';
import { EventRouter } from '../../../src/transport/events';

type Told = { topic: LauncherTopic; data: unknown; owner: OwnerKey };

function made(
  waits: Record<string, number> = {},
  loginReported?: () => void,
  native?: () => ScreenNative | null,
) {
  const told: Told[] = [];
  const calls: string[] = [];
  const infos: string[] = [];
  const screens = new LauncherScreens({
    loginReported,
    info: (line) => void infos.push(line),
    emit: (topic, data, owner) => void told.push({ topic, data, owner }),
    joined: () => void calls.push('joined'),
    hidden: () => void calls.push('hidden'),
    dropViews: () => void calls.push('dropViews'),
    menu: (hotkey) => ({
      hotkey,
      outputs: [],
      downloads: [],
      timers: [],
      clipboard: 'off',
      nextTimer: null,
    }),
    settings: () => ({ enabled: true }) as LauncherSettingsState,
    log: () => {},
    waits,
    firstPaintMs: 50,
    ...(native && { native }),
  });
  /** The requests made of `connection`'s screen, in order. */
  const asked = (connection: string) =>
    told
      .filter(
        (one) =>
          one.topic === 'launcher:screen' &&
          connectionOf(one.owner) === connection,
      )
      .map((one) => one.data as LauncherScreenRequest);
  const last = (connection: string) => asked(connection).at(-1);
  return { screens, told, calls, infos, asked, last, face: screens.face };
}

const idOf = (request: LauncherScreenRequest | undefined) => {
  assert.ok(request && 'id' in request);
  return request.id;
};

describe('with no screen', () => {
  test('the service gets the safe answers, and nothing is told', async () => {
    const { face, screens, told } = made();
    assert.equal(face.visible(), false);
    assert.equal(face.canPaste(), false);
    assert.equal(face.trusted(true), false);
    assert.equal(face.hotkey(), null);
    assert.deepEqual(
      face.registerHotkey('Alt+K', () => {}),
      { ok: false },
    );
    assert.equal(await face.holdHotkey('Alt+Space'), false);
    assert.deepEqual(await face.choose('files'), []);
    assert.equal(await face.selectedText(), null);
    assert.equal(await screens.carryOut([{ kind: 'hide' }]), false);
    face.publish('launcher:held', null);
    assert.deepEqual(told, []);
  });
});

describe('a screen on a connection', () => {
  test('is told what the service says, addressed to its connection alone', () => {
    const { screens, told, calls, face } = made();
    screens.attachConnection('c1');
    assert.deepEqual(calls, ['joined']);
    face.publish('launcher:held', null);
    const held = told.find((one) => one.topic === 'launcher:held');
    assert.ok(held);
    assert.equal(connectionOf(held.owner), 'c1');
    assert.equal(pageOf(held.owner), 'launcher');
    // Settings are told as it attaches.
    assert.ok(told.some((one) => one.topic === 'launcher:settings'));
  });

  test('its hotkey is held only once it says macOS gave it', async () => {
    const { screens, face, last } = made();
    screens.attachConnection('c1');
    const holding = face.holdHotkey('Alt+Space');
    screens.hotkeyResult('c1', idOf(last('c1')), true);
    assert.equal(await holding, true);
    assert.deepEqual(face.hotkey(), { accelerator: 'Alt+Space', ok: true });
    const refused = face.holdHotkey('Alt+K');
    screens.hotkeyResult('c1', idOf(last('c1')), false);
    assert.equal(await refused, false);
    assert.deepEqual(face.hotkey(), { accelerator: 'Alt+K', ok: false });
  });

  test('a request never answered ends as refused, in time', async () => {
    const { screens, face } = made({ hotkey: 20, selection: 20, effects: 20 });
    // The waits never keep a process alive by themselves; this one is kept
    // alive while they run out.
    const alive = setTimeout(() => {}, 5_000);
    try {
      screens.attachConnection('c1');
      assert.equal(await face.holdHotkey('Alt+Space'), false);
      assert.equal(await face.selectedText(), null);
      assert.equal(await screens.carryOut([{ kind: 'hide' }]), false);
    } finally {
      clearTimeout(alive);
    }
  });

  test('answers are taken only from the screen, only to what was asked, and once', async () => {
    const { screens, face, last } = made();
    screens.attachConnection('c1');
    const choosing = face.choose('files');
    const id = idOf(last('c1'));
    assert.throws(
      () => screens.chosen('c2', id, ['/a']),
      /isn't the launcher's screen/,
    );
    assert.throws(() => screens.chosen('c1', 'nope', ['/a']), /Nothing/);
    // Asked as a dialog, not answered as a hotkey.
    assert.throws(() => screens.hotkeyResult('c1', id, true), /Nothing/);
    screens.chosen('c1', id, ['/Users/someone/a.mp4']);
    assert.deepEqual(await choosing, ['/Users/someone/a.mp4']);
    assert.throws(() => screens.chosen('c1', id, ['/b']), /Nothing/);
  });

  test('what is selected comes back with its request’s id, and only then', async () => {
    const { screens, face, last } = made();
    screens.attachConnection('c1');
    const selecting = face.selectedText();
    const id = idOf(last('c1'));
    assert.throws(
      () => screens.context('c1', { selection: { id: '77', text: 'x' } }),
      /Nothing/,
    );
    screens.context('c1', { selection: { id, text: 'hello' } });
    assert.equal(await selecting, 'hello');
  });

  test('an item’s hotkey runs only once given, and is let go of only if it was', async () => {
    const { screens, face, last, asked } = made();
    screens.attachConnection('c1');
    let pressed = 0;
    const given = face.registerHotkey('Alt+K', () => (pressed += 1));
    screens.hotkeyResult('c1', idOf(last('c1')), true);
    assert.equal(await given.settled, true);
    screens.hotkeyPressed('c1', 'Alt+K');
    assert.equal(pressed, 1);
    assert.throws(() => screens.hotkeyPressed('c1', 'Alt+J'), /No item/);
    assert.throws(
      () => screens.hotkeyPressed('c2', 'Alt+K'),
      /isn't the launcher's screen/,
    );

    const refused = face.registerHotkey('Alt+Space', () => (pressed += 1));
    screens.hotkeyResult('c1', idOf(last('c1')), false);
    assert.equal(await refused.settled, false);
    assert.throws(() => screens.hotkeyPressed('c1', 'Alt+Space'), /No item/);
    // Not given, it may be another's (the panel's own): never let go of.
    const before = asked('c1').length;
    face.unregisterHotkey('Alt+Space');
    assert.equal(asked('c1').length, before);
    face.unregisterHotkey('Alt+K');
    assert.deepEqual(last('c1'), {
      request: 'unregisterHotkey',
      accelerator: 'Alt+K',
    });
    assert.throws(() => screens.hotkeyPressed('c1', 'Alt+K'), /No item/);
  });

  test('says what it knows, and until then the safe answers stand', () => {
    const { screens, face } = made();
    screens.attachConnection('c1');
    assert.equal(face.trusted(false), false);
    assert.equal(face.canPaste(), false);
    assert.equal(face.openAtLogin(), null);
    screens.context('c1', {
      trusted: true,
      canPaste: true,
      pasteReady: true,
      openAtLogin: 'on',
      menuBar: true,
    });
    assert.equal(face.trusted(false), true);
    assert.equal(face.canPaste(), true);
    assert.equal(face.pasteReady(), true);
    assert.equal(face.openAtLogin(), 'on');
    assert.equal(face.menuBarShown(), true);
    // Another connection's say is refused, and changes nothing.
    assert.throws(() => screens.context('c2', { trusted: false }));
    assert.equal(face.trusted(false), true);
  });

  test('says when it reports Start at Login, so the first-run default can look; nothing else does', () => {
    const seen: (string | null)[] = [];
    const { screens, face, last } = made({}, () =>
      seen.push(face.openAtLogin()),
    );
    screens.attachConnection('c1');
    screens.context('c1', { trusted: true, menuBar: true });
    assert.deepEqual(seen, []);
    screens.context('c1', { openAtLogin: 'off' });
    screens.context('c1', { openAtLogin: 'needs-approval' });
    assert.deepEqual(seen, ['off', 'needs-approval']);
    // Another connection's say is refused before anything is told.
    assert.throws(() => screens.context('c2', { openAtLogin: 'on' }));
    assert.deepEqual(seen, ['off', 'needs-approval']);
    // Turning it on is asked of the screen.
    face.setOpenAtLogin(true);
    assert.deepEqual(last('c1'), { request: 'openAtLogin', on: true });
  });

  test('a first-run default that fails is only logged', () => {
    const { screens } = made({}, () => {
      throw new Error('no note');
    });
    screens.attachConnection('c1');
    assert.doesNotThrow(() => screens.context('c1', { openAtLogin: 'off' }));
  });

  test('its panel shows and hides as it says, never as another connection says', () => {
    const { screens, face } = made();
    screens.attachConnection('c1');
    screens.shown('c2', true);
    assert.equal(face.visible(), false);
    screens.shown('c1', true);
    assert.equal(face.visible(), true);
    screens.shown('c1', false);
    assert.equal(face.visible(), false);
  });

  test('work waiting for the first frame goes once it is drawn, or after a while', async () => {
    const { screens, face } = made();
    screens.attachConnection('c1');
    const ran: string[] = [];
    face.afterFirstPaint(() => ran.push('first'));
    assert.equal(ran.length, 0);
    screens.context('c1', { firstPaint: true });
    assert.deepEqual(ran, ['first']);
    face.afterFirstPaint(() => ran.push('after'));
    assert.deepEqual(ran, ['first', 'after']);

    const other = made();
    other.screens.attachConnection('c2');
    let late = false;
    other.face.afterFirstPaint(() => (late = true));
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(late, true);
  });

  test('a screen that never answers holds only so much', async () => {
    const { screens } = made();
    screens.attachConnection('c1');
    const waiting = Array.from({ length: MAX_PENDING + 1 }, () =>
      screens.carryOut([{ kind: 'beep' }]),
    );
    // The oldest goes first, as refused.
    assert.equal(await waiting[0], false);
  });

  test('the menu is told with the hotkey macOS gave', async () => {
    const { screens, face, told, last } = made();
    screens.attachConnection('c1');
    const holding = face.holdHotkey('Alt+Space');
    screens.hotkeyResult('c1', idOf(last('c1')), true);
    await holding;
    face.syncMenuBar();
    const menu = told.filter((one) => one.topic === 'launcher:menu').at(-1);
    assert.ok(menu);
    assert.equal((menu.data as { hotkey: string }).hotkey, 'Alt+Space');
  });
});

/** The core's native part as the tests set it: whether Accessibility is
 *  allowed, whether a password field has the keys, what is selected. */
function fakeNative() {
  const state = {
    access: 'granted' as unknown,
    secure: false,
    front: { pid: 501, bundleId: 'app.text', name: 'Text' } as {
      pid: number;
      bundleId: string;
      name: string;
    } | null,
    selected: 'picked' as string | null,
    fails: false,
  };
  const read: number[] = [];
  const native: ScreenNative = {
    probeStatus: (permission) => {
      if (state.fails) throw new Error('gone');
      return permission === 'accessibility' ? state.access : 'unknown';
    },
    secureInput: () => {
      if (state.fails) throw new Error('gone');
      return state.secure;
    },
    frontmostApp: () => state.front,
    selectedText: (pid) => {
      read.push(pid);
      if (state.fails) throw new Error('gone');
      return state.selected;
    },
  };
  return { state, read, native };
}

describe('the native launcher’s screen, which borrows the core’s Accessibility', () => {
  /** A native screen attached, with the core's native part given. */
  const native = (part: ScreenNative | null = fakeNative().native) => {
    const all = made({}, undefined, () => part);
    all.screens.attachConnection('n1', 'native');
    return all;
  };
  const answers = (face: LauncherFace) => ({
    canPaste: face.canPaste(),
    pasteReady: face.pasteReady(),
    trusted: face.trusted(false),
  });

  test('can paste, and is trusted, as the core is', () => {
    const fake = fakeNative();
    const { face } = native(fake.native);
    assert.deepEqual(answers(face), {
      canPaste: true,
      pasteReady: true,
      trusted: true,
    });
  });

  test('is told no paste can be made while the core isn’t allowed', () => {
    for (const access of ['denied', 'unasked', undefined, true, 'Granted']) {
      const fake = fakeNative();
      fake.state.access = access;
      const { face } = native(fake.native);
      assert.deepEqual(
        answers(face),
        { canPaste: false, pasteReady: false, trusted: false },
        String(access),
      );
    }
  });

  test('isn’t ready to paste while a password field has the keys', () => {
    const fake = fakeNative();
    fake.state.secure = true;
    const { face } = native(fake.native);
    assert.deepEqual(answers(face), {
      canPaste: true,
      pasteReady: false,
      trusted: true,
    });
  });

  test('with no native part, as in the tests’ hidden mode, nothing can be pasted', async () => {
    const { face, screens, asked } = native(null);
    assert.deepEqual(answers(face), {
      canPaste: false,
      pasteReady: false,
      trusted: false,
    });
    // What the screen says of itself changes none of it.
    screens.context('n1', { canPaste: true, pasteReady: true, trusted: true });
    assert.deepEqual(answers(face), {
      canPaste: false,
      pasteReady: false,
      trusted: false,
    });
    assert.equal(await face.selectedText(), null);
    assert.equal(
      asked('n1').some((one) => one.request === 'selection'),
      false,
    );
  });

  test('a native part that fails says no, and nothing else', async () => {
    const fake = fakeNative();
    fake.state.fails = true;
    const { face } = native(fake.native);
    assert.deepEqual(answers(face), {
      canPaste: false,
      pasteReady: false,
      trusted: false,
    });
    assert.equal(await face.selectedText(), null);
    const throwing = made({}, undefined, () => {
      throw new Error('not loaded');
    });
    throwing.screens.attachConnection('n2', 'native');
    assert.equal(throwing.face.pasteReady(), false);
    assert.equal(await throwing.face.selectedText(), null);
  });

  test('what it says of pasting is never taken', () => {
    const fake = fakeNative();
    fake.state.access = 'denied';
    const { face, screens } = native(fake.native);
    screens.context('n1', { canPaste: true, pasteReady: true, trusted: true });
    assert.deepEqual(answers(face), {
      canPaste: false,
      pasteReady: false,
      trusted: false,
    });
    fake.state.access = 'granted';
    screens.context('n1', {
      canPaste: false,
      pasteReady: false,
      trusted: false,
    });
    assert.deepEqual(answers(face), {
      canPaste: true,
      pasteReady: true,
      trusted: true,
    });
  });

  test('being asked to ask for Accessibility still asks the screen', () => {
    const { face, last } = native(fakeNative().native);
    assert.equal(face.trusted(true), true);
    assert.deepEqual(last('n1'), { request: 'askAccessibility' });
  });

  test('what is selected is read by the core, from the app in front, and the screen is never asked', async () => {
    const fake = fakeNative();
    const { face, asked } = native(fake.native);
    assert.equal(await face.selectedText(), 'picked');
    assert.deepEqual(fake.read, [501]);
    assert.equal(
      asked('n1').some((one) => one.request === 'selection'),
      false,
    );
  });

  test('nothing selected is read while the core isn’t allowed, and a failure or too much is nothing', async () => {
    const fake = fakeNative();
    const { face } = native(fake.native);
    fake.state.access = 'denied';
    assert.equal(await face.selectedText(), null);
    assert.deepEqual(fake.read, []);
    fake.state.access = 'granted';
    fake.state.front = null;
    assert.equal(await face.selectedText(), null);
    fake.state.front = { pid: 7, bundleId: 'b', name: 'B' };
    fake.state.selected = null;
    assert.equal(await face.selectedText(), null);
    fake.state.selected = 'x'.repeat(MAX_SELECTION);
    assert.equal(await face.selectedText(), 'x'.repeat(MAX_SELECTION));
    fake.state.selected = 'x'.repeat(MAX_SELECTION + 1);
    assert.equal(await face.selectedText(), null);
    fake.state.selected = 'fine';
    const reads = fake.read.length;
    fake.state.fails = true;
    assert.equal(await face.selectedText(), null);
    assert.equal(fake.read.length, reads);
  });

  test('once its connection closes, the safe answers stand', async () => {
    const fake = fakeNative();
    const { face, screens } = native(fake.native);
    screens.forgetConnection('n1');
    assert.deepEqual(answers(face), {
      canPaste: false,
      pasteReady: false,
      trusted: false,
    });
    assert.equal(await face.selectedText(), null);
    assert.deepEqual(fake.read, []);
  });

  test('the desktop app’s screen still says for itself, and is asked what is selected', async () => {
    const fake = fakeNative();
    fake.state.access = 'denied';
    const { face, screens, last } = made({}, undefined, () => fake.native);
    screens.attachConnection('c1', 'classic');
    screens.context('c1', { canPaste: true, pasteReady: true, trusted: true });
    assert.deepEqual(answers(face), {
      canPaste: true,
      pasteReady: true,
      trusted: true,
    });
    const selecting = face.selectedText();
    const request = last('c1');
    assert.equal(request?.request, 'selection');
    screens.context('c1', { selection: { id: idOf(request), text: 'mine' } });
    assert.equal(await selecting, 'mine');
    assert.deepEqual(fake.read, []);
  });
});

describe('a screen going', () => {
  test('a second replaces the first, which is told it is detached', () => {
    const { screens, told, calls } = made();
    screens.attachConnection('c1');
    screens.attachConnection('c2');
    const detached = told.filter((one) => one.topic === 'launcher:detached');
    assert.equal(detached.length, 1);
    assert.equal(connectionOf(detached[0].owner), 'c1');
    assert.deepEqual(calls, ['joined', 'joined']);
    assert.equal(screens.isScreen('c1'), false);
    assert.equal(screens.isScreen('c2'), true);
  });

  test('one that attaches again starts afresh, and isn’t told it is detached', () => {
    const { screens, told, face } = made();
    screens.attachConnection('c1');
    screens.context('c1', { trusted: true });
    screens.attachConnection('c1');
    assert.equal(
      told.some((one) => one.topic === 'launcher:detached'),
      false,
    );
    assert.equal(face.trusted(false), false);
    assert.equal(screens.isScreen('c1'), true);
  });

  test('its connection closing lets go of all it held, and ends what it was asked', async () => {
    const { screens, face, calls, last } = made();
    screens.attachConnection('c1');
    screens.shown('c1', true);
    screens.context('c1', { trusted: true, canPaste: true });
    const given = face.registerHotkey('Alt+K', () => {});
    screens.hotkeyResult('c1', idOf(last('c1')), true);
    await given.settled;
    const choosing = face.choose('app');
    const selecting = face.selectedText();
    const pasting = screens.carryOut([
      { kind: 'paste', content: { text: 'x' } },
    ]);

    screens.forgetConnection('c2');
    assert.equal(screens.isScreen('c1'), true);
    screens.forgetConnection('c1');
    assert.deepEqual(await choosing, []);
    assert.equal(await selecting, null);
    assert.equal(await pasting, false);
    assert.equal(face.trusted(false), false);
    assert.equal(face.canPaste(), false);
    assert.equal(face.visible(), false);
    assert.equal(face.hotkey(), null);
    // It showed, so what was found for that show is forgotten.
    assert.deepEqual(calls, ['joined', 'hidden']);
    assert.throws(
      () => screens.hotkeyPressed('c1', 'Alt+K'),
      /isn't the launcher's screen/,
    );
  });

  test('the core stopping lets the screen go first, and none attaches after', async () => {
    const { screens, face, calls } = made();
    screens.attachConnection('c1');
    screens.shown('c1', true);
    const choosing = face.choose('scripts-folder');
    screens.close();
    assert.deepEqual(await choosing, []);
    assert.equal(screens.isScreen('c1'), false);
    // The service clears its own panel as it stops.
    assert.deepEqual(calls, ['joined']);
    assert.throws(() => screens.attachConnection('c2'), /closing/);
    screens.attach({} as LauncherFace, async () => true);
    assert.deepEqual(calls, ['joined']);
  });

  test('the screen in this process attaching again is not started again', () => {
    const { screens, calls } = made();
    const face = {
      publish: () => {},
      visible: () => false,
    } as unknown as LauncherFace;
    screens.attach(face, async () => true);
    screens.attach(face, async () => true);
    assert.deepEqual(calls, ['joined']);
    // Another screen in this process still replaces it.
    screens.attach({ ...face }, async () => true);
    assert.deepEqual(calls, ['joined', 'joined']);
  });

  test('the screen in this process is told it was replaced, as its own face hears', () => {
    const { screens } = made();
    const told: string[] = [];
    const face = {
      publish: (channel: string) => void told.push(channel),
      visible: () => false,
    } as unknown as LauncherFace;
    screens.attach(face, async () => true);
    screens.attachConnection('c1');
    assert.ok(told.includes('launcher:detached'));
  });
});

/** Whether a promise has settled once all that is due now has run: what
 *  it gives, or WAITING if it is still waiting (on a timer, say). */
const WAITING = Symbol('waiting');
const soon = <T>(promise: Promise<T>) =>
  Promise.race([
    promise,
    new Promise<typeof WAITING>((resolve) => setImmediate(resolve, WAITING)),
  ]);

describe('runs, by the screen whose connection made them', () => {
  /** The native launcher attached first, and the desktop app's screen
   *  after it, as the app takes the screen back when it connects. */
  const both = (fake = fakeNative()) => {
    const all = made({}, undefined, () => fake.native);
    all.screens.attachConnection('n1', 'native');
    all.screens.attachConnection('c1', 'classic');
    return { ...all, fake };
  };
  const effectsOf = (requests: LauncherScreenRequest[]) =>
    requests.filter((one) => one.request === 'effects');

  test('a native run’s hide goes to the native screen, and is answered at once, though the desktop app’s attached after', async () => {
    const { screens, face, asked, fake, told } = both();
    // The native screen was told it was replaced, as before.
    assert.ok(
      told.some(
        (one) =>
          one.topic === 'launcher:detached' && connectionOf(one.owner) === 'n1',
      ),
    );
    const ran = screens.runFor('n1', async () => {
      const hiding = screens.carryOut([{ kind: 'hide' }]);
      const request = asked('n1').at(-1);
      assert.deepEqual(request?.request === 'effects' && request.effects, [
        { kind: 'hide' },
      ]);
      screens.carriedOut('n1', idOf(request), true);
      return { hid: await hiding, selected: await face.selectedText() };
    });
    assert.deepEqual(await soon(ran), { hid: true, selected: 'picked' });
    // What is selected is read by the core, and neither screen is asked.
    assert.deepEqual(fake.read, [501]);
    assert.deepEqual(
      asked('c1').filter(
        (one) => one.request === 'effects' || one.request === 'selection',
      ),
      [],
    );
    assert.equal(
      asked('n1').some((one) => one.request === 'selection'),
      false,
    );
  });

  test('what a run asked is still answered by its screen once another attaches; what wasn’t a run’s ends', async () => {
    const { screens, face, last } = made(
      {},
      undefined,
      () => fakeNative().native,
    );
    screens.attachConnection('n1', 'native');
    const choosing = face.choose('files');
    const ran = screens.runFor('n1', () =>
      screens.carryOut([{ kind: 'paste', content: { text: 'x' } }]),
    );
    const id = idOf(last('n1'));
    screens.attachConnection('c1');
    assert.deepEqual(await choosing, []);
    assert.equal(await soon(ran), WAITING);
    // Another connection can't answer for it, nor it for another's.
    assert.throws(() => screens.carriedOut('c1', id, true), /Nothing/);
    assert.throws(() => screens.carriedOut('x9', id, true), /isn't/);
    screens.carriedOut('n1', id, true);
    assert.equal(await ran, true);
    assert.throws(() => screens.carriedOut('n1', id, true), /Nothing/);
  });

  test('a desktop app run, once the native screen attached after it, asks its own screen what is selected', async () => {
    const fake = fakeNative();
    const { screens, face, last } = made({}, undefined, () => fake.native);
    screens.attachConnection('c1');
    screens.context('c1', { canPaste: true, pasteReady: true, trusted: true });
    screens.attachConnection('n1', 'native');
    fake.state.access = 'denied';
    const ran = screens.runFor('c1', async () => ({
      ready: face.pasteReady(),
      selected: await face.selectedText(),
    }));
    const request = last('c1');
    assert.equal(request?.request, 'selection');
    // Only the answer is taken from a screen replaced: what it says of
    // itself is refused, with or without one.
    assert.throws(
      () => screens.context('c1', { visible: true }),
      /isn't the launcher's screen/,
    );
    screens.context('c1', {
      visible: true,
      selection: { id: idOf(request), text: 'mine' },
    });
    assert.deepEqual(await ran, { ready: true, selected: 'mine' });
    assert.equal(face.visible(), false);
    assert.deepEqual(fake.read, []);
  });

  test('a run whose screen has gone is answered at once with the safe answers, never by the screen of the moment', async (t) => {
    // Nothing may wait out a request's time: with the clock stopped, a
    // wait would never end.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { screens, face, asked, infos } = both();
    let go = () => {};
    const gate = new Promise<void>((resolve) => (go = resolve));
    const ran = screens.runFor('n1', async () => {
      await gate;
      return {
        hid: await screens.carryOut([{ kind: 'hide' }]),
        selected: await face.selectedText(),
        canPaste: face.canPaste(),
        ready: face.pasteReady(),
        trusted: face.trusted(true),
      };
    });
    screens.forgetConnection('n1');
    go();
    assert.deepEqual(await soon(ran), {
      hid: false,
      selected: null,
      canPaste: false,
      ready: false,
      trusted: false,
    });
    assert.deepEqual(effectsOf(asked('c1')), []);
    assert.deepEqual(asked('c1'), []);
    assert.equal(
      infos.filter((line) => /run's screen has gone/.test(line)).length,
      2,
    );
  });

  test('a run’s request waiting as its screen goes, attaches again or the core stops, ends at once', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const going of ['closes', 'attaches again', 'core stops'] as const) {
      const { screens, asked } = both();
      const ran = screens.runFor('n1', () =>
        screens.carryOut([{ kind: 'hide' }]),
      );
      assert.equal(effectsOf(asked('n1')).length, 1, going);
      if (going === 'closes') screens.forgetConnection('n1');
      if (going === 'attaches again') screens.attachConnection('n1', 'native');
      if (going === 'core stops') screens.close();
      assert.equal(await soon(ran), false, going);
      // The screen started afresh is never asked for the old one's run.
      assert.equal(effectsOf(asked('n1')).length, 1, going);
      assert.deepEqual(effectsOf(asked('c1')), [], going);
    }
  });

  test('during a native run, whether a paste can be made is the core’s own, even with the desktop app’s screen current', async () => {
    const { screens, face, fake } = both();
    screens.context('c1', {
      canPaste: false,
      pasteReady: false,
      trusted: false,
    });
    const inRun = () =>
      screens.runFor('n1', () => ({
        canPaste: face.canPaste(),
        ready: face.pasteReady(),
        trusted: face.trusted(false),
      }));
    assert.deepEqual(inRun(), { canPaste: true, ready: true, trusted: true });
    fake.state.secure = true;
    assert.deepEqual(inRun(), { canPaste: true, ready: false, trusted: true });
    fake.state.access = 'denied';
    assert.deepEqual(inRun(), {
      canPaste: false,
      ready: false,
      trusted: false,
    });
    // Outside a run, the desktop app's screen says for itself.
    fake.state.access = 'granted';
    fake.state.secure = false;
    screens.context('c1', { pasteReady: true });
    assert.equal(face.pasteReady(), true);
    screens.context('c1', { pasteReady: false });
    assert.equal(face.pasteReady(), false);
  });

  test('outside a run, and for a connection that is no screen, the screen of the moment is asked', async () => {
    const { screens, face, asked, last } = both();
    const outside = screens.carryOut([{ kind: 'hide' }]);
    screens.carriedOut('c1', idOf(last('c1')), true);
    assert.equal(await outside, true);
    // The app's page on a connection of its own.
    const page = screens.runFor('p1', () => face.selectedText());
    assert.equal(last('c1')?.request, 'selection');
    screens.context('c1', { selection: { id: idOf(last('c1')), text: 'p' } });
    assert.equal(await page, 'p');
    // Work a run left behind (a timer it set) goes on after it answered:
    // that is no longer the run's.
    let later: Promise<boolean> | null = null;
    screens.runFor('n1', () => {
      setImmediate(() => {
        later = screens.carryOut([{ kind: 'sound', sound: 'listen-stop' }]);
      });
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(later);
    assert.equal(effectsOf(asked('c1')).length, 2);
    assert.deepEqual(effectsOf(asked('n1')), []);
    screens.carriedOut('c1', idOf(last('c1')), true);
    assert.equal(await later, true);
  });

  test('what a run gives back or throws is its caller’s, and a run that threw is over', async () => {
    const { screens, last, asked } = both();
    assert.equal(
      screens.runFor('n1', () => 7),
      7,
    );
    assert.throws(
      () =>
        screens.runFor('n1', () => {
          throw new Error('no');
        }),
      /no/,
    );
    await assert.rejects(
      screens.runFor('n1', async () => {
        throw new Error('later');
      }),
      /later/,
    );
    // None of them is under way: this goes to the screen of the moment.
    void screens.carryOut([{ kind: 'hide' }]);
    assert.equal(last('c1')?.request, 'effects');
    assert.deepEqual(effectsOf(asked('n1')), []);
  });

  test('the log says when the screen changes, from which launcher to which', () => {
    const { screens, infos } = made();
    screens.attachConnection('n1', 'native');
    screens.attachConnection('c1');
    // One replaced going changes nothing current.
    screens.forgetConnection('n1');
    screens.forgetConnection('c1');
    assert.deepEqual(infos, [
      '[launcher] The screen is now native, was none.',
      '[launcher] The screen is now classic, was native.',
      '[launcher] The screen is now none, was classic.',
    ]);
  });
});

describe('a connection that detaches', () => {
  /** The desktop app's screen attached first, and the native launcher's
   *  after it, as when the app stands down for the native launcher. */
  const standing = () => {
    const all = made({}, undefined, () => fakeNative().native);
    all.screens.attachConnection('c1', 'classic');
    all.screens.attachConnection('n1', 'native');
    return all;
  };
  const effectsOf = (requests: LauncherScreenRequest[]) =>
    requests.filter((one) => one.request === 'effects');

  test('asks the screen of the moment in its runs from then on, and doesn’t wait', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { screens, asked, last, infos } = standing();
    // Still a screen, its runs ask it, though it shows no panel.
    void screens.runFor('c1', () => screens.carryOut([{ kind: 'show' }]));
    assert.equal(effectsOf(asked('c1')).length, 1);
    const changes = infos.length;
    screens.detachConnection('c1');
    // The native launcher stays the screen of the moment.
    assert.equal(screens.kind(), 'native');
    assert.equal(screens.isScreen('n1'), true);
    assert.equal(infos.length, changes);
    const ran = screens.runFor('c1', () =>
      screens.carryOut([{ kind: 'show' }]),
    );
    const request = last('n1');
    assert.deepEqual(request?.request === 'effects' && request.effects, [
      { kind: 'show' },
    ]);
    screens.carriedOut('n1', idOf(request), true);
    assert.equal(await soon(ran), true);
    assert.equal(effectsOf(asked('c1')).length, 1);
    // It may no longer answer as a screen.
    assert.throws(
      () => screens.carriedOut('c1', 'x', true),
      /isn't the launcher's screen/,
    );
  });

  test('one that isn’t a screen changes nothing', () => {
    const { screens, told, calls, infos } = made();
    screens.attachConnection('c1');
    const before = { told: told.length, calls: [...calls], infos: [...infos] };
    screens.detachConnection('x9');
    screens.detachConnection('c1x');
    assert.equal(screens.kind(), 'classic');
    assert.equal(screens.isScreen('c1'), true);
    assert.equal(told.length, before.told);
    assert.deepEqual(calls, before.calls);
    assert.deepEqual(infos, before.infos);
    // Nor does one that has detached already, a second time.
    screens.detachConnection('c1');
    const after = { told: told.length, calls: [...calls], infos: [...infos] };
    screens.detachConnection('c1');
    assert.deepEqual(
      { told: told.length, calls: [...calls], infos: [...infos] },
      after,
    );
  });

  test('the screen of the moment detaching leaves none, and may attach again', async () => {
    const { screens, face, told, calls, infos } = made();
    screens.attachConnection('n1', 'native');
    screens.attachConnection('c1');
    screens.shown('c1', true);
    screens.detachConnection('c1');
    assert.equal(screens.kind(), null);
    assert.equal(screens.isScreen('c1'), false);
    assert.equal(face.visible(), false);
    // Its panel showed: what it showed for is cleared, as when it goes.
    assert.equal(calls.at(-1), 'hidden');
    assert.equal(
      infos.at(-1),
      '[launcher] The screen is now none, was classic.',
    );
    // It asked for this, so it isn't told it was replaced.
    assert.equal(
      told.some(
        (one) =>
          one.topic === 'launcher:detached' && connectionOf(one.owner) === 'c1',
      ),
      false,
    );
    assert.equal(await soon(screens.carryOut([{ kind: 'hide' }])), false);
    assert.throws(
      () => screens.context('c1', { visible: true }),
      /isn't the launcher's screen/,
    );
    screens.attachConnection('c1');
    assert.equal(screens.kind(), 'classic');
    assert.equal(
      infos.at(-1),
      '[launcher] The screen is now classic, was none.',
    );
  });

  test('a run of its own already under way ends with the safe answers', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const current of [false, true]) {
      const { screens, face, asked } = made(
        {},
        undefined,
        () => fakeNative().native,
      );
      screens.attachConnection('c1');
      screens.context('c1', {
        canPaste: true,
        pasteReady: true,
        trusted: true,
      });
      // Replaced, its runs still ask it what it said.
      if (!current) screens.attachConnection('n1', 'native');
      let go = () => {};
      const gate = new Promise<void>((resolve) => (go = resolve));
      const waiting = screens.runFor('c1', () =>
        screens.carryOut([{ kind: 'hide' }]),
      );
      const ran = screens.runFor('c1', async () => {
        await gate;
        return {
          hid: await screens.carryOut([{ kind: 'hide' }]),
          selected: await face.selectedText(),
          canPaste: face.canPaste(),
          ready: face.pasteReady(),
          trusted: face.trusted(false),
        };
      });
      screens.detachConnection('c1');
      go();
      assert.equal(await soon(waiting), false, `current: ${current}`);
      assert.deepEqual(
        await soon(ran),
        {
          hid: false,
          selected: null,
          canPaste: false,
          ready: false,
          trusted: false,
        },
        `current: ${current}`,
      );
      // Only what was asked before it detached went to it, and nothing to
      // the native launcher.
      assert.equal(effectsOf(asked('c1')).length, 1, `current: ${current}`);
      assert.deepEqual(effectsOf(asked('n1')), [], `current: ${current}`);
    }
  });
});

describe('the views and the search, by connection', () => {
  test('go when the connection that used them closes, and not before', () => {
    const { screens, calls } = made();
    screens.usesViews('c1');
    screens.usesViews('c1');
    assert.deepEqual(calls, []);
    // Another connection going changes nothing of c1's.
    screens.forgetConnection('c2');
    assert.deepEqual(calls, []);
    screens.forgetConnection('c1');
    assert.deepEqual(calls, ['dropViews']);
    // Once only: c1 holds nothing now.
    screens.forgetConnection('c1');
    assert.deepEqual(calls, ['dropViews']);
  });

  test('are the last connection’s that used them, and go only with it', () => {
    const { screens, calls } = made();
    screens.usesViews('c1');
    screens.usesViews('c2');
    // Taken over, nothing is dropped: they are c2's now.
    assert.deepEqual(calls, []);
    screens.forgetConnection('c1');
    assert.deepEqual(calls, []);
    screens.forgetConnection('c2');
    assert.deepEqual(calls, ['dropViews']);
  });

  test('a connection that never used them drops nothing as it goes', () => {
    const { screens, calls } = made();
    screens.forgetConnection('c1');
    assert.deepEqual(calls, []);
  });

  test('the screen going with its panel up clears the panel, and its views', () => {
    const { screens, calls } = made();
    screens.attachConnection('c1');
    screens.shown('c1', true);
    screens.usesViews('c1');
    screens.forgetConnection('c1');
    assert.deepEqual(calls, ['joined', 'hidden', 'dropViews']);
  });
});

describe('the launcher’s topics', () => {
  const holder = (principal: Principal, held: Scope[]) => ({
    connection: 'c1',
    principal,
    scopes: new Set(held),
  });
  const sink = { closed: false, unsent: 0, send: () => true };

  test('every one needs the launcher scope, and the screen’s requests are never merged', () => {
    for (const topic of launcherTopicNames) {
      assert.equal(topicRules[topic].scope, 'launcher', topic);
    }
    assert.equal(topicRules['launcher:screen'].kind, 'stream');
    assert.equal(topicRules['launcher:detached'].kind, 'stream');
  });

  const refused: [string, ReturnType<typeof holder>][] = [
    [
      'the app without it',
      holder(
        { kind: 'app' },
        scopes.filter((scope) => scope !== 'launcher'),
      ),
    ],
    [
      'a grant handed every scope',
      holder({ kind: 'grant', grant: 'g', name: 'G' }, [...scopes]),
    ],
  ];
  for (const [who, follower] of refused) {
    test(`are refused to ${who}`, () => {
      const router = new EventRouter();
      const events = router.attach(follower, sink);
      for (const topic of [
        'launcher:screen',
        'launcher:detached',
        'launcher:settings',
        'launcher:menu',
      ]) {
        const outcome = events.call('subscribe', { topics: [topic] });
        assert.ok(outcome && 'error' in outcome, topic);
        assert.equal(outcome.error.code, -32003, topic);
      }
    });
  }

  test('an event addressed to the screen reaches it, and no other follower', () => {
    const router = new EventRouter();
    const heard: Record<string, unknown[]> = { c1: [], c2: [] };
    for (const connection of ['c1', 'c2']) {
      const events = router.attach(
        { connection, principal: { kind: 'app' }, scopes: new Set(scopes) },
        {
          closed: false,
          unsent: 0,
          send: (message: unknown) => {
            heard[connection].push(message);
            return true;
          },
        },
      );
      events.call('subscribe', { topics: ['launcher:screen'] });
    }
    router.publish({
      topic: 'launcher:screen',
      data: { request: 'turnOn' },
      owner: 'c2:launcher' as OwnerKey,
    });
    assert.equal(heard.c1.length, 0);
    assert.equal(heard.c2.length, 1);
  });
});

describe('overlays', () => {
  const note: OverlayView = {
    type: 'overlay',
    id: 'note',
    place: { at: 'pointer' },
    content: { kind: 'hud', title: 'Copied #e5432a' },
    clickThrough: true,
    ms: 500,
  };
  const choice: OverlayView = {
    type: 'overlay',
    id: 'choice',
    place: { at: 'centre' },
    content: {
      kind: 'list',
      items: [
        { id: 'a', title: 'First' },
        { id: 'b', title: 'Second' },
      ],
    },
    clickThrough: false,
  };

  test('with no screen, none is shown and nothing is told', () => {
    const { face, told } = made();
    assert.equal(face.showOverlay?.(note), false);
    face.hideOverlay?.('note');
    assert.deepEqual(told, []);
  });

  test('are asked of the screen alone, as the screen reads them', () => {
    const { screens, face, last, told } = made();
    screens.attachConnection('c1');
    assert.equal(face.showOverlay?.(note), true);
    assert.deepEqual(last('c1'), { request: 'overlay', view: note });
    assert.ok(
      told
        .filter((one) => one.topic === 'launcher:screen')
        .every((one) => connectionOf(one.owner) === 'c1'),
    );
    face.hideOverlay?.('note');
    assert.deepEqual(last('c1'), { request: 'overlayHide', id: 'note' });
  });

  test('one a screen would refuse isn’t asked for, and one not shown isn’t hidden', () => {
    const { screens, face, asked } = made();
    screens.attachConnection('c1');
    const before = asked('c1').length;
    const outline = { ...note, content: { kind: 'frame' } } as OverlayView;
    assert.equal(face.showOverlay?.(outline), false);
    face.hideOverlay?.('never');
    assert.equal(asked('c1').length, before);
  });

  test('a press is taken only from the screen, where clicks are taken, on a row listed', () => {
    const { screens, face } = made();
    screens.attachConnection('c1');
    const pressed: (string | null)[] = [];
    face.showOverlay?.(choice, (itemId) => pressed.push(itemId));
    face.showOverlay?.(note, (itemId) => pressed.push(`note ${itemId}`));
    screens.overlayPressed('c1', 'choice', 'b');
    screens.overlayPressed('c1', 'choice', null);
    assert.deepEqual(pressed, ['b', null]);
    assert.throws(
      () => screens.overlayPressed('c2', 'choice', 'a'),
      /isn't the launcher's screen/,
    );
    assert.throws(
      () => screens.overlayPressed('c1', 'choice', 'z'),
      /takes no press/,
    );
    // Clicks go through the note: it can't have been pressed.
    assert.throws(
      () => screens.overlayPressed('c1', 'note', null),
      /takes no press/,
    );
    assert.throws(
      () => screens.overlayPressed('c1', 'gone', null),
      /No overlay/,
    );
    assert.deepEqual(pressed, ['b', null]);
  });

  test('a key or a drag is taken only from the screen, for a grid it shows', () => {
    const { screens, face, last } = made();
    screens.attachConnection('c1');
    const grid: OverlayView = {
      type: 'overlay',
      id: 'window-grid',
      place: { frame: { x: 0, y: 25, width: 1440, height: 805 } },
      content: {
        kind: 'grid',
        columns: 6,
        rows: 4,
        selected: { column: 1, row: 1, columns: 2, rows: 1 },
        title: 'Drag across the cells',
      },
      clickThrough: false,
    };
    const inputs: unknown[] = [];
    assert.equal(
      face.showOverlay?.(grid, undefined, (input) => inputs.push(input)),
      true,
    );
    assert.deepEqual(last('c1'), { request: 'overlay', view: grid });
    face.showOverlay?.(
      choice,
      () => undefined,
      (input) => inputs.push(input),
    );
    screens.overlayInput('c1', 'window-grid', { key: 'left', shift: false });
    screens.overlayInput('c1', 'window-grid', { drag: 'end', x: 10, y: 40 });
    assert.deepEqual(inputs, [
      { key: 'left', shift: false },
      { drag: 'end', x: 10, y: 40 },
    ]);
    assert.throws(
      () => screens.overlayInput('c2', 'window-grid', { key: 'enter' }),
      /isn't the launcher's screen/,
    );
    // A list takes presses, not keys; a grid takes keys, not presses.
    assert.throws(
      () => screens.overlayInput('c1', 'choice', { key: 'enter' }),
      /takes no keys/,
    );
    assert.throws(
      () => screens.overlayPressed('c1', 'window-grid', null),
      /takes no press/,
    );
    face.hideOverlay?.('window-grid');
    assert.throws(
      () => screens.overlayInput('c1', 'window-grid', { key: 'enter' }),
      /No overlay/,
    );
    assert.equal(inputs.length, 2);
  });

  test('one hidden, or replaced by another with its id, takes no press for the old', () => {
    const { screens, face } = made();
    screens.attachConnection('c1');
    const pressed: string[] = [];
    face.showOverlay?.(choice, () => pressed.push('old'));
    face.showOverlay?.(choice, () => pressed.push('new'));
    screens.overlayPressed('c1', 'choice', 'a');
    assert.deepEqual(pressed, ['new']);
    face.hideOverlay?.('choice');
    assert.throws(
      () => screens.overlayPressed('c1', 'choice', 'a'),
      /No overlay/,
    );
  });

  test('one whose time is up is forgotten, as the screen takes it away', async () => {
    const { screens, face } = made();
    screens.attachConnection('c1');
    face.showOverlay?.({ ...choice, ms: 300 });
    screens.overlayPressed('c1', 'choice', 'a');
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.throws(
      () => screens.overlayPressed('c1', 'choice', 'a'),
      /No overlay/,
    );
  });

  test('one past the most takes the oldest’s place', () => {
    const { screens, face } = made();
    screens.attachConnection('c1');
    for (let at = 0; at <= MAX_OVERLAYS; at++) {
      face.showOverlay?.({ ...choice, id: `o${at}` });
    }
    assert.throws(() => screens.overlayPressed('c1', 'o0', 'a'), /No overlay/);
    for (let at = 1; at <= MAX_OVERLAYS; at++) {
      screens.overlayPressed('c1', `o${at}`, 'a');
    }
  });

  test('all go when the launcher is turned off, and with the screen', () => {
    const { screens, face } = made();
    screens.attachConnection('c1');
    face.showOverlay?.(choice);
    face.turnOff();
    assert.throws(
      () => screens.overlayPressed('c1', 'choice', 'a'),
      /No overlay/,
    );
    face.showOverlay?.(choice);
    screens.attachConnection('c2');
    assert.throws(
      () => screens.overlayPressed('c1', 'choice', 'a'),
      /isn't the launcher's screen/,
    );
    assert.throws(
      () => screens.overlayPressed('c2', 'choice', 'a'),
      /No overlay/,
    );
  });
});
