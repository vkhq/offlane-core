// SPDX-License-Identifier: GPL-3.0-or-later
// Window Layouts as the launcher runs it, with a native part that only
// notes what it is asked: the window in front is moved, a half asked for
// again goes on to two thirds, and whatever can't be done (Accessibility
// isn't allowed, there is no window, it is in full screen, there is one
// display, the app won't move it) is refused with nothing moved.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type WindowLayoutDeps,
  WindowLayouts,
} from '../../src/launcher/features/windowLayouts';
import type { LauncherNative } from '../../src/native/launcher';
import type { RunResult } from '../../shared/launcher/types';
import type { Rect } from '../../shared/windows/layout';

const rect = (x: number, y: number, width: number, height: number): Rect => ({
  x,
  y,
  width,
  height,
});

const FIRST = {
  id: 1,
  frame: rect(0, 0, 1440, 900),
  visible: rect(0, 25, 1440, 805),
};
const SECOND = {
  id: 2,
  frame: rect(1440, 0, 1920, 1080),
  visible: rect(1440, 25, 1920, 1055),
};

type Native = NonNullable<ReturnType<WindowLayoutDeps['native']>>;

/** Window Layouts over a Mac that is all pretend: one window, which goes
 *  where it is put unless `obey` says where it goes instead. */
function setup(
  given: {
    window?:
      | (Rect & { pid?: number; resizable?: boolean; fullScreen?: boolean })
      | null;
    displays?: unknown;
    trusted?: boolean;
    native?: Partial<Native> | null;
    obey?: (frame: Rect) => Rect | null;
  } = {},
) {
  const done: string[] = [];
  const asked: boolean[] = [];
  let window =
    given.window === undefined
      ? { pid: 42, ...rect(300, 200, 800, 500) }
      : given.window;
  const whole: Native = {
    focusedWindow: () =>
      window &&
      ({ pid: 42, resizable: true, fullScreen: false, ...window } as ReturnType<
        NonNullable<LauncherNative['focusedWindow']>
      >),
    setWindowFrame: (pid, frame) => {
      done.push(
        `move ${pid}: ${frame.x},${frame.y} ${frame.width}×${frame.height}`,
      );
      const to = given.obey ? given.obey(frame) : frame;
      if (to && window) window = { ...window, ...to };
      return to;
    },
    screens: () =>
      (given.displays ?? [FIRST]) as ReturnType<
        NonNullable<LauncherNative['screens']>
      >,
  };
  const native = given.native === null ? null : { ...whole, ...given.native };
  const layouts = new WindowLayouts({
    native: () => native,
    trusted: (ask) => {
      asked.push(ask);
      return given.trusted ?? true;
    },
    hidePanel: async () => void done.push('hide'),
  });
  return {
    layouts,
    done,
    asked,
    frame: () =>
      window && rect(window.x, window.y, window.width, window.height),
    /** The window is dragged, as the person would. */
    drag: (to: Rect) => {
      if (window) window = { ...window, ...to };
    },
  };
}

const toastOf = (result: RunResult) =>
  result.kind === 'done' ? result.toast : undefined;

describe('moving the window in front', () => {
  test('the panel hides, then the window goes to its place', async () => {
    const { layouts, done, frame } = setup();
    assert.deepEqual(await layouts.run('command:window-left-half'), {
      kind: 'done',
      hide: true,
    });
    assert.deepEqual(done, ['hide', 'move 42: 0,25 720×805']);
    assert.deepEqual(frame(), rect(0, 25, 720, 805));
  });

  test('Accessibility is looked at, never asked for, while it is allowed', async () => {
    const { layouts, asked } = setup();
    await layouts.run('command:window-fill');
    assert.deepEqual(asked, [false]);
  });

  test('each kind of command reaches the native part', async () => {
    const moves: Record<string, string> = {
      'command:window-right-third': 'move 42: 960,25 480×805',
      'command:window-bottom-right-quarter': 'move 42: 720,428 720×402',
      'command:window-top-centre-sixth': 'move 42: 480,25 480×403',
      'command:window-fill': 'move 42: 0,25 1440×805',
      'command:window-centre': 'move 42: 320,178 800×500',
      'command:window-fill-height': 'move 42: 300,25 800×805',
      'command:window-larger': 'move 42: 228,159 944×581',
    };
    for (const [id, move] of Object.entries(moves)) {
      const { layouts, done } = setup();
      await layouts.run(id as Parameters<WindowLayouts['run']>[0]);
      assert.deepEqual(done, ['hide', move], id);
    }
  });

  test('to the next display, and the one before', async () => {
    const { layouts, done } = setup({
      window: rect(0, 25, 720, 805),
      displays: [FIRST, SECOND],
    });
    await layouts.run('command:window-next-display');
    assert.deepEqual(done, ['hide', 'move 42: 1440,25 960×1055']);
    await layouts.run('command:window-previous-display');
    assert.equal(done[3], 'move 42: 0,25 720×805');
  });

  test('a window that can’t be resized is only moved', async () => {
    const { layouts, done } = setup({
      window: { ...rect(300, 200, 400, 300), resizable: false },
    });
    await layouts.run('command:window-right-half');
    assert.deepEqual(done, ['hide', 'move 42: 880,278 400×300']);
  });
});

describe('a half asked for again', () => {
  test('goes to two thirds, a third, and the half again', async () => {
    const { layouts, done } = setup();
    for (let i = 0; i < 4; i++) await layouts.run('command:window-left-half');
    assert.deepEqual(
      done.filter((one) => one !== 'hide'),
      [
        'move 42: 0,25 720×805',
        'move 42: 0,25 960×805',
        'move 42: 0,25 480×805',
        'move 42: 0,25 720×805',
      ],
    );
  });

  test('goes by where the app left the window, not where it was asked to', async () => {
    // An app that only takes widths in steps of 7, as one counting in
    // characters does.
    const { layouts, done } = setup({
      obey: (frame) => ({ ...frame, width: frame.width - (frame.width % 7) }),
    });
    await layouts.run('command:window-left-half');
    await layouts.run('command:window-left-half');
    assert.deepEqual(
      done.filter((one) => one !== 'hide'),
      ['move 42: 0,25 720×805', 'move 42: 0,25 960×805'],
    );
  });

  test('starts again after another command, or once the window was moved', async () => {
    const { layouts, done, drag } = setup();
    await layouts.run('command:window-left-half');
    await layouts.run('command:window-right-half');
    await layouts.run('command:window-left-half');
    assert.equal(done[5], 'move 42: 0,25 720×805');
    drag(rect(100, 100, 720, 805));
    await layouts.run('command:window-left-half');
    assert.equal(done[7], 'move 42: 0,25 720×805');
  });

  test('starts again once what was done last is forgotten', async () => {
    const { layouts, done } = setup();
    await layouts.run('command:window-top-half');
    layouts.forget();
    await layouts.run('command:window-top-half');
    assert.equal(done[3], 'move 42: 0,25 1440×403');
  });
});

describe('an app that won’t take the size', () => {
  test('its window is moved back within the display', async () => {
    // It goes no narrower than 600, so its right third hangs off the edge.
    const { layouts, done, frame } = setup({
      obey: (to) => ({ ...to, width: Math.max(to.width, 600) }),
    });
    await layouts.run('command:window-right-third');
    assert.deepEqual(done, [
      'hide',
      'move 42: 960,25 480×805',
      'move 42: 840,25 600×805',
    ]);
    assert.deepEqual(frame(), rect(840, 25, 600, 805));
  });
});

describe('what is refused', () => {
  test('without Accessibility macOS is asked, and nothing is moved', async () => {
    const { layouts, done, asked } = setup({ trusted: false });
    await assert.rejects(
      layouts.run('command:window-left-half'),
      /needs Accessibility/,
    );
    assert.deepEqual(asked, [false, true]);
    assert.deepEqual(done, []);
  });

  test('a native part that isn’t there, or was built before this', async () => {
    for (const native of [
      null,
      { focusedWindow: undefined },
      { setWindowFrame: undefined },
      { screens: undefined },
    ]) {
      const { layouts, done, asked } = setup({ native });
      await assert.rejects(
        layouts.run('command:window-left-half'),
        /can’t be moved on this Mac/,
      );
      // Not even asked: there would be nothing to do with the answer.
      assert.deepEqual(asked, []);
      assert.deepEqual(done, []);
    }
  });

  test('no window in front: said in the panel, which stays', async () => {
    const { layouts, done } = setup({ window: null });
    const result = await layouts.run('command:window-left-half');
    assert.deepEqual(result, {
      kind: 'done',
      hide: false,
      toast: 'There is no window to move',
    });
    assert.deepEqual(done, []);
  });

  test('a window in full screen is left alone', async () => {
    const { layouts, done } = setup({
      window: { ...rect(0, 0, 1440, 900), fullScreen: true },
    });
    const result = await layouts.run('command:window-left-half');
    assert.equal(toastOf(result), 'A window in full screen can’t be moved');
    assert.deepEqual(done, []);
  });

  test('one display: there is none to move to', async () => {
    const { layouts, done } = setup();
    for (const id of [
      'command:window-next-display',
      'command:window-previous-display',
    ] as const) {
      assert.equal(toastOf(await layouts.run(id)), 'There is only one display');
    }
    assert.deepEqual(done, []);
  });

  test('displays that can’t be read: nothing is laid out', async () => {
    for (const displays of [[], {}, [{ id: 1 }], 'displays']) {
      const { layouts, done } = setup({ displays });
      assert.equal(
        toastOf(await layouts.run('command:window-fill')),
        'There is no display to lay out on',
      );
      assert.deepEqual(done, []);
    }
  });

  test('a window that isn’t one is no window', async () => {
    const { layouts, done } = setup({
      native: {
        focusedWindow: () =>
          ({ pid: 42, x: NaN, y: 0, width: 10, height: 10 }) as never,
      },
    });
    assert.equal(
      toastOf(await layouts.run('command:window-fill')),
      'There is no window to move',
    );
    assert.deepEqual(done, []);
  });

  test('an app that won’t move its window: said, and the half starts again', async () => {
    let stuck = false;
    const { layouts, done } = setup({
      obey: (frame) => (stuck ? null : frame),
    });
    await layouts.run('command:window-left-half');
    stuck = true;
    await assert.rejects(
      layouts.run('command:window-left-half'),
      /couldn’t be moved/,
    );
    stuck = false;
    await layouts.run('command:window-left-half');
    assert.equal(done[5], 'move 42: 0,25 720×805');
  });

  test('no error says where anything is', async () => {
    for (const given of [
      { trusted: false },
      { native: null },
      { obey: () => null },
    ]) {
      const { layouts } = setup(given);
      await assert.rejects(
        layouts.run('command:window-fill'),
        (error: Error) => {
          assert.doesNotMatch(error.message, /[/\\]|\d{2,}/);
          return true;
        },
      );
    }
  });
});
