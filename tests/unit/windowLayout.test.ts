// SPDX-License-Identifier: GPL-3.0-or-later
// Where each Window Layouts command puts a window, on fixture sets of
// displays: one display, two side by side, one above another, one with a
// notch, and one with the Dock on the left. Also a half asked for again,
// keeping within the visible part, and what the native part says being
// checked before it is used.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  isWindowCommand,
  layoutOf,
  WINDOW_COMMANDS,
} from '../../shared/windows/commands';
import {
  clampTo,
  cycleLength,
  type Display,
  displayOf,
  displayOrder,
  LAYOUT_COMMANDS,
  type LayoutCommand,
  layoutFrame,
  nextStep,
  readDisplays,
  readRect,
  readWindow,
  type Rect,
  sameFrame,
  settled,
} from '../../shared/windows/layout';
import { APP_COMMANDS, mayHaveHotkey } from '../../shared/launcher/commands';

const rect = (x: number, y: number, width: number, height: number): Rect => ({
  x,
  y,
  width,
  height,
});

/** A display with a menu bar of `bar` points, and a Dock of `dock` points
 *  at the bottom unless `side` puts it on the left. */
function display(
  id: number,
  frame: Rect,
  { bar = 25, dock = 70, side = false } = {},
): Display {
  return {
    id,
    frame,
    visible: side
      ? rect(
          frame.x + dock,
          frame.y + bar,
          frame.width - dock,
          frame.height - bar,
        )
      : rect(frame.x, frame.y + bar, frame.width, frame.height - bar - dock),
  };
}

/** One display, 1440 × 900: its visible part is 1440 × 805 at (0, 25). */
const ONE = [display(1, rect(0, 0, 1440, 900))];
/** A second, larger one to the right of it, with no Dock. */
const SIDE_BY_SIDE = [
  ...ONE,
  display(2, rect(1440, -180, 1920, 1080), { dock: 0 }),
];
/** A second one above it, with no Dock. */
const STACKED = [
  ...ONE,
  display(3, rect(-240, -1080, 1920, 1080), { dock: 0 }),
];
/** A laptop's display with a notch: the menu bar is 38 points tall. */
const NOTCH = [display(4, rect(0, 0, 1512, 982), { bar: 38, dock: 0 })];
/** The Dock on the left. */
const DOCK_LEFT = [display(5, rect(0, 0, 1440, 900), { side: true })];

const FIXTURES: Record<string, Display[]> = {
  ONE,
  SIDE_BY_SIDE,
  STACKED,
  NOTCH,
  DOCK_LEFT,
};

/** A window in the middle of the first display. */
const WINDOW = { frame: rect(300, 200, 800, 500), resizable: true };

function place(
  command: LayoutCommand,
  displays: readonly Display[] = ONE,
  window: { frame: Rect; resizable: boolean } = WINDOW,
  step = 0,
): Rect {
  const result = layoutFrame(command, window, displays, step);
  assert.ok('frame' in result, `${command} can be done`);
  return result.frame;
}

const right = (r: Rect) => r.x + r.width;
const bottom = (r: Rect) => r.y + r.height;
const within = (inner: Rect, outer: Rect) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  right(inner) <= right(outer) &&
  bottom(inner) <= bottom(outer);

describe('the commands', () => {
  test('there are about forty, each with a layout and a title of its own', () => {
    assert.equal(WINDOW_COMMANDS.length, 40);
    assert.deepEqual(
      WINDOW_COMMANDS.map(({ id }) => layoutOf(id)).sort(),
      [...LAYOUT_COMMANDS].sort(),
    );
    assert.equal(
      new Set(WINDOW_COMMANDS.map(({ title }) => title)).size,
      WINDOW_COMMANDS.length,
    );
    for (const { title } of WINDOW_COMMANDS) {
      // Title Case, and British spelling.
      assert.match(title, /^[A-Z]/);
      assert.doesNotMatch(title, /Center|Maximize/);
    }
  });

  test('the launcher lists each, and each can have a hotkey', () => {
    const listed = new Set<string>(APP_COMMANDS.map(({ id }) => id));
    for (const { id } of WINDOW_COMMANDS) {
      assert.ok(listed.has(id), id);
      assert.ok(isWindowCommand(id));
      assert.ok(mayHaveHotkey(id), id);
    }
    assert.equal(isWindowCommand('command:system-sleep'), false);
    assert.equal(isWindowCommand('command:window-nowhere'), false);
  });
});

describe('on one display', () => {
  const visible = ONE[0].visible;

  test('halves, on the part free of the menu bar and the Dock', () => {
    assert.deepEqual(place('left-half'), rect(0, 25, 720, 805));
    assert.deepEqual(place('right-half'), rect(720, 25, 720, 805));
    assert.deepEqual(place('top-half'), rect(0, 25, 1440, 403));
    assert.deepEqual(place('bottom-half'), rect(0, 428, 1440, 402));
    assert.deepEqual(place('centre-half'), rect(360, 25, 720, 805));
  });

  test('thirds and two-thirds', () => {
    assert.deepEqual(place('left-third'), rect(0, 25, 480, 805));
    assert.deepEqual(place('centre-third'), rect(480, 25, 480, 805));
    assert.deepEqual(place('right-third'), rect(960, 25, 480, 805));
    assert.deepEqual(place('left-two-thirds'), rect(0, 25, 960, 805));
    assert.deepEqual(place('right-two-thirds'), rect(480, 25, 960, 805));
    assert.deepEqual(place('top-third'), rect(0, 25, 1440, 268));
    assert.deepEqual(place('middle-third'), rect(0, 293, 1440, 269));
    assert.deepEqual(place('bottom-third'), rect(0, 562, 1440, 268));
    assert.deepEqual(place('top-two-thirds'), rect(0, 25, 1440, 537));
    assert.deepEqual(place('bottom-two-thirds'), rect(0, 293, 1440, 537));
  });

  test('quarters, fourths and sixths', () => {
    assert.deepEqual(place('top-left-quarter'), rect(0, 25, 720, 403));
    assert.deepEqual(place('top-right-quarter'), rect(720, 25, 720, 403));
    assert.deepEqual(place('bottom-left-quarter'), rect(0, 428, 720, 402));
    assert.deepEqual(place('bottom-right-quarter'), rect(720, 428, 720, 402));
    assert.deepEqual(place('first-fourth'), rect(0, 25, 360, 805));
    assert.deepEqual(place('second-fourth'), rect(360, 25, 360, 805));
    assert.deepEqual(place('third-fourth'), rect(720, 25, 360, 805));
    assert.deepEqual(place('last-fourth'), rect(1080, 25, 360, 805));
    assert.deepEqual(place('left-three-fourths'), rect(0, 25, 1080, 805));
    assert.deepEqual(place('right-three-fourths'), rect(360, 25, 1080, 805));
    assert.deepEqual(place('top-left-sixth'), rect(0, 25, 480, 403));
    assert.deepEqual(place('top-centre-sixth'), rect(480, 25, 480, 403));
    assert.deepEqual(place('top-right-sixth'), rect(960, 25, 480, 403));
    assert.deepEqual(place('bottom-left-sixth'), rect(0, 428, 480, 402));
    assert.deepEqual(place('bottom-centre-sixth'), rect(480, 428, 480, 402));
    assert.deepEqual(place('bottom-right-sixth'), rect(960, 428, 480, 402));
  });

  test('fill, fill height and fill width', () => {
    assert.deepEqual(place('fill'), visible);
    assert.deepEqual(place('fill-height'), rect(300, 25, 800, 805));
    assert.deepEqual(place('fill-width'), rect(0, 200, 1440, 500));
  });

  test('centre keeps the size', () => {
    assert.deepEqual(place('centre'), rect(320, 178, 800, 500));
    // One larger than the display is made to fit.
    assert.deepEqual(
      place('centre', ONE, { frame: rect(0, 0, 3000, 2000), resizable: true }),
      visible,
    );
  });

  test('a reasonable size is most of the display, in its middle', () => {
    assert.deepEqual(place('reasonable-size'), rect(208, 108, 1024, 640));
    // On a large display it is a part of it, not a fixed size.
    const large = [display(9, rect(0, 0, 2560, 1440), { dock: 0 })];
    assert.deepEqual(
      place('reasonable-size', large),
      rect(512, 238, 1536, 990),
    );
    // On a small one it is no larger than there is room for.
    const small = [display(9, rect(0, 0, 800, 600), { dock: 0 })];
    assert.deepEqual(place('reasonable-size', small), rect(0, 25, 800, 575));
  });

  test('smaller and larger go by a step about the middle', () => {
    assert.deepEqual(place('larger'), rect(228, 159, 944, 581));
    assert.deepEqual(place('smaller'), rect(372, 240, 656, 419));
  });

  test('larger stops at the display, smaller at a quarter of it', () => {
    const full = { frame: visible, resizable: true };
    assert.deepEqual(place('larger', ONE, full), visible);
    const small = { frame: rect(500, 300, 360, 201), resizable: true };
    assert.deepEqual(place('smaller', ONE, small), small.frame);
    // One that is smaller than that already is never grown by Smaller.
    const tiny = { frame: rect(500, 300, 200, 100), resizable: true };
    assert.deepEqual(place('smaller', ONE, tiny), tiny.frame);
  });

  test('there is no other display to move to', () => {
    for (const command of ['next-display', 'previous-display'] as const) {
      assert.deepEqual(layoutFrame(command, WINDOW, ONE), {
        cant: 'one-display',
      });
    }
  });

  test('with no display at all nothing is laid out', () => {
    for (const command of LAYOUT_COMMANDS) {
      assert.deepEqual(layoutFrame(command, WINDOW, []), {
        cant: 'no-display',
      });
    }
  });
});

describe('on every set of displays', () => {
  const windows = [
    WINDOW,
    { frame: rect(-5000, -5000, 300, 200), resizable: true },
    { frame: rect(1400, 600, 4000, 3000), resizable: true },
    { frame: rect(100, 100, 640, 480), resizable: false },
    { frame: rect(100, 100, 5000, 4000), resizable: false },
  ];

  test('every command leaves the window within a visible part', () => {
    for (const [name, displays] of Object.entries(FIXTURES)) {
      for (const window of windows) {
        for (const command of LAYOUT_COMMANDS) {
          for (let step = 0; step < cycleLength(command); step++) {
            const result = layoutFrame(command, window, displays, step);
            if ('cant' in result) {
              assert.equal(result.cant, 'one-display');
              assert.equal(displays.length, 1);
              continue;
            }
            const { frame, display: on } = result;
            assert.ok(
              within(frame, on.visible),
              `${name} ${command} ${step}: ${JSON.stringify(frame)}`,
            );
            assert.ok(frame.width >= 1 && frame.height >= 1);
            for (const value of Object.values(frame)) {
              assert.ok(Number.isInteger(value), `${name} ${command}`);
            }
          }
        }
      }
    }
  });

  test('parts side by side meet, with no gap and no overlap', () => {
    const rows: LayoutCommand[][] = [
      ['left-half', 'right-half'],
      ['left-third', 'centre-third', 'right-third'],
      ['left-two-thirds', 'right-third'],
      ['left-third', 'right-two-thirds'],
      ['first-fourth', 'second-fourth', 'third-fourth', 'last-fourth'],
      ['left-three-fourths', 'last-fourth'],
      ['top-left-sixth', 'top-centre-sixth', 'top-right-sixth'],
      ['bottom-left-sixth', 'bottom-centre-sixth', 'bottom-right-sixth'],
      ['top-left-quarter', 'top-right-quarter'],
    ];
    const columns: LayoutCommand[][] = [
      ['top-half', 'bottom-half'],
      ['top-third', 'middle-third', 'bottom-third'],
      ['top-two-thirds', 'bottom-third'],
      ['top-third', 'bottom-two-thirds'],
      ['top-left-quarter', 'bottom-left-quarter'],
      ['top-right-sixth', 'bottom-right-sixth'],
    ];
    // Sizes that don't divide evenly are where a gap would show.
    const odd = [display(7, rect(0, 0, 1511, 983), { bar: 37, dock: 71 })];
    for (const displays of [...Object.values(FIXTURES), odd]) {
      const visible = displayOf(WINDOW.frame, displays)?.visible;
      assert.ok(visible);
      for (const row of rows) {
        const frames = row.map((command) => place(command, displays));
        assert.equal(frames[0].x, visible.x);
        assert.equal(right(frames[frames.length - 1]), right(visible));
        for (let i = 1; i < frames.length; i++) {
          assert.equal(frames[i].x, right(frames[i - 1]), row.join(' | '));
        }
      }
      for (const column of columns) {
        const frames = column.map((command) => place(command, displays));
        assert.equal(frames[0].y, visible.y);
        assert.equal(bottom(frames[frames.length - 1]), bottom(visible));
        for (let i = 1; i < frames.length; i++) {
          assert.equal(frames[i].y, bottom(frames[i - 1]), column.join(' | '));
        }
      }
    }
  });
});

describe('a notch, and the Dock on the left', () => {
  test('the taller menu bar beside a notch is left clear', () => {
    assert.deepEqual(place('fill', NOTCH), rect(0, 38, 1512, 944));
    assert.deepEqual(place('top-half', NOTCH), rect(0, 38, 1512, 472));
    assert.deepEqual(
      place('bottom-right-quarter', NOTCH),
      rect(756, 510, 756, 472),
    );
  });

  test('the Dock on the left is left clear', () => {
    assert.deepEqual(place('fill', DOCK_LEFT), rect(70, 25, 1370, 875));
    assert.deepEqual(place('left-half', DOCK_LEFT), rect(70, 25, 685, 875));
    assert.deepEqual(place('right-half', DOCK_LEFT), rect(755, 25, 685, 875));
    assert.deepEqual(place('fill-width', DOCK_LEFT), rect(70, 200, 1370, 500));
  });
});

describe('two displays', () => {
  test('a window is laid out on the display most of it is on', () => {
    const second = SIDE_BY_SIDE[1];
    // Most of this one is past the first display's right edge.
    const window = { frame: rect(1300, 100, 800, 500), resizable: true };
    assert.equal(displayOf(window.frame, SIDE_BY_SIDE), second);
    assert.deepEqual(
      place('left-half', SIDE_BY_SIDE, window),
      rect(1440, -155, 960, 1055),
    );
    assert.deepEqual(place('left-half', SIDE_BY_SIDE), rect(0, 25, 720, 805));
  });

  test('one that is on no display goes by the nearest', () => {
    const lost = rect(9000, 0, 400, 300);
    assert.equal(displayOf(lost, SIDE_BY_SIDE), SIDE_BY_SIDE[1]);
    assert.equal(displayOf(rect(-9000, 0, 400, 300), SIDE_BY_SIDE), ONE[0]);
    assert.equal(displayOf(lost, []), null);
  });

  test('next and previous go left to right, and round again', () => {
    assert.deepEqual(
      displayOrder([SIDE_BY_SIDE[1], SIDE_BY_SIDE[0]]).map(({ id }) => id),
      [1, 2],
    );
    const there = layoutFrame('next-display', WINDOW, SIDE_BY_SIDE);
    assert.ok('frame' in there);
    assert.equal(there.display.id, 2);
    const back = layoutFrame(
      'next-display',
      { frame: there.frame, resizable: true },
      SIDE_BY_SIDE,
    );
    assert.ok('frame' in back);
    assert.equal(back.display.id, 1);
    const before = layoutFrame('previous-display', WINDOW, SIDE_BY_SIDE);
    assert.ok('frame' in before);
    assert.equal(before.display.id, 2);
  });

  test('a window keeps its part of the display as it moves', () => {
    const half = { frame: place('left-half'), resizable: true };
    assert.deepEqual(
      place('next-display', SIDE_BY_SIDE, half),
      place('left-half', SIDE_BY_SIDE, {
        frame: rect(1500, 0, 800, 500),
        resizable: true,
      }),
    );
    const filled = { frame: ONE[0].visible, resizable: true };
    assert.deepEqual(
      place('next-display', SIDE_BY_SIDE, filled),
      SIDE_BY_SIDE[1].visible,
    );
  });

  test('one above another: top to bottom', () => {
    assert.deepEqual(
      displayOrder(STACKED).map(({ id }) => id),
      [3, 1],
    );
    const up = layoutFrame('next-display', WINDOW, STACKED);
    assert.ok('frame' in up);
    assert.equal(up.display.id, 3);
    assert.ok(within(up.frame, STACKED[1].visible));
    // On the one above, a half is half of that one.
    assert.deepEqual(
      place('right-half', STACKED, { frame: up.frame, resizable: true }),
      rect(720, -1055, 960, 1055),
    );
  });

  test('a window that can’t be resized moves across at its own size', () => {
    const fixed = { frame: rect(300, 200, 640, 480), resizable: false };
    const there = place('next-display', SIDE_BY_SIDE, fixed);
    assert.equal(there.width, 640);
    assert.equal(there.height, 480);
    assert.ok(within(there, SIDE_BY_SIDE[1].visible));
  });
});

describe('a window that can’t be resized', () => {
  const fixed = { frame: rect(300, 200, 400, 300), resizable: false };

  test('keeps its size, in the middle of where it would have gone', () => {
    assert.deepEqual(place('left-half', ONE, fixed), rect(160, 278, 400, 300));
    assert.deepEqual(place('fill', ONE, fixed), rect(520, 278, 400, 300));
    assert.deepEqual(
      place('bottom-right-quarter', ONE, fixed),
      rect(880, 479, 400, 300),
    );
  });

  test('and stays within the display where that part is too small', () => {
    const wide = { frame: rect(300, 200, 1000, 300), resizable: false };
    assert.deepEqual(place('left-third', ONE, wide), rect(0, 278, 1000, 300));
    assert.deepEqual(
      place('right-third', ONE, wide),
      rect(440, 278, 1000, 300),
    );
  });
});

describe('a half asked for again', () => {
  test('is two thirds, then a third, then the half again', () => {
    const steps = (command: LayoutCommand) =>
      [0, 1, 2, 3].map((step) => place(command, ONE, WINDOW, step));
    assert.deepEqual(steps('left-half'), [
      place('left-half'),
      place('left-two-thirds'),
      place('left-third'),
      place('left-half'),
    ]);
    assert.deepEqual(steps('right-half'), [
      place('right-half'),
      place('right-two-thirds'),
      place('right-third'),
      place('right-half'),
    ]);
    assert.deepEqual(steps('top-half'), [
      place('top-half'),
      place('top-two-thirds'),
      place('top-third'),
      place('top-half'),
    ]);
    assert.deepEqual(steps('bottom-half'), [
      place('bottom-half'),
      place('bottom-two-thirds'),
      place('bottom-third'),
      place('bottom-half'),
    ]);
  });

  test('only the four halves cycle', () => {
    assert.deepEqual(
      LAYOUT_COMMANDS.filter((command) => cycleLength(command) > 1),
      ['left-half', 'right-half', 'top-half', 'bottom-half'],
    );
    assert.deepEqual(place('left-third', ONE, WINDOW, 1), place('left-third'));
    assert.deepEqual(place('fill', ONE, WINDOW, 2), place('fill'));
  });

  test('the step goes on only for the same command on the same window, still where it was left', () => {
    const frame = place('left-half');
    const last = { pid: 7, command: 'left-half' as const, step: 0, frame };
    assert.equal(nextStep(null, 'left-half', { pid: 7, frame }), 0);
    assert.equal(nextStep(last, 'left-half', { pid: 7, frame }), 1);
    assert.equal(
      nextStep({ ...last, step: 1 }, 'left-half', { pid: 7, frame }),
      2,
    );
    assert.equal(
      nextStep({ ...last, step: 2 }, 'left-half', { pid: 7, frame }),
      0,
    );
    // An app rounds what it is given: a point or two is still the same.
    const nearly = { ...frame, width: frame.width - 2, y: frame.y + 1 };
    assert.equal(nextStep(last, 'left-half', { pid: 7, frame: nearly }), 1);
    // Another command, another app, or a window moved since: from the start.
    assert.equal(nextStep(last, 'right-half', { pid: 7, frame }), 0);
    assert.equal(nextStep(last, 'left-half', { pid: 8, frame }), 0);
    const moved = { ...frame, x: frame.x + 40 };
    assert.equal(nextStep(last, 'left-half', { pid: 7, frame: moved }), 0);
    // One that doesn't cycle is always at its start.
    const filled = { ...last, command: 'fill' as const };
    assert.equal(nextStep(filled, 'fill', { pid: 7, frame }), 0);
  });

  test('frames a few points apart are the same, further apart are not', () => {
    assert.ok(sameFrame(rect(0, 0, 100, 100), rect(2, -2, 98, 102)));
    assert.equal(sameFrame(rect(0, 0, 100, 100), rect(3, 0, 100, 100)), false);
    assert.equal(sameFrame(rect(0, 0, 100, 100), rect(0, 0, 100, 103)), false);
  });
});

describe('keeping within the visible part', () => {
  const visible = ONE[0].visible;

  test('a rectangle is made no larger than the area, and moved inside', () => {
    assert.deepEqual(
      clampTo(rect(-50, 0, 400, 300), visible),
      rect(0, 25, 400, 300),
    );
    assert.deepEqual(
      clampTo(rect(1300, 700, 400, 300), visible),
      rect(1040, 530, 400, 300),
    );
    assert.deepEqual(clampTo(rect(10, 10, 5000, 5000), visible), visible);
    assert.deepEqual(
      clampTo(rect(100, 100, 400, 300), visible),
      rect(100, 100, 400, 300),
    );
  });

  test('a window the app left off the edge is moved back, at its size', () => {
    // Asked to be the right third, it would only go as narrow as 600.
    assert.deepEqual(
      settled(rect(960, 25, 600, 805), visible),
      rect(840, 25, 600, 805),
    );
    // Under the Dock.
    assert.deepEqual(
      settled(rect(0, 428, 720, 500), visible),
      rect(0, 330, 720, 500),
    );
    assert.equal(settled(place('right-third'), visible), null);
    assert.equal(settled(visible, visible), null);
  });
});

describe('what the native part says', () => {
  test('a rectangle needs four finite numbers and a size', () => {
    assert.deepEqual(
      readRect({ x: 1, y: -2, width: 3, height: 4, more: 5 }),
      rect(1, -2, 3, 4),
    );
    for (const bad of [
      null,
      undefined,
      'rect',
      [],
      { x: 1, y: 2, width: 3 },
      { x: '1', y: 2, width: 3, height: 4 },
      { x: NaN, y: 2, width: 3, height: 4 },
      { x: 1, y: Infinity, width: 3, height: 4 },
      { x: 1, y: 2, width: 0, height: 4 },
      { x: 1, y: 2, width: 3, height: -4 },
      { x: 1e9, y: 2, width: 3, height: 4 },
    ]) {
      assert.equal(readRect(bad), null, JSON.stringify(bad));
    }
  });

  test('displays are read once each, the misshapen left out', () => {
    const frame = rect(0, 0, 1440, 900);
    const visible = rect(0, 25, 1440, 805);
    assert.deepEqual(
      readDisplays([
        { id: 1, frame, visible },
        { id: 1, frame, visible },
        { id: 2, frame },
        { id: 2.5, frame, visible },
        { id: '3', frame, visible },
        { frame, visible },
        null,
        'display',
        // A visible part that hangs out of its display is cut to it.
        { id: 4, frame, visible: rect(-10, 25, 1500, 805) },
      ]),
      [
        { id: 1, frame, visible },
        { id: 4, frame, visible: rect(0, 25, 1440, 805) },
      ],
    );
    assert.deepEqual(readDisplays(null), []);
    assert.deepEqual(readDisplays({ length: 1 }), []);
    const many = Array.from({ length: 40 }, (_, id) => ({
      id,
      frame,
      visible,
    }));
    assert.equal(readDisplays(many).length, 16);
  });

  test('a window needs an app and a frame', () => {
    assert.deepEqual(
      readWindow({
        pid: 42,
        x: 10,
        y: 20,
        width: 300,
        height: 200,
        resizable: false,
        fullScreen: true,
      }),
      {
        pid: 42,
        frame: rect(10, 20, 300, 200),
        resizable: false,
        fullScreen: true,
      },
    );
    // Not said: it can be resized, and isn't in full screen.
    assert.deepEqual(
      readWindow({ pid: 42, x: 10, y: 20, width: 300, height: 200 }),
      {
        pid: 42,
        frame: rect(10, 20, 300, 200),
        resizable: true,
        fullScreen: false,
      },
    );
    for (const bad of [
      null,
      { x: 10, y: 20, width: 300, height: 200 },
      { pid: 0, x: 10, y: 20, width: 300, height: 200 },
      { pid: -4, x: 10, y: 20, width: 300, height: 200 },
      { pid: 1.5, x: 10, y: 20, width: 300, height: 200 },
      { pid: '42', x: 10, y: 20, width: 300, height: 200 },
      { pid: 42, x: 10, y: 20, width: 0, height: 200 },
      { pid: 42 },
    ]) {
      assert.equal(readWindow(bad), null, JSON.stringify(bad));
    }
  });
});
