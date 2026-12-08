// SPDX-License-Identifier: GPL-3.0-or-later
// The rules behind Restore, gaps, Exact Size, saved layouts and the person's
// own window commands: the sums on fixture displays, the restore stack, how
// a saved window is found again once its title has changed, the forms, and
// what is kept being checked as it is read.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  checkItemId,
  describeActions,
  mayDeepLink,
  mayHaveHotkey,
} from '../../shared/launcher/commands';
import { DEEP_LINK_KINDS } from '../../shared/launcher/deepLink';
import { keysKindOf } from '../../shared/launcher/keysPage';
import {
  inWindowLayouts,
  isWindowMore,
  WINDOW_MORE_COMMANDS,
} from '../../shared/windows/commands';
import {
  exactFrame,
  isGap,
  layoutArea,
  layoutFrame,
  MAX_GAP,
  partFrame,
  type Rect,
} from '../../shared/windows/layout';
import {
  remember,
  RESTORE_DEPTH,
  RESTORE_WINDOWS,
  type RestoreEntry,
  restored,
  restoreTarget,
} from '../../shared/windows/restore';
import {
  commandItemId,
  layoutItemId,
  matchLayout,
  MAX_LAYOUTS,
  nameProblem,
  plainTitle,
  readExactForm,
  readFraction,
  readOpenWindows,
  readPart,
  readPartForm,
  readWindowSets,
  titleScore,
  windowSetOf,
} from '../../shared/windows/saved';
import { checkPatch } from '../../src/launcher';
import { LauncherStore } from '../../src/launcher/store';

const rect = (x: number, y: number, width: number, height: number): Rect => ({
  x,
  y,
  width,
  height,
});

const ONE = [
  { id: 1, frame: rect(0, 0, 1440, 900), visible: rect(0, 25, 1440, 805) },
];
const WINDOW = { frame: rect(300, 200, 800, 500), resizable: true };

const frameOf = (result: ReturnType<typeof layoutFrame>) => {
  assert.ok('frame' in result);
  return result.frame;
};

describe('gaps', () => {
  const gaps = { between: 10, edge: 8 };

  test('two halves are the gap apart, and the gap from the edges', () => {
    const left = frameOf(layoutFrame('left-half', WINDOW, ONE, 0, gaps));
    const right = frameOf(layoutFrame('right-half', WINDOW, ONE, 0, gaps));
    assert.deepEqual(left, rect(8, 33, 707, 789));
    assert.deepEqual(right, rect(725, 33, 707, 789));
    assert.equal(right.x - (left.x + left.width), 10);
    assert.equal(1440 - (right.x + right.width), 8);
  });

  test('an odd gap is still exact', () => {
    const odd = { between: 7, edge: 0 };
    const left = frameOf(layoutFrame('left-half', WINDOW, ONE, 0, odd));
    const right = frameOf(layoutFrame('right-half', WINDOW, ONE, 0, odd));
    assert.equal(right.x - (left.x + left.width), 7);
  });

  test('quarters keep the gap both ways; fill only the edge', () => {
    const between = { between: 10, edge: 0 };
    assert.deepEqual(
      frameOf(layoutFrame('top-left-quarter', WINDOW, ONE, 0, between)),
      rect(0, 25, 715, 398),
    );
    assert.deepEqual(
      frameOf(layoutFrame('bottom-right-quarter', WINDOW, ONE, 0, between)),
      rect(725, 433, 715, 397),
    );
    assert.deepEqual(
      frameOf(layoutFrame('fill', WINDOW, ONE, 0, gaps)),
      rect(8, 33, 1424, 789),
    );
  });

  test('a half asked for again keeps the gaps too', () => {
    assert.deepEqual(
      frameOf(layoutFrame('left-half', WINDOW, ONE, 1, gaps)),
      rect(8, 33, 944, 789),
    );
  });

  test('none is as before', () => {
    assert.deepEqual(
      frameOf(layoutFrame('left-half', WINDOW, ONE)),
      rect(0, 25, 720, 805),
    );
  });

  test('the edge gap never takes more than a quarter of a small display', () => {
    assert.deepEqual(layoutArea(rect(0, 0, 100, 80), MAX_GAP), {
      x: 25,
      y: 20,
      width: 50,
      height: 40,
    });
  });

  test('only whole points up to the most are gaps', () => {
    for (const good of [0, 1, 12, MAX_GAP]) assert.ok(isGap(good));
    for (const bad of [-1, 1.5, MAX_GAP + 1, '8', NaN, null]) {
      assert.equal(isGap(bad), false, String(bad));
    }
  });
});

describe('a custom command’s part', () => {
  test('fractions of the display, with the gap where it meets another', () => {
    const part = { x: 0, y: 0, width: 0.4, height: 1 };
    assert.deepEqual(
      frameOf(partFrame(part, WINDOW, ONE)),
      rect(0, 25, 576, 805),
    );
    assert.deepEqual(
      frameOf(partFrame(part, WINDOW, ONE, { between: 10, edge: 0 })),
      rect(0, 25, 571, 805),
    );
    assert.deepEqual(
      frameOf(
        partFrame({ x: 0.4, y: 0, width: 0.6, height: 1 }, WINDOW, ONE, {
          between: 10,
          edge: 0,
        }),
      ),
      rect(581, 25, 859, 805),
    );
  });

  test('a window that can’t be resized goes to its middle', () => {
    assert.deepEqual(
      frameOf(
        partFrame(
          { x: 0.5, y: 0, width: 0.5, height: 1 },
          {
            frame: rect(300, 200, 400, 300),
            resizable: false,
          },
          ONE,
        ),
      ),
      rect(880, 278, 400, 300),
    );
  });

  test('no display: nothing to lay out on', () => {
    assert.deepEqual(
      partFrame({ x: 0, y: 0, width: 1, height: 1 }, WINDOW, []),
      {
        cant: 'no-display',
      },
    );
  });
});

describe('Exact Size', () => {
  const size = (place: string, extra = {}) =>
    ({ width: 1000, height: 600, place, ...extra }) as Parameters<
      typeof exactFrame
    >[2];

  test('each place', () => {
    const cases: [Parameters<typeof exactFrame>[2], Rect][] = [
      [size('centre'), rect(220, 128, 1000, 600)],
      [size('keep'), rect(300, 200, 1000, 600)],
      [size('top-left'), rect(0, 25, 1000, 600)],
      [size('bottom-right'), rect(440, 230, 1000, 600)],
      [size('at', { x: 100, y: 50 }), rect(100, 75, 1000, 600)],
    ];
    for (const [asked, frame] of cases) {
      const result = exactFrame(WINDOW, ONE, asked);
      assert.ok('frame' in result);
      assert.deepEqual(result.frame, frame, asked.place);
      assert.equal(result.fitted, undefined);
    }
  });

  test('corners keep the edge gap; a point is where it says', () => {
    const gaps = { between: 0, edge: 8 };
    const corner = exactFrame(WINDOW, ONE, size('top-right'), gaps);
    assert.ok('frame' in corner);
    assert.deepEqual(corner.frame, rect(432, 33, 1000, 600));
    const low = exactFrame(WINDOW, ONE, size('bottom-left'), gaps);
    assert.ok('frame' in low);
    assert.deepEqual(low.frame, rect(8, 222, 1000, 600));
    const at = exactFrame(WINDOW, ONE, size('at', { x: 0, y: 0 }), gaps);
    assert.ok('frame' in at);
    assert.deepEqual(at.frame, rect(0, 25, 1000, 600));
  });

  test('larger than the display: made to fit, and said', () => {
    const result = exactFrame(WINDOW, ONE, {
      width: 2000,
      height: 1000,
      place: 'centre',
    });
    assert.ok('frame' in result);
    assert.deepEqual(result.frame, rect(0, 25, 1440, 805));
    assert.equal(result.fitted, true);
  });

  test('a point too far right or down stays on the display', () => {
    const result = exactFrame(WINDOW, ONE, size('at', { x: 1000, y: 700 }));
    assert.ok('frame' in result);
    assert.deepEqual(result.frame, rect(440, 230, 1000, 600));
  });

  test('its form', () => {
    assert.deepEqual(
      readExactForm({ width: ' 1000', height: '600', place: 'centre' }),
      { size: { width: 1000, height: 600, place: 'centre' } },
    );
    assert.deepEqual(
      readExactForm({
        width: '1000',
        height: '600',
        place: 'at',
        x: '10',
        y: '0',
      }),
      { size: { width: 1000, height: 600, place: 'at', x: 10, y: 0 } },
    );
    const bad = readExactForm({
      width: '10',
      height: '12.5',
      place: 'nowhere',
    });
    assert.ok('errors' in bad);
    assert.deepEqual(Object.keys(bad.errors).sort(), [
      'height',
      'place',
      'width',
    ]);
    const noPoint = readExactForm({
      width: '1000',
      height: '600',
      place: 'at',
      x: '',
      y: '-4',
    });
    assert.ok('errors' in noPoint);
    assert.deepEqual(Object.keys(noPoint.errors).sort(), ['x', 'y']);
    assert.ok(
      'errors' in
        readExactForm({ width: '99999', height: '600', place: 'keep' }),
    );
  });
});

describe('the restore stack', () => {
  const A = rect(100, 100, 800, 600);
  const B = rect(0, 25, 720, 805);
  const C = rect(720, 25, 720, 805);

  test('goes back through each place, the latest first', () => {
    let stack = remember([], 42, A, B);
    stack = remember(stack, 42, B, C);
    assert.deepEqual(restoreTarget(stack, 42, C), B);
    stack = restored(stack, 42, C, B);
    assert.deepEqual(restoreTarget(stack, 42, B), A);
    stack = restored(stack, 42, B, A);
    assert.equal(restoreTarget(stack, 42, A), null);
    assert.deepEqual(stack, []);
  });

  test('a window moved by hand since, or another app’s, has none', () => {
    const stack = remember([], 42, A, B);
    assert.equal(restoreTarget(stack, 42, rect(5, 5, 720, 805)), null);
    assert.equal(restoreTarget(stack, 7, B), null);
    // An app that rounds what it is given is still the same place.
    assert.deepEqual(restoreTarget(stack, 42, rect(1, 26, 719, 806)), A);
  });

  test('a move that left it where it was adds nothing', () => {
    assert.deepEqual(remember([], 42, A, A), []);
    const stack = remember([], 42, A, B);
    assert.deepEqual(remember(stack, 42, B, B), stack);
  });

  test('ten places a window, the oldest dropped', () => {
    let stack: RestoreEntry[] = [];
    let at = rect(0, 0, 500, 500);
    for (let i = 1; i <= RESTORE_DEPTH + 3; i++) {
      const next = rect(i * 10, 0, 500, 500);
      stack = remember(stack, 42, at, next);
      at = next;
    }
    assert.equal(stack.length, 1);
    assert.equal(stack[0].before.length, RESTORE_DEPTH);
    assert.deepEqual(stack[0].before[0], rect(30, 0, 500, 500));
  });

  test('so many windows, those moved longest ago forgotten first', () => {
    let stack: RestoreEntry[] = [];
    for (let pid = 1; pid <= RESTORE_WINDOWS + 2; pid++) {
      stack = remember(stack, pid, A, B);
    }
    assert.equal(stack.length, RESTORE_WINDOWS);
    assert.equal(restoreTarget(stack, 1, B), null);
    assert.deepEqual(restoreTarget(stack, RESTORE_WINDOWS + 2, B), A);
  });

  test('two windows of one app, each its own', () => {
    let stack = remember([], 42, A, B);
    stack = remember(stack, 42, rect(50, 50, 400, 400), C);
    assert.deepEqual(restoreTarget(stack, 42, B), A);
    assert.deepEqual(restoreTarget(stack, 42, C), rect(50, 50, 400, 400));
    // One moved where the other was left: the other can't be told apart.
    stack = remember(stack, 42, C, B);
    assert.deepEqual(restoreTarget(stack, 42, B), C);
    assert.equal(stack.length, 1);
  });
});

describe('finding a saved window again', () => {
  test('titles as they change on their own', () => {
    assert.equal(plainTitle('Report.txt — Edited'), 'report.txt');
    assert.equal(plainTitle('• Notes (Edited)'), 'notes');
    assert.equal(plainTitle('Inbox (12)'), plainTitle('Inbox (3)'));
    assert.equal(titleScore('Inbox (3)', 'Inbox (3)'), 4);
    assert.equal(titleScore('Inbox (3)', 'Inbox (12)'), 3);
    assert.equal(titleScore('Report.txt', 'Report.txt — Edited'), 3);
    const near = titleScore('offlane — main — zsh', 'offlane — tests — zsh');
    assert.ok(near > 1 && near < 2, String(near));
    assert.equal(titleScore('Mail', 'Calendar'), 0);
    assert.equal(titleScore('', ''), 0);
  });

  test('each to the window of its app whose title fits best', () => {
    const saved = [
      { bundleId: 'com.apple.Terminal', title: 'offlane — build' },
      { bundleId: 'com.apple.Terminal', title: 'offlane — tests' },
      { bundleId: 'com.apple.Safari', title: 'Inbox (3)' },
    ];
    const open = [
      { bundleId: 'com.apple.Safari', title: 'Inbox (12)' },
      { bundleId: 'com.apple.Terminal', title: 'offlane — tests' },
      { bundleId: 'com.apple.Terminal', title: 'offlane — build' },
    ];
    assert.deepEqual(matchLayout(saved, open), [
      { saved: 0, open: 2 },
      { saved: 1, open: 1 },
      { saved: 2, open: 0 },
    ]);
  });

  test('titles that changed entirely still take what is left of the app, in order', () => {
    const saved = [
      { bundleId: 'com.example.editor', title: 'a.md' },
      { bundleId: 'com.example.editor', title: 'b.md' },
    ];
    const open = [
      { bundleId: 'com.example.editor', title: 'c.md' },
      { bundleId: 'com.example.editor', title: 'b.md' },
      { bundleId: 'com.example.editor', title: 'd.md' },
    ];
    assert.deepEqual(matchLayout(saved, open), [
      { saved: 0, open: 0 },
      { saved: 1, open: 1 },
    ]);
  });

  test('never another app’s window, nor one window twice', () => {
    const saved = [
      { bundleId: 'com.apple.mail', title: 'Inbox' },
      { bundleId: 'com.apple.Safari', title: 'Start' },
      { bundleId: 'com.apple.Safari', title: 'Start' },
    ];
    const open = [
      { bundleId: 'com.apple.Notes', title: 'Inbox' },
      { bundleId: 'com.apple.Safari', title: 'Start' },
    ];
    assert.deepEqual(matchLayout(saved, open), [{ saved: 1, open: 1 }]);
  });
});

describe('the windows open now', () => {
  test('those that can be laid out, each keeping its place in its app', () => {
    const listed = [
      {
        pid: 10,
        bundleId: 'com.apple.Safari',
        name: 'Safari',
        windows: [
          null,
          { title: 'Start', x: 0, y: 25, width: 800, height: 600 },
          {
            title: 'Small',
            x: 0,
            y: 0,
            width: 10,
            height: 10,
            minimised: true,
          },
          {
            title: 'Film',
            x: 0,
            y: 0,
            width: 10,
            height: 10,
            fullScreen: true,
          },
        ],
      },
      {
        pid: 11,
        bundleId: 'app.offlane.Offlane',
        name: 'Offlane',
        windows: [{ title: 'Offlane', x: 0, y: 0, width: 500, height: 500 }],
      },
      { pid: -1, bundleId: 'bad', windows: [] },
      { pid: 12, bundleId: '', windows: [] },
      'nothing',
    ];
    assert.deepEqual(
      readOpenWindows(listed, (id) => id === 'app.offlane.Offlane'),
      [
        {
          pid: 10,
          bundleId: 'com.apple.Safari',
          app: 'Safari',
          index: 1,
          title: 'Start',
          frame: rect(0, 25, 800, 600),
        },
      ],
    );
    assert.deepEqual(readOpenWindows('windows'), []);
  });
});

describe('the forms', () => {
  test('fractions as people write them', () => {
    const cases: [string, number | null][] = [
      ['1/3', 1 / 3],
      [' 2 / 5 ', 0.4],
      ['33%', 0.33],
      ['0.5', 0.5],
      ['.25', 0.25],
      ['0', 0],
      ['1', 1],
      ['3/2', null],
      ['1/0', null],
      ['150%', null],
      ['1.5', null],
      ['-0.5', null],
      ['half', null],
      ['', null],
    ];
    for (const [text, value] of cases) {
      assert.equal(readFraction(text), value, text);
    }
  });

  test('a part read from its form, or what is wrong with it', () => {
    assert.deepEqual(
      readPartForm({ left: '0', top: '0', width: '2/5', height: '1' }),
      { part: { x: 0, y: 0, width: 0.4, height: 1 } },
    );
    assert.deepEqual(
      readPartForm({ left: 'a', top: '0', width: '0', height: '1' }),
      {
        errors: {
          left: 'Use a fraction such as 1/3, 33% or 0.5',
          width: 'Use more than 0',
        },
      },
    );
    const over = readPartForm({
      left: '2/3',
      top: '1/2',
      width: '1/2',
      height: '1/2',
    });
    assert.ok('errors' in over);
    assert.deepEqual(Object.keys(over.errors), ['width']);
  });

  test('names', () => {
    assert.equal(nameProblem('Writing', ['Coding']), null);
    assert.equal(nameProblem('', []), 'Give it a name');
    assert.match(nameProblem('x'.repeat(61), []) ?? '', /up to 60/);
    assert.match(nameProblem('coding', ['Coding']) ?? '', /already/);
    assert.match(nameProblem('a\u0007b', []) ?? '', /letters/);
  });
});

describe('what is kept', () => {
  const layout = {
    id: 'abcdef0123456789',
    name: 'Writing',
    windows: [
      {
        bundleId: 'com.apple.Notes',
        app: 'Notes',
        title: 'Draft',
        frame: rect(0, 25, 720, 805),
      },
    ],
  };
  const command = {
    id: '0123456789abcdef',
    name: 'Left Two-Fifths',
    part: { x: 0, y: 0, width: 0.4, height: 1 },
  };

  test('is read as it was kept', () => {
    assert.deepEqual(
      readWindowSets({ layouts: [layout], commands: [command] }),
      {
        layouts: [layout],
        commands: [command],
      },
    );
  });

  test('anything unsound is left out, each on its own', () => {
    const read = readWindowSets({
      layouts: [
        layout,
        { ...layout, name: 'Again' },
        { ...layout, id: '1111111111111111', name: 'writing' },
        { ...layout, id: 'NOT-AN-ID', name: 'Other' },
        { ...layout, id: '2222222222222222', name: 'Empty', windows: [] },
        {
          ...layout,
          id: '3333333333333333',
          name: 'Bad',
          windows: [{ ...layout.windows[0], frame: rect(0, 0, 0, 0) }],
        },
        {
          ...layout,
          id: '4444444444444444',
          name: 'Half Good',
          windows: [...layout.windows, { bundleId: 7 }],
        },
      ],
      commands: [
        command,
        {
          ...command,
          id: '5555555555555555',
          name: 'Too Wide',
          part: { x: 0.5, y: 0, width: 0.6, height: 1 },
        },
        { ...command, id: '6666666666666666', name: ' Spaced ' },
      ],
    });
    assert.deepEqual(
      read.layouts.map(({ name, windows }) => [name, windows.length]),
      [
        ['Writing', 1],
        ['Half Good', 1],
      ],
    );
    assert.deepEqual(
      read.commands.map(({ name }) => name),
      ['Left Two-Fifths'],
    );
    for (const bad of [null, 'sets', 7, { layouts: 'x' }]) {
      assert.deepEqual(readWindowSets(bad), { layouts: [], commands: [] });
    }
  });

  test('no more than there may be', () => {
    const many = Array.from({ length: MAX_LAYOUTS + 5 }, (_, i) => ({
      ...layout,
      id: `layout${String(i).padStart(4, '0')}`,
      name: `Layout ${i}`,
    }));
    assert.equal(readWindowSets({ layouts: many }).layouts.length, MAX_LAYOUTS);
  });

  test('a part must be within the display', () => {
    assert.deepEqual(readPart({ x: 0, y: 0, width: 1, height: 1 }), {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    });
    for (const bad of [
      { x: -0.1, y: 0, width: 0.5, height: 1 },
      { x: 0, y: 0, width: 0, height: 1 },
      { x: 0.5, y: 0, width: 0.6, height: 1 },
      { x: 0, y: 0, width: Infinity, height: 1 },
      { x: '0', y: 0, width: 1, height: 1 },
      null,
    ]) {
      assert.equal(readPart(bad), null, JSON.stringify(bad));
    }
  });

  test('in the launcher’s file, with the gaps, checked as it is read', () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'windowsets-')));
    try {
      const file = path.join(dir, 'launcher.json');
      const store = new LauncherStore(file);
      assert.deepEqual(store.windowSets(), { layouts: [], commands: [] });
      store.saveWindowSets({ layouts: [layout], commands: [command] });
      store.setSettings({ windowGap: 12, screenEdgeGap: 4 });
      store.flush();
      const again = new LauncherStore(file);
      assert.deepEqual(again.windowSets(), {
        layouts: [layout],
        commands: [command],
      });
      assert.equal(again.getSettings().windowGap, 12);
      assert.equal(again.getSettings().screenEdgeGap, 4);
      writeFileSync(
        file,
        JSON.stringify({
          v: 1,
          settings: { windowGap: 500, screenEdgeGap: -3 },
          windowSets: { layouts: 'none' },
        }),
      );
      const bad = new LauncherStore(file);
      assert.equal(bad.getSettings().windowGap, 0);
      assert.equal(bad.getSettings().screenEdgeGap, 0);
      assert.deepEqual(bad.windowSets(), { layouts: [], commands: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a gap from Settings is checked before it is kept', () => {
    assert.deepEqual(checkPatch({ windowGap: 8, screenEdgeGap: 0 }), {
      windowGap: 8,
      screenEdgeGap: 0,
    });
    for (const bad of [-1, 2.5, MAX_GAP + 1, '8', null]) {
      assert.throws(() => checkPatch({ windowGap: bad }), /gap/);
      assert.throws(() => checkPatch({ screenEdgeGap: bad }), /gap/);
    }
  });

  test('the grid’s columns and rows from Settings are checked before they are kept', () => {
    assert.deepEqual(checkPatch({ gridColumns: 8, gridRows: 2 }), {
      gridColumns: 8,
      gridRows: 2,
    });
    for (const bad of [1, 13, 2.5, '6', null]) {
      assert.throws(() => checkPatch({ gridColumns: bad }), /columns/);
      assert.throws(() => checkPatch({ gridRows: bad }), /rows/);
    }
  });

  test('the grid’s size in the launcher’s file, as it starts unless changed', () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'windowgrid-')));
    try {
      const file = path.join(dir, 'launcher.json');
      const store = new LauncherStore(file);
      assert.equal(store.getSettings().gridColumns, 6);
      assert.equal(store.getSettings().gridRows, 4);
      store.setSettings({ gridColumns: 12, gridRows: 3 });
      store.flush();
      const again = new LauncherStore(file);
      assert.equal(again.getSettings().gridColumns, 12);
      assert.equal(again.getSettings().gridRows, 3);
      writeFileSync(
        file,
        JSON.stringify({ v: 1, settings: { gridColumns: 40, gridRows: 'x' } }),
      );
      const bad = new LauncherStore(file);
      assert.equal(bad.getSettings().gridColumns, 6);
      assert.equal(bad.getSettings().gridRows, 4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('as launcher rows', () => {
  const layoutId = layoutItemId('abcdef0123456789');
  const commandId = commandItemId('0123456789abcdef');

  test('their ids', () => {
    assert.deepEqual(windowSetOf(layoutId), {
      kind: 'layout',
      id: 'abcdef0123456789',
    });
    assert.deepEqual(windowSetOf(commandId), {
      kind: 'command',
      id: '0123456789abcdef',
    });
    for (const bad of [
      'window-layout:',
      'window-layout:../x',
      'window-command:ABCDEFGH',
      'window-layoutabcdef0123456789',
    ]) {
      assert.equal(windowSetOf(bad), null, bad);
    }
  });

  test('only one main still keeps is run', () => {
    const tools = new Set<string>();
    assert.equal(checkItemId(layoutId, tools), null);
    assert.deepEqual(checkItemId(layoutId, tools, { has: () => true }), {
      kind: 'window-layout',
      itemId: layoutId,
      set: 'layout',
      id: 'abcdef0123456789',
    });
    assert.equal(
      checkItemId('window-layout:nope', tools, { has: () => true }),
      null,
    );
  });

  test('what can be done to each, by name', () => {
    const titles = (itemId: string) => {
      const item = checkItemId(itemId, new Set(), { has: () => true });
      assert.ok(item);
      return describeActions(item).map(({ title }) => title);
    };
    assert.deepEqual(titles(layoutId), [
      'Apply Layout',
      'Set Alias…',
      'Set Hotkey…',
      'Copy Deep Link',
      'Reset Ranking',
      'Delete Layout',
    ]);
    assert.equal(titles(commandId)[0], 'Run Command');
    assert.equal(titles(commandId).at(-1), 'Delete Command');
  });

  test('each can have a hotkey and a link, and is listed in Keys and Names', () => {
    assert.ok(mayHaveHotkey(layoutId) && mayDeepLink(commandId));
    assert.ok(DEEP_LINK_KINDS.includes('window-layout'));
    assert.equal(keysKindOf(layoutId), 'window-layout');
    assert.equal(keysKindOf(commandId), 'window-layout');
  });

  test('the four commands are listed under Window Layouts', () => {
    for (const { id } of WINDOW_MORE_COMMANDS) {
      assert.ok(isWindowMore(id) && inWindowLayouts(id), id);
    }
    assert.ok(inWindowLayouts('command:window-left-half'));
    assert.equal(inWindowLayouts('command:system-sleep'), false);
  });
});
