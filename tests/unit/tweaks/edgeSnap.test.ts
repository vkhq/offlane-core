// SPDX-License-Identifier: GPL-3.0-or-later
// Drag to the Edge to Snap: its rules, the zones at each edge and corner on
// fixture displays, telling a window moved by its title bar from any other
// drag, Window Layouts snapping the window, and the tweak as it runs with
// the one input monitor. The tap, the windows and the screen are fakes:
// nothing is watched, moved or shown on the real Mac.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  type ButtonRule,
  checkInputRules,
  emptyInputRules,
  type InputRules,
  mergeRules,
  type RulesPart,
} from '../../../shared/input/rules';
import { overlayOf, type OverlayView } from '../../../shared/launcher/overlay';
import { EDGE_SNAP, TWEAK_SPECS } from '../../../shared/tweaks/catalog';
import { optionsOf } from '../../../shared/tweaks/decide';
import {
  followed,
  inTitleBar,
  SNAP_COMMAND_DRAG_ID,
  SNAP_COMMANDS,
  SNAP_CORNER,
  SNAP_DRAG_ID,
  SNAP_OVERLAY_ID,
  SNAP_PRESS_ID,
  SNAP_ZONES,
  type SnapDrag,
  snapFrame,
  snapRules,
  type SnapTarget,
  snapZoneAt,
  trackDrag,
  wantsLook,
} from '../../../shared/tweaks/edgeSnap';
import type { NeedState, TweakNeed } from '../../../shared/tweaks/types';
import type {
  Display,
  LayoutWindow,
  Rect,
} from '../../../shared/windows/layout';
import { type InputTap, InputMonitor } from '../../../src/input/monitor';
import {
  type SnapDone,
  type WindowLayoutDeps,
  WindowLayouts,
} from '../../../src/launcher/features/windowLayouts';
import { type TweakContext, Tweaks } from '../../../src/tweaks';
import { EDGE_SNAP_OWNER, edgeSnapTweak } from '../../../src/tweaks/edgeSnap';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'edge-snap-')));
after(() => rmSync(root, { recursive: true, force: true }));
let files = 0;

const rect = (x: number, y: number, width: number, height: number): Rect => ({
  x,
  y,
  width,
  height,
});

const MAIN: Display = {
  id: 1,
  frame: rect(0, 0, 1440, 900),
  visible: rect(0, 25, 1440, 805),
};
/** To the right of the main one, taller. */
const BESIDE: Display = {
  id: 2,
  frame: rect(1440, 0, 1920, 1080),
  visible: rect(1440, 25, 1920, 1055),
};
/** Above the main one. */
const ABOVE: Display = {
  id: 3,
  frame: rect(0, -1080, 1920, 1080),
  visible: rect(0, -1055, 1920, 1055),
};
/** A laptop's own display with a notch: a taller menu bar, the Dock on
 *  the left. */
const NOTCHED: Display = {
  id: 4,
  frame: rect(0, 0, 1512, 982),
  visible: rect(70, 38, 1442, 944),
};

const win = (
  frame: Rect,
  more: Partial<Omit<LayoutWindow, 'frame'>> = {},
): LayoutWindow => ({
  pid: more.pid ?? 42,
  frame,
  resizable: more.resizable ?? true,
  fullScreen: more.fullScreen ?? false,
});

const zone = (x: number, y: number, displays: readonly Display[]) =>
  snapZoneAt({ x, y }, displays)?.zone ?? null;

describe('the rules', () => {
  test('watch the left button and its drags, and keep nothing from apps', () => {
    const rules = snapRules();
    assert.deepEqual(rules.buttons, [
      { id: SNAP_PRESS_ID, button: 0, up: true },
    ]);
    assert.deepEqual(
      rules.drags.map((drag) => [drag.id, drag.mods]),
      [
        [SNAP_DRAG_ID, undefined],
        [SNAP_COMMAND_DRAG_ID, ['cmd']],
      ],
    );
    for (const rule of rules.buttons) {
      assert.equal((rule as ButtonRule).drop, undefined);
    }
    const checked = checkInputRules({
      ...emptyInputRules(),
      mouse: rules,
    });
    assert.ok(checked.ok, checked.ok ? '' : checked.error);
  });

  test('sit beside every other feature’s left-button rules', () => {
    const merged = mergeRules(
      new Map<string, RulesPart>([
        [EDGE_SNAP_OWNER, snapRules()],
        [
          'fill-screen',
          {
            buttons: [
              {
                id: 'green',
                button: 0,
                drop: true,
                target: 'full-screen-button',
              },
            ],
          },
        ],
      ]),
    );
    assert.ok(merged.ok);
  });
});

describe('the zones', () => {
  const displays = [MAIN];

  test('the top edge fills, the sides give halves', () => {
    assert.equal(zone(700, 0, displays), 'top');
    assert.equal(zone(700, 2, displays), 'top');
    assert.equal(zone(700, 3, displays), null);
    assert.equal(zone(0, 450, displays), 'left');
    assert.equal(zone(1439, 450, displays), 'right');
    assert.equal(zone(1437, 450, displays), 'right');
    assert.equal(zone(700, 450, displays), null);
    assert.equal(SNAP_COMMANDS.top, 'fill');
    assert.equal(SNAP_COMMANDS.left, 'left-half');
    assert.equal(SNAP_COMMANDS.right, 'right-half');
  });

  test('each corner gives its quarter, from either edge near it', () => {
    const near = SNAP_CORNER - 1;
    assert.equal(zone(0, 0, displays), 'top-left');
    assert.equal(zone(0, near, displays), 'top-left');
    assert.equal(zone(near, 0, displays), 'top-left');
    assert.equal(zone(1439, 0, displays), 'top-right');
    assert.equal(zone(1439 - near, 0, displays), 'top-right');
    assert.equal(zone(0, 899, displays), 'bottom-left');
    assert.equal(zone(near, 899, displays), 'bottom-left');
    assert.equal(zone(1439, 899, displays), 'bottom-right');
    assert.equal(zone(1439, 899 - near, displays), 'bottom-right');
    // Just past the corner, an edge is an edge again.
    assert.equal(zone(0, SNAP_CORNER, displays), 'left');
    assert.equal(zone(SNAP_CORNER, 0, displays), 'top');
    for (const one of [
      'top-left',
      'top-right',
      'bottom-left',
      'bottom-right',
    ]) {
      assert.match(
        SNAP_COMMANDS[one as keyof typeof SNAP_COMMANDS],
        /quarter$/,
      );
    }
  });

  test('the bottom edge, away from its corners, snaps nothing', () => {
    assert.equal(zone(700, 899, displays), null);
  });

  test('an edge another display carries on from isn’t one', () => {
    const two = [MAIN, BESIDE];
    // Between the two: the pointer goes across.
    assert.equal(zone(1439, 450, two), null);
    assert.equal(zone(1440, 450, two), null);
    // The outer sides are edges.
    assert.equal(zone(0, 450, two), 'left');
    assert.equal(zone(3359, 500, two), 'right');
    // The taller one's left edge, below the main display, is an edge.
    assert.equal(zone(1440, 1000, two), 'left');
    // Corners at the shared edge are only those the other side allows.
    assert.equal(zone(1439, 0, two), 'top');
    assert.equal(zone(1440, 0, two), 'top');
    assert.equal(zone(1439, 899, two), null);
  });

  test('a display stacked above takes the top edge away', () => {
    const stacked = [MAIN, ABOVE];
    assert.equal(zone(700, 0, stacked), null);
    assert.equal(zone(700, -1080, stacked), 'top');
    // With the top taken away, the main one's top corner is only its
    // side; the one above has its own sides.
    assert.equal(zone(1439, 0, stacked), 'right');
    assert.equal(zone(1919, -500, stacked), 'right');
  });

  test('off every display, or not a number, is no zone', () => {
    assert.equal(zone(-5, 450, [MAIN]), null);
    assert.equal(zone(Number.NaN, 0, [MAIN]), null);
    assert.equal(zone(0, 0, []), null);
  });

  test('every zone is one of those listed', () => {
    for (const [x, y] of [
      [700, 0],
      [0, 450],
      [1439, 450],
      [0, 0],
      [1439, 0],
      [0, 899],
      [1439, 899],
    ]) {
      const got = zone(x, y, [MAIN]);
      assert.ok(got && SNAP_ZONES.includes(got), `${x},${y}`);
    }
  });
});

describe('where a snapped window goes', () => {
  const at = (target: SnapTarget, window = win(rect(300, 200, 800, 500))) =>
    snapFrame(target, window);

  test('on the visible part of the display the pointer is on', () => {
    assert.deepEqual(at({ zone: 'top', display: MAIN }), MAIN.visible);
    assert.deepEqual(
      at({ zone: 'left', display: MAIN }),
      rect(0, 25, 720, 805),
    );
    assert.deepEqual(
      at({ zone: 'right', display: MAIN }),
      rect(720, 25, 720, 805),
    );
    assert.deepEqual(
      at({ zone: 'bottom-right', display: MAIN }),
      rect(720, 428, 720, 402),
    );
    // Clear of a notch's taller menu bar and a Dock on the left.
    assert.deepEqual(
      at({ zone: 'top-left', display: NOTCHED }),
      rect(70, 38, 721, 472),
    );
  });

  test('on the pointer’s display even with most of the window on another', () => {
    const window = win(rect(100, 200, 800, 500));
    assert.deepEqual(
      at({ zone: 'left', display: BESIDE }, window),
      rect(1440, 25, 960, 1055),
    );
  });

  test('with the gaps chosen', () => {
    assert.deepEqual(
      snapFrame({ zone: 'left', display: MAIN }, win(rect(0, 0, 10, 10)), {
        between: 10,
        edge: 10,
      }),
      rect(10, 35, 705, 785),
    );
  });

  test('a window whose size can’t change keeps it, in the middle', () => {
    const fixed = win(rect(300, 200, 400, 300), { resizable: false });
    assert.deepEqual(
      at({ zone: 'left', display: MAIN }, fixed),
      rect(160, 278, 400, 300),
    );
  });
});

describe('telling a window moved by its title bar', () => {
  const frame = rect(300, 200, 800, 500);

  test('a press near the top of a window is in its title bar', () => {
    assert.equal(inTitleBar({ x: 400, y: 210 }, frame), true);
    assert.equal(inTitleBar({ x: 400, y: 251 }, frame), true);
    assert.equal(inTitleBar({ x: 400, y: 252 }, frame), false);
    assert.equal(inTitleBar({ x: 400, y: 450 }, frame), false);
    assert.equal(inTitleBar({ x: 200, y: 210 }, frame), false);
    assert.equal(inTitleBar({ x: 400, y: 199 }, frame), false);
  });

  test('the window must follow the pointer, at its size', () => {
    const first = { point: { x: 400, y: 210 }, window: win(frame) };
    const moved = (dx: number, dy: number, more: Partial<Rect> = {}) => ({
      point: { x: 400 + dx, y: 210 + dy },
      window: win({ ...frame, x: 300 + dx, y: 200 + dy, ...more }),
    });
    assert.equal(followed(first, moved(40, 10)), true);
    // A little behind the pointer, as it is read a moment later.
    assert.equal(
      followed(first, { ...moved(40, 10), point: { x: 452, y: 224 } }),
      true,
    );
    // Not moved at all: a drag in the window, or of a tab.
    assert.equal(
      followed(first, { point: { x: 440, y: 220 }, window: win(frame) }),
      false,
    );
    // Its size changed: being resized by its top edge.
    assert.equal(followed(first, moved(0, 30, { height: 470 })), false);
    // Another app's window.
    assert.equal(
      followed(first, {
        ...moved(40, 10),
        window: { ...moved(40, 10).window, pid: 7 },
      }),
      false,
    );
    // Moved, but nothing like the pointer.
    assert.equal(
      followed(first, {
        point: { x: 440, y: 220 },
        window: win({ ...frame, x: 500 }),
      }),
      false,
    );
  });

  /** A drag where the window under the pointer follows it, or doesn't. */
  function drag(
    press: { x: number; y: number },
    window: (point: { x: number; y: number }) => LayoutWindow | null,
    points: { x: number; y: number }[],
  ): { drag: SnapDrag; looks: number } {
    let state: SnapDrag = { stage: 'pressed', press };
    let looks = 0;
    for (const point of points) {
      if (!wantsLook(state, point)) continue;
      looks += 1;
      state = trackDrag(state, point, window(point));
    }
    return { drag: state, looks };
  }

  const following =
    (press: { x: number; y: number }) => (point: { x: number; y: number }) =>
      win({
        ...frame,
        x: frame.x + point.x - press.x,
        y: frame.y + point.y - press.y,
      });

  test('a drag from the title bar that moves the window is one', () => {
    const press = { x: 400, y: 210 };
    const got = drag(press, following(press), [
      { x: 401, y: 210 },
      { x: 405, y: 211 },
      { x: 420, y: 215 },
      { x: 600, y: 300 },
      { x: 900, y: 400 },
    ]);
    assert.equal(got.drag.stage, 'window');
    // The window is read only twice, however long the drag.
    assert.equal(got.looks, 2);
    assert.ok(got.drag.stage === 'window');
    // Where it was before the drag, for Restore.
    assert.deepEqual(got.drag.from, frame);
  });

  test('a press in the window’s content is never one', () => {
    const press = { x: 400, y: 400 };
    const got = drag(press, following(press), [
      { x: 405, y: 400 },
      { x: 420, y: 410 },
    ]);
    assert.equal(got.drag.stage, 'not');
    assert.equal(got.looks, 1);
  });

  test('a drag in a title bar that doesn’t move the window is not one', () => {
    const press = { x: 400, y: 210 };
    const got = drag(press, () => win(frame), [
      { x: 405, y: 210 },
      { x: 420, y: 212 },
      { x: 700, y: 300 },
    ]);
    assert.equal(got.drag.stage, 'not');
  });

  test('a window in full screen, or none, is not one', () => {
    const press = { x: 400, y: 210 };
    assert.equal(
      drag(press, () => win(frame, { fullScreen: true }), [{ x: 410, y: 210 }])
        .drag.stage,
      'not',
    );
    assert.equal(
      drag(press, () => null, [{ x: 410, y: 210 }]).drag.stage,
      'not',
    );
  });

  test('a click that barely moves never reads the window', () => {
    const press = { x: 400, y: 210 };
    const got = drag(press, following(press), [
      { x: 401, y: 210 },
      { x: 401, y: 211 },
    ]);
    assert.equal(got.looks, 0);
    assert.equal(got.drag.stage, 'pressed');
  });
});

type Native = NonNullable<ReturnType<WindowLayoutDeps['native']>>;

/** Window Layouts over a pretend Mac with one window in front. */
function layoutsWith(
  given: {
    native?: Partial<Native> | null;
    obey?: (frame: Rect) => Rect | null;
    pid?: number;
  } = {},
) {
  let frame = rect(300, 200, 800, 500);
  const whole: Native = {
    focusedWindow: () => ({
      pid: given.pid ?? 42,
      ...frame,
      resizable: true,
      fullScreen: false,
    }),
    setWindowFrame: (pid, to) => {
      if (pid !== (given.pid ?? 42)) return null;
      const left = given.obey ? given.obey(to) : to;
      if (left) frame = left;
      return left;
    },
    screens: () => [MAIN, BESIDE],
    windowAt: (x, y) =>
      x >= frame.x && x < frame.x + frame.width && y >= frame.y
        ? { pid: 42, ...frame, resizable: true, fullScreen: false }
        : null,
  };
  const native = given.native === null ? null : { ...whole, ...given.native };
  const layouts = new WindowLayouts({
    native: () => native,
    trusted: () => true,
    hidePanel: async () => {},
  });
  return { layouts, frame: () => frame, setFrame: (to: Rect) => (frame = to) };
}

describe('Window Layouts snapping a window', () => {
  const dragged = win(rect(500, 300, 800, 500));
  const before = rect(300, 200, 800, 500);

  test('lays it out on the pointer’s display, and Restore puts it back', async () => {
    const t = layoutsWith();
    t.setFrame(dragged.frame);
    assert.equal(t.layouts.canSnap(), true);
    assert.equal(
      t.layouts.snap(dragged, before, { zone: 'left', display: MAIN }),
      'snapped',
    );
    assert.deepEqual(t.frame(), rect(0, 25, 720, 805));
    assert.deepEqual(await t.layouts.restore(), { kind: 'done', hide: true });
    assert.deepEqual(t.frame(), before);
  });

  test('the same as the preview showed', () => {
    const t = layoutsWith();
    t.setFrame(dragged.frame);
    const target: SnapTarget = { zone: 'top-right', display: BESIDE };
    const shown = t.layouts.snapPreview(target, dragged);
    assert.equal(t.layouts.snap(dragged, before, target), 'snapped');
    assert.deepEqual(t.frame(), shown);
  });

  test('another window in front, or one of another size, is left alone', () => {
    const other = layoutsWith({ pid: 7 });
    other.setFrame(dragged.frame);
    assert.equal(
      other.layouts.snap(dragged, before, { zone: 'top', display: MAIN }),
      'nothing',
    );
    const t = layoutsWith();
    t.setFrame(rect(500, 300, 600, 500));
    assert.equal(
      t.layouts.snap(dragged, before, { zone: 'top', display: MAIN }),
      'nothing',
    );
    assert.deepEqual(t.frame(), rect(500, 300, 600, 500));
  });

  test('a display gone during the drag snaps nothing', () => {
    const t = layoutsWith();
    t.setFrame(dragged.frame);
    const gone: Display = { ...BESIDE, id: 9 };
    assert.equal(
      t.layouts.snap(dragged, before, { zone: 'left', display: gone }),
      'nothing',
    );
    assert.deepEqual(t.frame(), dragged.frame);
  });

  test('a window the app won’t move, or leaves off the edge', () => {
    const stuck = layoutsWith({ obey: () => null });
    stuck.setFrame(dragged.frame);
    assert.equal(
      stuck.layouts.snap(dragged, before, { zone: 'top', display: MAIN }),
      'nothing',
    );
    const tall = layoutsWith({
      obey: (to) => ({ ...to, height: Math.max(to.height, 900) }),
    });
    tall.setFrame(dragged.frame);
    assert.equal(
      tall.layouts.snap(dragged, before, { zone: 'left', display: MAIN }),
      'snapped',
    );
    // Put back as far inside as it fits.
    assert.equal(tall.frame().y, 25);
  });

  test('a native part from before can’t snap', () => {
    assert.equal(
      layoutsWith({ native: { windowAt: undefined } }).layouts.canSnap(),
      false,
    );
    const none = layoutsWith({ native: null });
    assert.equal(none.layouts.canSnap(), false);
    assert.equal(
      none.layouts.snap(dragged, before, { zone: 'top', display: MAIN }),
      'nothing',
    );
  });
});

class FakeTap implements InputTap {
  access = { listen: true, post: true };
  rules: InputRules | null = null;
  report: ((report: unknown) => void) | null = null;
  inputAccess() {
    return { ...this.access };
  }
  askInputAccess() {
    return true;
  }
  startInputTap(rules: string, report: (report: unknown) => void) {
    this.rules = JSON.parse(rules) as InputRules;
    this.report = report;
    return true;
  }
  setInputRules(rules: string) {
    if (!this.rules) return false;
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  stopInputTap() {
    this.rules = null;
    this.report = null;
  }
  say(kind: 'down' | 'up' | 'drag', id: string, x: number, y: number) {
    this.report?.({
      kind,
      id: `${EDGE_SNAP_OWNER}/${id}`,
      app: 'com.apple.Safari',
      at: 0,
      x,
      y,
    });
  }
  press(x: number, y: number) {
    this.say('down', SNAP_PRESS_ID, x, y);
  }
  drag(x: number, y: number, cmd = false) {
    this.say('drag', cmd ? SNAP_COMMAND_DRAG_ID : SNAP_DRAG_ID, x, y);
  }
  release(x: number, y: number) {
    this.say('up', SNAP_PRESS_ID, x, y);
  }
}

/** The tweak over a pretend Mac whose one window follows the pointer when
 *  pressed in its title bar. */
function setUp(options: { windows?: 'none' | 'old'; throws?: boolean } = {}) {
  const tap = new FakeTap();
  const input = new InputMonitor({ tap: () => tap, log: () => {} });
  const start = rect(300, 200, 800, 500);
  let frame = start;
  /** Where the press was on the window, while it is moved by it. */
  let grip: { x: number; y: number } | null = null;
  const looked: { x: number; y: number }[] = [];
  const snapped: { window: LayoutWindow; from: Rect; target: SnapTarget }[] =
    [];
  const shown: (OverlayView | string)[] = [];
  const logged: string[] = [];
  const windows = {
    canSnap: () => options.windows !== 'old',
    windowUnder: (at: { x: number; y: number }) => {
      looked.push(at);
      return at.x >= frame.x && at.x < frame.x + frame.width
        ? win(frame)
        : null;
    },
    displays: () => [MAIN, BESIDE],
    snapPreview: (target: SnapTarget, window: LayoutWindow) =>
      snapFrame(target, window),
    snap: (window: LayoutWindow, from: Rect, target: SnapTarget): SnapDone => {
      if (options.throws) throw new Error('No window');
      snapped.push({ window, from, target });
      return 'snapped';
    },
  };
  const move = (x: number, y: number) => {
    if (grip) frame = { ...frame, x: x - grip.x, y: y - grip.y };
  };
  const tweak = edgeSnapTweak({
    windows: () => (options.windows === 'none' ? null : windows),
    overlay: (view) => {
      shown.push(view);
      return true;
    },
    hideOverlay: (id) => shown.push(`hide ${id}`),
    log: (message) => logged.push(message),
  });
  const failures: unknown[] = [];
  const ctx: TweakContext = {
    options: () => ({}),
    failed: (error) => failures.push(error),
    input,
  };
  return {
    tap,
    input,
    tweak,
    ctx,
    looked,
    snapped,
    shown,
    logged,
    failures,
    start,
    /** Presses at a point; in the title bar, the window is held by it. */
    press(x: number, y: number, titleBar = true) {
      grip = titleBar ? { x: x - frame.x, y: y - frame.y } : null;
      tap.press(x, y);
    },
    drag(x: number, y: number, cmd = false) {
      move(x, y);
      tap.drag(x, y, cmd);
    },
    release(x: number, y: number) {
      grip = null;
      tap.release(x, y);
    },
  };
}

const frameShown = (view: OverlayView | string | undefined): Rect | null =>
  typeof view === 'object' && 'frame' in view.place ? view.place.frame : null;

describe('the tweak', () => {
  test('gives the tap its rules, and takes them away as it stops', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    assert.deepEqual(t.tap.rules?.mouse.buttons, [
      { id: `${EDGE_SNAP_OWNER}/${SNAP_PRESS_ID}`, button: 0, up: true },
    ]);
    assert.equal(t.tap.rules?.mouse.drags.length, 2);
    t.tweak.stop();
    assert.equal(t.tap.rules, null);
  });

  test('a window dragged to the left edge shows the preview, and snaps there', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.press(400, 210);
    t.drag(410, 212);
    t.drag(420, 215);
    t.drag(200, 300);
    assert.deepEqual(t.shown, []);
    t.drag(0, 400);
    const view = t.shown.at(-1);
    assert.ok(typeof view === 'object');
    assert.deepEqual(view, {
      type: 'overlay',
      id: SNAP_OVERLAY_ID,
      place: { frame: rect(0, 25, 720, 805) },
      content: { kind: 'frame' },
      clickThrough: true,
    });
    // A screen would show it as it is.
    assert.deepEqual(overlayOf(view), view);
    // Moving along the edge doesn't ask again for the same preview.
    t.drag(0, 420);
    assert.equal(t.shown.length, 1);
    t.release(0, 420);
    assert.equal(t.shown.at(-1), `hide ${SNAP_OVERLAY_ID}`);
    assert.equal(t.snapped.length, 1);
    assert.deepEqual(t.snapped[0].target, { zone: 'left', display: MAIN });
    assert.deepEqual(t.snapped[0].from, t.start);
    assert.equal(t.tweak.last(), 'snapped');
    // The window was read only while it wasn't known what was dragged.
    assert.equal(t.looked.length, 2);
    t.tweak.stop();
  });

  test('each edge and corner, on the display the pointer is on', () => {
    for (const [x, y, zone, display] of [
      [700, 0, 'top', MAIN],
      [3359, 500, 'right', BESIDE],
      [0, 0, 'top-left', MAIN],
      [3359, 1079, 'bottom-right', BESIDE],
    ] as const) {
      const t = setUp();
      t.tweak.start(t.ctx);
      t.press(400, 210);
      t.drag(410, 212);
      t.drag(420, 215);
      t.drag(x, y);
      t.release(x, y);
      assert.deepEqual(
        t.snapped.map((one) => one.target),
        [{ zone, display }],
        `${x},${y}`,
      );
      t.tweak.stop();
    }
  });

  test('leaving the edge takes the preview away, and letting go snaps nothing', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.press(400, 210);
    t.drag(410, 212);
    t.drag(420, 215);
    t.drag(0, 400);
    assert.ok(frameShown(t.shown.at(-1)));
    t.drag(300, 400);
    assert.equal(t.shown.at(-1), `hide ${SNAP_OVERLAY_ID}`);
    t.release(300, 400);
    assert.deepEqual(t.snapped, []);
    t.tweak.stop();
  });

  test('holding ⌘ while dragging turns it off, and letting go of ⌘ back on', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.press(400, 210);
    t.drag(410, 212);
    t.drag(420, 215);
    t.drag(0, 400);
    t.drag(0, 410, true);
    assert.equal(t.shown.at(-1), `hide ${SNAP_OVERLAY_ID}`);
    t.release(0, 410);
    assert.deepEqual(t.snapped, []);
    t.tweak.stop();
    // ⌘ let go of during a drag: the edge counts again.
    const u = setUp();
    u.tweak.start(u.ctx);
    u.press(400, 210);
    u.drag(410, 212);
    u.drag(420, 215);
    u.drag(0, 400, true);
    u.drag(0, 401);
    u.release(0, 401);
    assert.equal(u.snapped.length, 1);
    u.tweak.stop();
  });

  test('a drag that isn’t from a title bar never snaps', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    // In the window's content: the window doesn't follow.
    t.press(400, 450, false);
    t.drag(410, 452);
    t.drag(420, 455);
    t.drag(0, 400);
    t.release(0, 400);
    // In a title bar, as a tab is dragged: it doesn't follow either.
    t.press(400, 210, false);
    t.drag(410, 212);
    t.drag(420, 215);
    t.drag(0, 400);
    t.release(0, 400);
    assert.deepEqual(t.snapped, []);
    assert.deepEqual(t.shown, []);
    t.tweak.stop();
  });

  test('a plain click reads no window and snaps nothing', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.press(0, 400);
    t.release(0, 400);
    assert.deepEqual(t.looked, []);
    assert.deepEqual(t.snapped, []);
    t.tweak.stop();
  });

  test('a drag under way when it stops snaps nothing, and its preview goes', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.press(400, 210);
    t.drag(410, 212);
    t.drag(420, 215);
    t.drag(0, 400);
    const report = t.tap.report;
    t.tweak.stop();
    assert.equal(t.shown.at(-1), `hide ${SNAP_OVERLAY_ID}`);
    report?.({
      kind: 'up',
      id: `${EDGE_SNAP_OWNER}/${SNAP_PRESS_ID}`,
      app: '',
      at: 0,
      x: 0,
      y: 400,
    });
    assert.deepEqual(t.snapped, []);
  });

  test('a window that can’t be snapped is logged, and the tweak goes on', () => {
    const t = setUp({ throws: true });
    t.tweak.start(t.ctx);
    t.press(400, 210);
    t.drag(410, 212);
    t.drag(420, 215);
    t.drag(0, 400);
    t.release(0, 400);
    assert.equal(t.logged.length, 1);
    assert.deepEqual(t.failures, []);
    assert.ok(t.tap.rules);
    t.tweak.stop();
  });

  test('it won’t start without the input monitor or a way to move windows', () => {
    const t = setUp();
    assert.throws(() => t.tweak.start({ ...t.ctx, input: null }), {
      message: 'This Mac can’t watch the mouse.',
    });
    for (const windows of ['none', 'old'] as const) {
      const u = setUp({ windows });
      assert.throws(() => u.tweak.start(u.ctx), {
        message: 'This Mac can’t move windows.',
      });
      assert.equal(u.tap.rules, null);
    }
  });
});

describe('as a tweak', () => {
  test('is listed with what it needs', () => {
    assert.ok(TWEAK_SPECS.includes(EDGE_SNAP));
    assert.equal(EDGE_SNAP.id, 'edge-snap');
    assert.equal(EDGE_SNAP.group, 'windows');
    assert.deepEqual(EDGE_SNAP.needs, ['input-monitoring', 'accessibility']);
    assert.deepEqual(optionsOf(EDGE_SNAP, undefined), {});
  });

  function tweaksWith(needs: Record<string, NeedState>) {
    const t = setUp();
    const tweaks = new Tweaks({
      file: path.join(root, `${(files += 1)}.json`),
      need: (need: TweakNeed) => needs[need] ?? 'granted',
      macos: () => '15.1',
      input: t.input,
      log: () => {},
    });
    tweaks.add(t.tweak);
    return { ...t, tweaks };
  }

  for (const missing of ['input-monitoring', 'accessibility']) {
    test(`without ${missing} it doesn’t start, and says what is missing`, async () => {
      const t = tweaksWith({ [missing]: 'missing' });
      await t.tweaks.start();
      const row = await t.tweaks.set({ id: EDGE_SNAP.id, on: true });
      assert.equal(row.on, true);
      assert.equal(row.running, false);
      assert.deepEqual(row.missing, [missing]);
      assert.equal(t.tap.rules, null);
      await t.tweaks.stop();
    });
  }

  test('turned on it watches drags, and turned off it leaves nothing behind', async () => {
    const t = tweaksWith({});
    await t.tweaks.start();
    const row = await t.tweaks.set({ id: EDGE_SNAP.id, on: true });
    assert.equal(row.running, true);
    assert.equal(t.tap.rules?.mouse.drags.length, 2);
    // A drag under way shows its preview; turning it off takes that away.
    t.press(400, 210);
    t.drag(410, 212);
    t.drag(420, 215);
    t.drag(0, 400);
    await t.tweaks.set({ id: EDGE_SNAP.id, on: false });
    assert.equal(t.tap.rules, null);
    assert.equal(t.shown.at(-1), `hide ${SNAP_OVERLAY_ID}`);
    await t.tweaks.stop();
  });
});
