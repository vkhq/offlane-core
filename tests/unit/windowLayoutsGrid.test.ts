// SPDX-License-Identifier: GPL-3.0-or-later
// Place Window on Grid as the launcher runs it, over a pretend Mac whose
// native part only does what it is asked and whose screen only keeps the
// overlays it is asked for. The grid shows where the window is, follows the
// keys and drags the screen says, and places the window with the gaps
// chosen. Also what is refused: no Accessibility, a window in full screen,
// a screen that shows no overlays, input once the grid has gone, and an
// app that won't move its window.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { OverlayView } from '../../shared/launcher/overlay';
import type { RunResult } from '../../shared/launcher/types';
import type { GridInput, GridSize } from '../../shared/windows/grid';
import type { Gaps, Rect } from '../../shared/windows/layout';
import {
  GRID_OVERLAY,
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

type Native = NonNullable<ReturnType<WindowLayoutDeps['native']>>;

/** Lets a window placed without being awaited finish moving. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

function setup(
  given: {
    trusted?: boolean;
    fullScreen?: boolean;
    noWindow?: boolean;
    resizable?: boolean;
    gaps?: Gaps;
    grid?: GridSize;
    /** A screen that shows no overlays. */
    noOverlays?: boolean;
    /** An app that won't move its window. */
    stuck?: boolean;
  } = {},
) {
  const window = {
    pid: 42,
    frame: rect(300, 200, 800, 500),
  };
  const done: string[] = [];
  let trusted = given.trusted ?? true;
  /** The overlays showing now, by id, and the input of each. */
  const shown = new Map<
    string,
    { view: OverlayView; onInput?: (input: GridInput) => void }
  >();
  /** How often the grid was asked for. */
  let drawn = 0;
  const show = (frame: Rect) =>
    `${frame.x},${frame.y} ${frame.width}×${frame.height}`;
  const native: Native = {
    focusedWindow: () =>
      given.noWindow
        ? null
        : {
            pid: window.pid,
            ...window.frame,
            resizable: given.resizable ?? true,
            fullScreen: given.fullScreen ?? false,
          },
    setWindowFrame: (pid, frame) => {
      done.push(`move ${pid}: ${show(frame)}`);
      if (given.stuck || pid !== window.pid) return null;
      window.frame = { ...frame };
      return frame;
    },
    screens: () => [DISPLAY],
  };
  const layouts = new WindowLayouts({
    native: () => native,
    trusted: () => trusted,
    hidePanel: async () => void done.push('hide'),
    gaps: () => given.gaps ?? { between: 0, edge: 0 },
    grid: () => given.grid ?? { columns: 6, rows: 4 },
    overlay: (view, onInput) => {
      if (given.noOverlays) return false;
      if (view.id === GRID_OVERLAY) drawn += 1;
      done.push(`show ${view.id}`);
      shown.set(view.id, { view, ...(onInput && { onInput }) });
      return true;
    },
    hideOverlay: (id) => {
      done.push(`hide ${id}`);
      shown.delete(id);
    },
  });
  /** What the screen says was done on the grid showing now. */
  const input = (said: GridInput) => {
    const grid = shown.get(GRID_OVERLAY);
    assert.ok(grid?.onInput, 'the grid shows');
    grid.onInput(said);
  };
  const grid = () => shown.get(GRID_OVERLAY)?.view;
  const selected = () => {
    const content = grid()?.content;
    return content?.kind === 'grid' ? content.selected : undefined;
  };
  return {
    layouts,
    window,
    done,
    shown,
    input,
    grid,
    selected,
    drawn: () => drawn,
    revoke: () => {
      trusted = false;
    },
  };
}

const hidden = (result: RunResult) =>
  result.kind === 'done' ? result.hide : undefined;

describe('the grid', () => {
  test('shows over the display, once the panel is hidden, covering where the window is', async () => {
    const { layouts, done, grid } = setup();
    const result = await layouts.runMore('command:window-grid');
    assert.equal(hidden(result), true);
    assert.deepEqual(done, ['hide', `show ${GRID_OVERLAY}`]);
    assert.deepEqual(grid(), {
      type: 'overlay',
      id: GRID_OVERLAY,
      place: { frame: DISPLAY.visible },
      content: {
        kind: 'grid',
        columns: 6,
        rows: 4,
        selected: { column: 1, row: 1, columns: 4, rows: 2 },
        title:
          'Drag across the cells, or use ←↑↓→ and ⇧ to grow. ↵ places the window; Esc leaves it.',
      },
      clickThrough: false,
    });
  });

  test('is cut as Settings says, inside the gap at the display’s edges', async () => {
    const { layouts, grid } = setup({
      grid: { columns: 3, rows: 2 },
      gaps: { between: 0, edge: 8 },
    });
    await layouts.showGrid();
    const view = grid();
    assert.deepEqual(view?.place, { frame: rect(8, 33, 1424, 789) });
    assert.equal(view?.content.kind === 'grid' && view.content.columns, 3);
    assert.equal(view?.content.kind === 'grid' && view.content.rows, 2);
  });

  test('follows the arrow keys, drawn again only when what is covered changes', async () => {
    const { layouts, input, selected, drawn } = setup();
    await layouts.showGrid();
    input({ key: 'right', shift: false });
    assert.deepEqual(selected(), { column: 2, row: 1, columns: 4, rows: 2 });
    input({ key: 'down', shift: true });
    assert.deepEqual(selected(), { column: 2, row: 1, columns: 4, rows: 3 });
    const before = drawn();
    // Already at the right edge: nothing changes, nothing is drawn.
    input({ key: 'right', shift: false });
    assert.equal(drawn(), before);
  });

  test('↵ places the window in the cells covered, and Restore puts it back', async () => {
    const { layouts, input, window, done, shown } = setup();
    await layouts.showGrid();
    input({ key: 'enter' });
    await settle();
    assert.deepEqual(window.frame, rect(240, 226, 960, 403));
    assert.equal(shown.has(GRID_OVERLAY), false);
    assert.ok(done.includes(`hide ${GRID_OVERLAY}`));
    await layouts.restore();
    assert.deepEqual(window.frame, rect(300, 200, 800, 500));
  });

  test('a drag places the window as the pointer comes up, with the gaps chosen', async () => {
    const { layouts, input, window, selected, drawn } = setup({
      gaps: { between: 10, edge: 8 },
    });
    await layouts.showGrid();
    input({ drag: 'start', x: 10, y: 40 });
    assert.deepEqual(selected(), { column: 0, row: 0, columns: 1, rows: 1 });
    const before = drawn();
    // Still in the same cell: nothing is drawn again.
    input({ drag: 'move', x: 20, y: 50 });
    assert.equal(drawn(), before);
    input({ drag: 'move', x: 700, y: 800 });
    assert.deepEqual(selected(), { column: 0, row: 0, columns: 3, rows: 4 });
    input({ drag: 'end', x: 700, y: 800 });
    await settle();
    // The left half of the area within the edge gap, drawn in by half the
    // gap between windows where it meets the right half.
    assert.deepEqual(window.frame, rect(8, 33, 707, 789));
  });

  test('a window whose size can’t be changed keeps it, in the middle of the cells', async () => {
    const { layouts, input, window } = setup({ resizable: false });
    await layouts.showGrid();
    input({ drag: 'start', x: 0, y: 25 });
    input({ drag: 'end', x: 700, y: 800 });
    await settle();
    assert.deepEqual(window.frame, rect(0, 178, 800, 500));
  });

  test('Esc leaves the window where it was, and nothing said after is taken', async () => {
    const { layouts, input, window, shown, done } = setup();
    await layouts.showGrid();
    const { onInput } = shown.get(GRID_OVERLAY) ?? {};
    input({ key: 'escape' });
    assert.equal(shown.has(GRID_OVERLAY), false);
    onInput?.({ key: 'enter' });
    onInput?.({ drag: 'end', x: 0, y: 25 });
    await settle();
    assert.deepEqual(window.frame, rect(300, 200, 800, 500));
    assert.equal(
      done.some((one) => one.startsWith('move')),
      false,
    );
  });

  test('asked for again, the one showing gives way', async () => {
    const { layouts, done, input, selected } = setup();
    await layouts.showGrid();
    input({ key: 'left', shift: false });
    await layouts.showGrid();
    assert.deepEqual(done, [
      'hide',
      `show ${GRID_OVERLAY}`,
      `show ${GRID_OVERLAY}`,
      `hide ${GRID_OVERLAY}`,
      'hide',
      `show ${GRID_OVERLAY}`,
    ]);
    assert.deepEqual(selected(), { column: 1, row: 1, columns: 4, rows: 2 });
  });

  test('goes, with nothing moved, when the launcher forgets what it did', async () => {
    const { layouts, shown, done } = setup();
    await layouts.showGrid();
    layouts.forget();
    assert.equal(shown.has(GRID_OVERLAY), false);
    layouts.gridInput({ key: 'enter' });
    await settle();
    assert.equal(
      done.some((one) => one.startsWith('move')),
      false,
    );
  });
});

describe('the grid refuses', () => {
  test('without Accessibility: nothing is shown', async () => {
    const { layouts, shown, done } = setup({ trusted: false });
    await assert.rejects(layouts.showGrid(), /Accessibility/);
    assert.equal(shown.size, 0);
    assert.deepEqual(done, []);
  });

  test('a window in full screen, or none, is said in the panel', async () => {
    for (const given of [{ fullScreen: true }, { noWindow: true }]) {
      const { layouts, shown } = setup(given);
      const result = await layouts.showGrid();
      assert.equal(hidden(result), false);
      assert.equal(shown.size, 0);
    }
  });

  test('a screen that shows no overlays, or none to ask', async () => {
    const { layouts } = setup({ noOverlays: true });
    await assert.rejects(layouts.showGrid(), /grid can’t be shown here/);
    layouts.gridInput({ key: 'enter' });
    const bare = new WindowLayouts({
      native: () => null,
      trusted: () => true,
      hidePanel: async () => undefined,
    });
    await assert.rejects(bare.showGrid(), /isn’t offered/);
  });

  test('an app that won’t move its window is said in a note', async () => {
    const { layouts, input, shown } = setup({ stuck: true });
    await layouts.showGrid();
    input({ key: 'enter' });
    await settle();
    const note = shown.get('window-grid-note')?.view;
    assert.equal(note?.clickThrough, true);
    assert.deepEqual(note?.content, {
      kind: 'hud',
      title: 'That window couldn’t be moved',
      tone: 'warning',
    });
  });

  test('Accessibility taken away while the grid shows: nothing is moved', async () => {
    const { layouts, input, revoke, done, shown } = setup();
    await layouts.showGrid();
    revoke();
    input({ key: 'enter' });
    await settle();
    assert.equal(
      done.some((one) => one.startsWith('move')),
      false,
    );
    const note = shown.get('window-grid-note')?.view;
    assert.match(
      note?.content.kind === 'hud' ? note.content.title : '',
      /Accessibility/,
    );
  });
});
