// SPDX-License-Identifier: GPL-3.0-or-later
// Window Layouts: moves and sizes the window in front for each of its
// commands, puts it back with Restore, gives it an exact size, places it
// on a grid drawn over its display, and keeps the person's own: layouts that put every window back where it was saved,
// and commands that put the window in front in a part of its display. Where
// a window goes is decided in shared/windows/; the native part reads the
// windows and the displays and moves them, which needs Accessibility. The
// one owner of what was done last, which is how a half asked for again
// becomes two thirds, of where each window was before, and of the grid
// showing now, all kept in memory only. No Electron import: the native part and what asks for
// Accessibility are passed in, so unit tests can load it.
import { randomBytes } from 'node:crypto';

import { Confirm } from '../../../shared/launcher/confirm';
import {
  ITEM_ACTIONS,
  type CheckedRun,
} from '../../../shared/launcher/commands';
import { rankScored } from '../../../shared/launcher/rank';
import type {
  LauncherItem,
  RunDone,
  RunResult,
  ScoredItem,
} from '../../../shared/launcher/types';
import type { FormResult, FormValues } from '../../../shared/launcher/views';
import type { OverlayView } from '../../../shared/launcher/overlay';
import {
  DEFAULT_GRID,
  GRID_HINT,
  type GridInput,
  type GridSelection,
  type GridSize,
  gridStep,
  gridFrame,
  sameSelection,
  spanOf,
  startSelection,
} from '../../../shared/windows/grid';
import {
  carriedPoint,
  greenButtonStep,
  type Point,
} from '../../../shared/tweaks/fillScreen';
import {
  SNAP_COMMANDS,
  snapFrame,
  type SnapTarget,
} from '../../../shared/tweaks/edgeSnap';
import {
  layoutOf,
  WINDOW_MORE_COMMANDS,
  type WindowCommandId,
  type WindowMoreId,
} from '../../../shared/windows/commands';
import {
  clampTo,
  type Display,
  displayOf,
  EXACT_PLACES,
  type ExactPlace,
  exactFrame,
  type Gaps,
  type LastLayout,
  type LayoutResult,
  type LayoutWindow,
  layoutArea,
  layoutFrame,
  nextStep,
  NO_GAPS,
  partFrame,
  type Rect,
  readDisplays,
  readRect,
  readWindow,
  sameFrame,
  settled,
} from '../../../shared/windows/layout';
import {
  remember,
  type RestoreStack,
  restored,
  restoreTarget,
} from '../../../shared/windows/restore';
import {
  commandItemId,
  type CustomCommand,
  layoutItemId,
  matchLayout,
  MAX_CUSTOM_COMMANDS,
  MAX_LAYOUT_WINDOWS,
  MAX_LAYOUTS,
  nameProblem,
  NO_WINDOW_SETS,
  readExactForm,
  readOpenWindows,
  readPartForm,
  type SavedLayout,
  type WindowSets,
  windowSetOf,
} from '../../../shared/windows/saved';
import type { LauncherNative } from '../../native/launcher';
import type { Learnt } from '../search';
import type { Views } from '../views';

export interface WindowLayoutDeps {
  native: () => Pick<
    LauncherNative,
    | 'focusedWindow'
    | 'setWindowFrame'
    | 'screens'
    | 'appWindows'
    | 'setAppWindowFrame'
    | 'windowAt'
    | 'setWindowFrameAt'
    | 'pressFullScreenButtonAt'
  > | null;
  /** Whether Offlane has Accessibility; has macOS ask, if `ask`. */
  trusted: (ask: boolean) => boolean;
  hidePanel: () => Promise<void>;
  /** The gaps chosen in Settings, read as each command runs. */
  gaps?: () => Gaps;
  /** The grid chosen in Settings, read as the grid is shown. */
  grid?: () => GridSize;
  /** Asks the launcher's screen for an overlay, whose keys and drags, for
   *  a grid, go to `onInput`; whether it could. */
  overlay?: (
    view: OverlayView,
    onInput?: (input: GridInput) => void,
  ) => boolean;
  /** The overlay with that id goes. */
  hideOverlay?: (id: string) => void;
  /** Where Exact Size's and the saving forms are shown. */
  views?: Pick<Views, 'pushForm'>;
  /** The layouts and commands kept, which only this feature changes. */
  kept?: () => Readonly<WindowSets>;
  /** What is listed of them, where that may differ from what is kept: a
   *  folder being taken in shows only once it is all in. */
  listed?: () => Readonly<WindowSets>;
  keep?: (sets: WindowSets) => void;
  /** One was deleted: its alias, hotkey and ranking go with it. */
  forget?: (itemId: string) => void;
  /** What the launcher learnt from use, with the aliases given. */
  learnt?: () => Learnt;
  recordUse?: (itemId: string, query: string) => void;
  /** Offlane's own app, whose windows no layout keeps. */
  ownBundleId?: string;
  now?: () => number;
  /** A new layout's or command's id: a test's own. */
  newId?: () => string;
}

const note = (toast: string): RunDone => ({ kind: 'done', hide: false, toast });

/** What a click on the green button came to: the window filled, or put
 *  back, the button pressed as macOS would have, or nothing. */
export type GreenButtonDone = 'filled' | 'restored' | 'pressed' | 'nothing';

/** What letting go of a window on an edge came to. */
export type SnapDone = 'snapped' | 'nothing';

const xy = (point: Point): [number, number] => [point.x, point.y];

const ACCESSIBILITY =
  'Moving windows needs Accessibility. Allow it in Settings › Launcher.';

/** How many of the person's own are listed for what is typed. */
const FOUND = 8;

/** Exact Size's places, as its form names them. */
const PLACE_LABELS: Record<ExactPlace, string> = {
  keep: 'Where It Is',
  centre: 'Centre',
  'top-left': 'Top Left',
  'top-right': 'Top Right',
  'bottom-left': 'Bottom Left',
  'bottom-right': 'Bottom Right',
  at: 'At X and Y',
};

const titleOfMore = (id: WindowMoreId) =>
  WINDOW_MORE_COMMANDS.find((command) => command.id === id)?.title ?? '';

/** The grid overlay's id: there is only ever one. */
export const GRID_OVERLAY = 'window-grid';
/** The note said when the grid can't place the window. */
const GRID_NOTE = 'window-grid-note';

/** The grid showing now: the window it is for, the display it is over,
 *  and what is covered. */
interface GridSession {
  pid: number;
  /** The window as it was when the grid showed. */
  window: LayoutWindow;
  display: Display;
  /** The part of the display cut into cells: its visible part, less the
   *  gap at its edges. */
  area: Rect;
  size: GridSize;
  selection: GridSelection;
  /** Whether the pointer is down on it. */
  dragging: boolean;
}

/** The native part, able to do what the window in front needs. */
interface FrontNative {
  window: () => unknown;
  move: (pid: number, frame: Rect) => Rect | null;
  displays: () => Display[];
}

export class WindowLayouts {
  /** The last command done, for one asked for again to go on from. Kept
   *  in memory only, and forgotten with the launcher. */
  private last: LastLayout | null = null;
  /** Where each window was before it was moved, for Restore. In memory
   *  only, and forgotten with the launcher. */
  private stack: RestoreStack = [];
  /** The grid showing now, if one is. */
  private gridShown: GridSession | null = null;
  private readonly confirm: Confirm;

  constructor(private readonly deps: WindowLayoutDeps) {
    this.confirm = new Confirm(deps.now);
  }

  /** The native part, if it can do all three things the window in front
   *  needs. */
  private native(): FrontNative | null {
    const native = this.deps.native();
    return native?.focusedWindow && native.setWindowFrame && native.screens
      ? {
          window: () => native.focusedWindow?.(),
          move: (pid, frame) => readRect(native.setWindowFrame?.(pid, frame)),
          displays: () => readDisplays(native.screens?.()),
        }
      : null;
  }

  /** Nothing is remembered of what was done: the launcher was turned off,
   *  or reset. */
  forget(): void {
    this.last = null;
    this.stack = [];
    this.leaveGrid();
  }

  private gaps(): Gaps {
    return this.deps.gaps?.() ?? NO_GAPS;
  }

  /** Throws unless Offlane has Accessibility. Without it macOS is asked,
   *  the first time; after that only Settings can change it. */
  private allowed(): void {
    if (this.deps.trusted(false)) return;
    this.deps.trusted(true);
    throw new Error(ACCESSIBILITY);
  }

  /** The native part and the window in front, ready to be moved; or what
   *  stops that, said in the panel, which then stays. */
  private front():
    | { native: FrontNative; window: LayoutWindow }
    | { said: RunDone } {
    const native = this.native();
    if (!native) throw new Error('Windows can’t be moved on this Mac');
    this.allowed();
    const window = readWindow(native.window());
    if (!window) return { said: note('There is no window to move') };
    if (window.fullScreen) {
      return { said: note('A window in full screen can’t be moved') };
    }
    return { native, window };
  }

  /**
   * Moves the window in front, the panel first out of the way, so the
   * window is in front again as it moves; where the app left it. An app
   * that wouldn’t take the size may have left it off the edge: it is put
   * back inside.
   */
  private async moveFront(
    native: FrontNative,
    pid: number,
    frame: Rect,
    visible: Rect,
  ): Promise<Rect> {
    await this.deps.hidePanel();
    const moved = native.move(pid, frame);
    if (!moved) {
      this.last = null;
      throw new Error('That window couldn’t be moved');
    }
    const inside = settled(moved, visible);
    return inside ? (native.move(pid, inside) ?? moved) : moved;
  }

  /** What a layout couldn't be worked out for, in words. */
  private cant(result: LayoutResult): RunDone | null {
    if (!('cant' in result)) return null;
    return note(
      result.cant === 'one-display'
        ? 'There is only one display'
        : 'There is no display to lay out on',
    );
  }

  /**
   * Does a command on the window in front. Without Accessibility macOS is
   * asked for it, the first time, and nothing is moved. What can't be
   * done to this window (there is none, it is in full screen, there is no
   * other display) is said in the panel, which then stays.
   */
  async run(id: WindowCommandId): Promise<RunResult> {
    const front = this.front();
    if ('said' in front) return front.said;
    const { native, window } = front;
    const command = layoutOf(id);
    const step = nextStep(this.last, command, window);
    const to = layoutFrame(
      command,
      window,
      native.displays(),
      step,
      this.gaps(),
    );
    if ('cant' in to) return this.cant(to) as RunDone;
    const frame = await this.moveFront(
      native,
      window.pid,
      to.frame,
      to.display.visible,
    );
    this.stack = remember(this.stack, window.pid, window.frame, frame);
    this.last = { pid: window.pid, command, step, frame };
    return { kind: 'done', hide: true };
  }

  /** Runs one of the commands that do more than lay out by a rule. */
  async runMore(id: WindowMoreId): Promise<RunResult> {
    switch (id) {
      case 'command:window-restore':
        return this.restore();
      case 'command:window-exact-size':
        return this.exactSizeForm();
      case 'command:window-grid':
        return this.showGrid();
      case 'command:window-save-layout':
        return this.saveLayoutForm();
      case 'command:window-new-command':
        return this.newCommandForm();
      default: {
        const unhandled: never = id;
        throw new Error(`Unhandled window command ${String(unhandled)}`);
      }
    }
  }

  /**
   * Puts the window in front back where it was before it was last moved
   * here; again, further back, up to ten times. A window moved by hand
   * since is left where the person put it.
   */
  async restore(): Promise<RunResult> {
    const front = this.front();
    if ('said' in front) return front.said;
    const { native, window } = front;
    const target = restoreTarget(this.stack, window.pid, window.frame);
    if (!target) return note('There is nowhere to put this window back to');
    // The displays may have changed since: it goes back within one.
    const display = displayOf(target, native.displays());
    if (!display) return note('There is no display to lay out on');
    const frame = clampTo(target, display.visible);
    const moved = await this.moveFront(
      native,
      window.pid,
      frame,
      display.visible,
    );
    this.stack = restored(this.stack, window.pid, window.frame, moved);
    this.last = null;
    return { kind: 'done', hide: true };
  }

  // ---- The green button

  /** Whether this Mac can fill the window under a green button. */
  canFillAt(): boolean {
    const native = this.deps.native();
    return Boolean(
      native?.windowAt && native.setWindowFrameAt && native.screens,
    );
  }

  /**
   * A click on the green button at `at` was kept from its app: the window
   * fills its display's visible part, or goes back to where it was before
   * it was filled, as the button toggles. Where that can't be done, the
   * button is pressed, as the click would have, so the click is never
   * simply lost. What was done.
   */
  greenButton(at: Point): GreenButtonDone {
    const native = this.deps.native();
    if (!native?.windowAt || !native.setWindowFrameAt || !native.screens) {
      return 'nothing';
    }
    const press = (): GreenButtonDone =>
      native.pressFullScreenButtonAt?.(at.x, at.y) === true
        ? 'pressed'
        : 'nothing';
    const window = readWindow(native.windowAt(at.x, at.y));
    if (!window) return press();
    const step = greenButtonStep(
      window,
      readDisplays(native.screens()),
      this.stack,
      this.gaps(),
    );
    if (step.do === 'press') return press();
    if (step.do === 'nothing') return 'nothing';
    const moved = readRect(
      native.setWindowFrameAt(at.x, at.y, window.pid, step.frame),
    );
    if (!moved) return press();
    // An app that wouldn't take the size may have left it off the edge:
    // it is put back inside, found by its button where that is now.
    const inside = settled(moved, step.display.visible);
    const frame =
      (inside &&
        readRect(
          native.setWindowFrameAt(
            ...xy(carriedPoint(at, window.frame, moved)),
            window.pid,
            inside,
          ),
        )) ||
      moved;
    if (step.do === 'fill') {
      this.stack = remember(this.stack, window.pid, window.frame, frame);
      this.last = { pid: window.pid, command: 'fill', step: 0, frame };
      return 'filled';
    }
    this.stack = restored(this.stack, window.pid, window.frame, frame);
    this.last = null;
    return 'restored';
  }

  // ---- Dragging to an edge

  /** Whether this Mac can tell the window being dragged and snap it. */
  canSnap(): boolean {
    const native = this.deps.native();
    return Boolean(
      native?.windowAt &&
      native.focusedWindow &&
      native.setWindowFrame &&
      native.screens,
    );
  }

  /** The window under a point, as Accessibility reads it; null where
   *  there is none, or it can't be read. */
  windowUnder(at: Point): LayoutWindow | null {
    return readWindow(this.deps.native()?.windowAt?.(at.x, at.y));
  }

  /** The displays, read now. */
  displays(): Display[] {
    return readDisplays(this.deps.native()?.screens?.());
  }

  /** Where a window snapped to a zone would go, with the gaps chosen: what
   *  the preview shows. */
  snapPreview(target: SnapTarget, window: LayoutWindow): Rect {
    return snapFrame(target, window, this.gaps());
  }

  /**
   * A window dragged by its title bar was let go of on a zone: it is laid
   * out there by the zone's command, on that display. It is found as the
   * window in front, which pressing its title bar made it, and only if it
   * is still the one dragged, at the same size; where it was before the
   * drag is remembered, so Restore puts it back there. What was done.
   */
  snap(dragged: LayoutWindow, from: Rect, target: SnapTarget): SnapDone {
    const native = this.native();
    if (!native) return 'nothing';
    const window = readWindow(native.window());
    if (
      !window ||
      window.fullScreen ||
      window.pid !== dragged.pid ||
      Math.abs(window.frame.width - dragged.frame.width) > 2 ||
      Math.abs(window.frame.height - dragged.frame.height) > 2
    ) {
      return 'nothing';
    }
    // The displays may have changed during the drag: it goes to the one
    // the pointer was on only if that is still there.
    const display = native
      .displays()
      .find((one) => one.id === target.display.id);
    if (!display) return 'nothing';
    const to = snapFrame({ ...target, display }, window, this.gaps());
    const moved = native.move(window.pid, to);
    if (!moved) return 'nothing';
    // An app that wouldn't take the size may have left it off the edge.
    const inside = settled(moved, display.visible);
    const frame = (inside && native.move(window.pid, inside)) || moved;
    this.stack = remember(this.stack, window.pid, from, frame);
    this.last = {
      pid: window.pid,
      command: SNAP_COMMANDS[target.zone],
      step: 0,
      frame,
    };
    return 'snapped';
  }

  // ---- The grid

  /**
   * Shows a grid over the display the window in front is on, its cells
   * covering where the window is now, and hides the panel. Each key or drag
   * on it then comes to `gridInput`. One showing already gives way to this
   * one, for the window in front now.
   */
  async showGrid(): Promise<RunResult> {
    const { overlay } = this.deps;
    if (!overlay) throw new Error('That isn’t offered');
    const front = this.front();
    if ('said' in front) return front.said;
    const { native, window } = front;
    const display = displayOf(window.frame, native.displays());
    if (!display) return note('There is no display to lay out on');
    const size = this.deps.grid?.() ?? DEFAULT_GRID;
    const area = layoutArea(display.visible, this.gaps().edge);
    this.leaveGrid();
    const session: GridSession = {
      pid: window.pid,
      window,
      display,
      area,
      size,
      selection: startSelection(area, size, window.frame),
      dragging: false,
    };
    // The panel goes first: the grid has the keys once it shows.
    await this.deps.hidePanel();
    this.gridShown = session;
    if (!this.drawGrid(session)) {
      this.gridShown = null;
      throw new Error('The grid can’t be shown here');
    }
    return { kind: 'done', hide: true };
  }

  /** Asks the screen for the grid as the session has it now. */
  private drawGrid(session: GridSession): boolean {
    return (
      this.deps.overlay?.(
        {
          type: 'overlay',
          id: GRID_OVERLAY,
          place: { frame: session.area },
          content: {
            kind: 'grid',
            columns: session.size.columns,
            rows: session.size.rows,
            selected: spanOf(session.selection),
            title: GRID_HINT,
          },
          clickThrough: false,
        },
        (input) => this.gridInput(input),
      ) ?? false
    );
  }

  /** The grid goes, if one shows, with nothing moved. */
  private leaveGrid(): void {
    if (!this.gridShown) return;
    this.gridShown = null;
    this.deps.hideOverlay?.(GRID_OVERLAY);
  }

  /**
   * A key or a drag on the grid. An arrow or a drag shows what is covered
   * now; ↵, or the pointer coming up, puts the window there; Esc leaves it
   * where it was. Anything said after the grid has gone is let be. What
   * goes wrong as the window is placed is said in a note, as there is no
   * panel to say it in.
   */
  gridInput(input: GridInput): void {
    const session = this.gridShown;
    if (!session) return;
    const step = gridStep(
      session.selection,
      session.dragging,
      session.area,
      session.size,
      input,
    );
    switch (step.kind) {
      case 'leave':
        this.leaveGrid();
        return;
      case 'select': {
        const dragging = 'drag' in input;
        const same = sameSelection(step.selection, session.selection);
        session.selection = step.selection;
        session.dragging = dragging;
        // Only a change is drawn: the pointer moves often within a cell.
        if (!same) this.drawGrid(session);
        return;
      }
      case 'place':
        // Gone before the window is moved, so nothing more is taken.
        this.leaveGrid();
        this.placeOnGrid(session, step.selection).catch((error: unknown) => {
          this.deps.overlay?.({
            type: 'overlay',
            id: GRID_NOTE,
            place: { at: 'centre' },
            content: {
              kind: 'hud',
              title:
                error instanceof Error
                  ? error.message
                  : 'That window couldn’t be moved',
              tone: 'warning',
            },
            clickThrough: true,
            ms: 2500,
          });
        });
        return;
      default: {
        const unhandled: never = step;
        throw new Error(`Unhandled grid step ${String(unhandled)}`);
      }
    }
  }

  /**
   * Puts the window the grid was shown for in the cells covered, with the
   * gaps chosen. It is moved by its app, not as the window in front: the
   * grid has the keys while it shows, and the app's own window is still
   * the one it had in front.
   */
  private async placeOnGrid(
    session: GridSession,
    selection: GridSelection,
  ): Promise<void> {
    const native = this.native();
    if (!native) throw new Error('Windows can’t be moved on this Mac');
    this.allowed();
    const frame = gridFrame(
      session.area,
      session.size,
      selection,
      session.window,
      this.gaps().between,
    );
    const moved = await this.moveFront(
      native,
      session.pid,
      frame,
      session.display.visible,
    );
    this.stack = remember(this.stack, session.pid, session.window.frame, moved);
    this.last = null;
  }

  // ---- Exact Size

  private views() {
    if (!this.deps.views) throw new Error('That isn’t offered');
    return this.deps.views;
  }

  /** A form for the window in front's width and height and where it goes,
   *  starting at its size now. */
  exactSizeForm(): RunResult {
    const views = this.views();
    const front = this.front();
    if ('said' in front) return front.said;
    const { pid, frame } = front.window;
    return views.pushForm(
      {
        type: 'form',
        title: titleOfMore('command:window-exact-size'),
        submit: 'Resize Window',
        fields: [
          {
            id: 'width',
            kind: 'text',
            label: 'Width',
            value: String(Math.round(frame.width)),
            required: true,
          },
          {
            id: 'height',
            kind: 'text',
            label: 'Height',
            value: String(Math.round(frame.height)),
            required: true,
          },
          {
            id: 'place',
            kind: 'dropdown',
            label: 'Position',
            value: 'keep',
            options: EXACT_PLACES.map((value) => ({
              value,
              label: PLACE_LABELS[value],
            })),
          },
          {
            id: 'x',
            kind: 'text',
            label: 'X',
            value: '',
            placeholder: '0',
          },
          {
            id: 'y',
            kind: 'text',
            label: 'Y',
            value: '',
            placeholder: '0',
            hint: 'X and Y are for At X and Y: points from the top left of the display, below the menu bar.',
          },
        ],
      },
      (values) => this.exactSize(values, pid),
    );
  }

  /** Takes Exact Size's form, for the window it was opened on. */
  private async exactSize(
    values: FormValues,
    pid: number,
  ): Promise<FormResult> {
    const read = readExactForm(values);
    if ('errors' in read) return { kind: 'errors', errors: read.errors };
    const front = this.front();
    if ('said' in front) return front.said;
    const { native, window } = front;
    if (window.pid !== pid) {
      throw new Error('The window in front has changed. Try again.');
    }
    const to = exactFrame(window, native.displays(), read.size, this.gaps());
    if ('cant' in to) return this.cant(to) as RunDone;
    const frame = await this.moveFront(
      native,
      window.pid,
      to.frame,
      to.display.visible,
    );
    this.stack = remember(this.stack, window.pid, window.frame, frame);
    this.last = null;
    return { kind: 'done', hide: true };
  }

  // ---- The person's own layouts and commands

  private sets(): Readonly<WindowSets> {
    return this.deps.kept?.() ?? NO_WINDOW_SETS;
  }

  private keep(sets: WindowSets): void {
    if (!this.deps.keep) throw new Error('That isn’t offered');
    this.deps.keep(sets);
  }

  private newId(): string {
    return this.deps.newId?.() ?? randomBytes(8).toString('hex');
  }

  /** The windows open now that a layout can keep or move: none of
   *  Offlane's own. */
  private openWindows() {
    const native = this.deps.native();
    if (!native?.appWindows || !native.setAppWindowFrame) {
      throw new Error('Window layouts can’t be saved on this Mac');
    }
    this.allowed();
    const own = this.deps.ownBundleId;
    return {
      native,
      open: readOpenWindows(native.appWindows(), (id) => id === own),
    };
  }

  /** A form for the new layout's name. Every window open as it is sent is
   *  kept. */
  saveLayoutForm(): RunResult {
    const views = this.views();
    // Refused before anything is asked: there would be no saving it.
    this.openWindows();
    return views.pushForm(
      {
        type: 'form',
        title: titleOfMore('command:window-save-layout'),
        submit: 'Save Layout',
        fields: [
          {
            id: 'name',
            kind: 'text',
            label: 'Name',
            value: '',
            placeholder: 'Writing',
            required: true,
            hint: 'Every window open now is kept, with where it is. A layout with the same name is replaced.',
          },
        ],
      },
      (values) => this.saveLayout(values),
    );
  }

  private saveLayout(values: FormValues): FormResult {
    const name = typeof values.name === 'string' ? values.name.trim() : '';
    const problem = nameProblem(name, []);
    if (problem) return { kind: 'errors', errors: { name: problem } };
    const { open } = this.openWindows();
    if (open.length === 0) {
      return {
        kind: 'errors',
        errors: { name: 'There are no windows open to save' },
      };
    }
    const sets = this.sets();
    const same = sets.layouts.find(
      (layout) => layout.name.toLowerCase() === name.toLowerCase(),
    );
    if (!same && sets.layouts.length >= MAX_LAYOUTS) {
      return {
        kind: 'errors',
        errors: { name: `There can be ${MAX_LAYOUTS} layouts at most` },
      };
    }
    // One replaced keeps its id, and so its short name and hotkey.
    const layout: SavedLayout = {
      id: same?.id ?? this.newId(),
      name,
      windows: open
        .slice(0, MAX_LAYOUT_WINDOWS)
        .map(({ bundleId, app, title, frame }) => ({
          bundleId,
          app,
          title,
          frame,
        })),
    };
    this.keep({
      ...sets,
      layouts: same
        ? sets.layouts.map((one) => (one.id === same.id ? layout : one))
        : [...sets.layouts, layout],
    });
    return {
      kind: 'done',
      hide: false,
      pop: true,
      toast: `${same ? 'Replaced' : 'Saved'} “${name}”: find it by name, and give it a hotkey with ⌘K`,
      slow: true,
    };
  }

  /** A form for a command of the person's own: a name, and a part of the
   *  display as fractions. */
  newCommandForm(): RunResult {
    const views = this.views();
    const fraction = (id: string, label: string, value: string) => ({
      id,
      kind: 'text' as const,
      label,
      value,
      required: true,
    });
    return views.pushForm(
      {
        type: 'form',
        title: titleOfMore('command:window-new-command'),
        submit: 'Create Command',
        fields: [
          {
            id: 'name',
            kind: 'text',
            label: 'Name',
            value: '',
            placeholder: 'Left Two-Fifths',
            required: true,
          },
          fraction('left', 'Left', '0'),
          fraction('top', 'Top', '0'),
          fraction('width', 'Width', '1/2'),
          {
            ...fraction('height', 'Height', '1'),
            hint: 'Each is a fraction of the display, such as 1/3, 40% or 0.25, from its top left.',
          },
        ],
      },
      (values) => this.newCommand(values),
    );
  }

  private newCommand(values: FormValues): FormResult {
    const name = typeof values.name === 'string' ? values.name.trim() : '';
    const sets = this.sets();
    const errors: Record<string, string> = {};
    const problem = nameProblem(
      name,
      sets.commands.map((one) => one.name),
    );
    if (problem) errors.name = problem;
    const read = readPartForm(values);
    if ('errors' in read) Object.assign(errors, read.errors);
    if (Object.keys(errors).length > 0 || 'errors' in read) {
      return { kind: 'errors', errors };
    }
    if (sets.commands.length >= MAX_CUSTOM_COMMANDS) {
      return {
        kind: 'errors',
        errors: {
          name: `There can be ${MAX_CUSTOM_COMMANDS} window commands at most`,
        },
      };
    }
    const command: CustomCommand = { id: this.newId(), name, part: read.part };
    this.keep({ ...sets, commands: [...sets.commands, command] });
    return {
      kind: 'done',
      hide: false,
      pop: true,
      toast: `Created “${name}”: find it by name, and give it a hotkey with ⌘K`,
      slow: true,
    };
  }

  /** What a row's id names, if it is still kept. */
  private lookup(
    itemId: string,
  ):
    | { kind: 'layout'; layout: SavedLayout }
    | { kind: 'command'; command: CustomCommand }
    | null {
    const set = windowSetOf(itemId);
    if (!set) return null;
    const sets = this.sets();
    if (set.kind === 'layout') {
      const layout = sets.layouts.find((one) => one.id === set.id);
      return layout ? { kind: 'layout', layout } : null;
    }
    const command = sets.commands.find((one) => one.id === set.id);
    return command ? { kind: 'command', command } : null;
  }

  /** Whether a row is one still kept. */
  has(itemId: string): boolean {
    return this.lookup(itemId) !== null;
  }

  /** A row's name, for its alias and hotkey; null once it is gone. */
  titleOf(itemId: string): string | null {
    const found = this.lookup(itemId);
    if (!found) return null;
    return found.kind === 'layout' ? found.layout.name : found.command.name;
  }

  private items(): LauncherItem[] {
    const { layouts, commands } = this.deps.listed?.() ?? this.sets();
    const row = (
      id: string,
      title: string,
      subtitle: string,
      keywords: string[],
    ): LauncherItem => ({
      id,
      source: 'window-layout',
      title,
      subtitle,
      keywords: ['window', 'layout', ...keywords],
      actions: [...ITEM_ACTIONS['window-layout']],
    });
    return [
      ...layouts.map((layout) =>
        row(layoutItemId(layout.id), layout.name, 'Window Layout', [
          'arrangement',
          'windows',
          // Found by its apps too, each once.
          ...new Set(layout.windows.map(({ app }) => app)),
        ]),
      ),
      ...commands.map((command) =>
        row(commandItemId(command.id), command.name, 'Window Layouts', [
          'resize',
          'tile',
        ]),
      ),
    ];
  }

  /** The person's own matching what is typed in the launcher's search. */
  search(text: string): ScoredItem[] {
    if (!text.trim()) return [];
    const items = this.items();
    if (items.length === 0) return [];
    return rankScored(
      text,
      items,
      {
        ...(this.deps.learnt?.() ?? {
          frecency: {},
          affinity: {},
          aliases: {},
        }),
        now: (this.deps.now ?? Date.now)(),
      },
      FOUND,
    );
  }

  /** Runs a row of the person's own, or deletes it once that is asked for
   *  twice. */
  async runItem(
    run: Extract<CheckedRun, { kind: 'window-layout' }>,
  ): Promise<RunResult> {
    const found = this.lookup(run.itemId);
    if (!found) throw new Error('That isn’t there any more');
    switch (run.action) {
      case 'run': {
        const result =
          found.kind === 'layout'
            ? await this.apply(found.layout)
            : await this.runCommand(found.command);
        if (result.kind === 'done' && result.hide) {
          this.deps.recordUse?.(run.itemId, run.query);
        }
        return result;
      }
      case 'delete-window-set':
        return this.remove(run.itemId, found.kind);
      default:
        throw new Error('Not an action for a window layout');
    }
  }

  /** Puts the window in front in a command's part of its display. */
  private async runCommand(command: CustomCommand): Promise<RunResult> {
    const front = this.front();
    if ('said' in front) return front.said;
    const { native, window } = front;
    const to = partFrame(command.part, window, native.displays(), this.gaps());
    if ('cant' in to) return this.cant(to) as RunDone;
    const frame = await this.moveFront(
      native,
      window.pid,
      to.frame,
      to.display.visible,
    );
    this.stack = remember(this.stack, window.pid, window.frame, frame);
    this.last = null;
    return { kind: 'done', hide: true };
  }

  /**
   * Puts each window of a saved layout back where it was saved: a window
   * of the same app, found by its title where that is the same or near,
   * and otherwise in the order they are listed. Apps with no window open
   * are left alone. A place that is on no display now is moved onto the
   * nearest. Each window moved can be put back with Restore, once it is
   * in front.
   */
  private async apply(layout: SavedLayout): Promise<RunResult> {
    const { native, open } = this.openWindows();
    const displays = readDisplays(native.screens?.());
    const pairs = matchLayout(layout.windows, open);
    if (pairs.length === 0) {
      return note('None of this layout’s apps has a window open');
    }
    if (displays.length === 0) return note('There is no display to lay out on');
    await this.deps.hidePanel();
    let moved = 0;
    for (const pair of pairs) {
      const saved = layout.windows[pair.saved];
      const window = open[pair.open];
      const display = displayOf(saved.frame, displays) as Display;
      const frame = clampTo(saved.frame, display.visible);
      if (sameFrame(frame, window.frame)) {
        moved += 1;
        continue;
      }
      const to = readRect(
        native.setAppWindowFrame?.(
          window.pid,
          window.index,
          window.title,
          frame,
        ),
      );
      if (!to) continue;
      moved += 1;
      this.stack = remember(this.stack, window.pid, window.frame, to);
    }
    this.last = null;
    if (moved === 0) throw new Error('None of those windows could be moved');
    return { kind: 'done', hide: true };
  }

  /** Deletes a layout or command once that is asked for twice; nothing of
   *  it is left: its short name, its hotkey, its ranking. */
  private remove(itemId: string, kind: 'layout' | 'command'): RunDone {
    const what = kind === 'layout' ? 'layout' : 'command';
    if (!this.confirm.ask(`delete ${itemId}`)) {
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: `Press ↵ again to delete this ${what}`,
      };
    }
    const sets = this.sets();
    const set = windowSetOf(itemId);
    this.keep({
      layouts: sets.layouts.filter(
        (one) => kind !== 'layout' || one.id !== set?.id,
      ),
      commands: sets.commands.filter(
        (one) => kind !== 'command' || one.id !== set?.id,
      ),
    });
    this.deps.forget?.(itemId);
    return {
      kind: 'done',
      hide: false,
      toast: kind === 'layout' ? 'Layout deleted' : 'Command deleted',
    };
  }
}
