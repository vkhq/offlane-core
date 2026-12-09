// SPDX-License-Identifier: GPL-3.0-or-later
// Drag to the Edge to Snap, as a tweak: while a window is dragged by its
// title bar, touching an edge or a corner of a display shows where it will
// go, and letting go there lays it out with the matching Window Layouts
// command. Holding ⌘ while dragging leaves the drag alone.
//
// The input monitor watches the left button and says where the pointer is
// a few times a second while it is held; nothing is kept from any app. The
// window under the pointer is read only twice a drag, while it isn't yet
// known whether a window is being moved by its title bar
// (shared/tweaks/edgeSnap.ts decides that, and the zones). The preview is
// an outline on the launcher's screen that clicks go through; the window
// is moved by Window Layouts, which remembers where it was for Restore.
// Stopped, its rules and the preview go, and no drag under way is snapped.
import type { InputMatch } from '../../shared/input/rules';
import { EDGE_SNAP } from '../../shared/tweaks/catalog';
import {
  type Point,
  SNAP_COMMAND_DRAG_ID,
  SNAP_DRAG_ID,
  SNAP_OVERLAY_ID,
  SNAP_PRESS_ID,
  type SnapDrag,
  snapRules,
  type SnapTarget,
  snapZoneAt,
  trackDrag,
  wantsLook,
} from '../../shared/tweaks/edgeSnap';
import type { Display, Rect } from '../../shared/windows/layout';
import type { OverlayView } from '../../shared/launcher/overlay';
import type {
  SnapDone,
  WindowLayouts,
} from '../launcher/features/windowLayouts';
import type { OwnTweak, TweakContext } from './index';

/** Its name to the input monitor. */
export const EDGE_SNAP_OWNER = 'edge-snap';

export interface EdgeSnapDeps {
  /** Window Layouts, which reads and moves windows; null while the
   *  launcher has none. */
  windows: () => Pick<
    WindowLayouts,
    'canSnap' | 'windowUnder' | 'displays' | 'snapPreview' | 'snap'
  > | null;
  /** Shows an overlay on the launcher's screen; whether it was asked for. */
  overlay: (view: OverlayView) => boolean;
  hideOverlay: (id: string) => void;
  log?: (message: string) => void;
}

/** The tweak, with what the last drag let go of on an edge came to, for
 *  the tests. */
export interface EdgeSnap extends OwnTweak {
  last(): SnapDone | null;
}

/** One drag of the left button, from its press to its release. */
interface Dragging {
  drag: SnapDrag;
  /** The displays, read once a window is found being dragged. */
  displays: Display[];
  /** Where it would snap now, and the preview shown for it. */
  target: SnapTarget | null;
  shown: Rect | null;
}

const sameRect = (a: Rect | null, b: Rect | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height);

export function edgeSnapTweak(deps: EdgeSnapDeps): EdgeSnap {
  const log = (message: string) =>
    (deps.log ?? console.warn)(`[edge-snap] ${message}`);

  let input: TweakContext['input'] = null;
  let dragging: Dragging | null = null;
  let last: SnapDone | null = null;

  /** Shows the preview at `frame`, or hides it for null; only when that
   *  changes, so a drag along an edge doesn't ask the screen each time. */
  const preview = (state: Dragging, frame: Rect | null): void => {
    if (sameRect(state.shown, frame)) return;
    state.shown = frame;
    try {
      if (!frame) {
        deps.hideOverlay(SNAP_OVERLAY_ID);
        return;
      }
      deps.overlay({
        type: 'overlay',
        id: SNAP_OVERLAY_ID,
        place: { frame },
        content: { kind: 'frame' },
        clickThrough: true,
      });
    } catch (error) {
      log(`The preview couldn’t be shown: ${describe(error)}`);
    }
  };

  /** The drag ends: its preview goes. */
  const end = (): void => {
    const was = dragging;
    dragging = null;
    if (was) preview(was, null);
  };

  const moved = (state: Dragging, point: Point): void => {
    const windows = deps.windows();
    if (!windows) {
      state.drag = { stage: 'not' };
      return;
    }
    if (wantsLook(state.drag, point)) {
      state.drag = trackDrag(state.drag, point, windows.windowUnder(point));
      if (state.drag.stage === 'window') state.displays = windows.displays();
    }
    if (state.drag.stage !== 'window') return;
    state.target = snapZoneAt(point, state.displays);
    preview(
      state,
      state.target && windows.snapPreview(state.target, state.drag.window),
    );
  };

  const letGo = (state: Dragging): void => {
    const { drag, target } = state;
    end();
    if (drag.stage !== 'window' || !target) return;
    const windows = deps.windows();
    if (!windows) return;
    last = windows.snap(drag.window, drag.from, target);
  };

  const matched = (match: InputMatch): void => {
    if (!match.point) return;
    switch (match.id) {
      case SNAP_PRESS_ID:
        if (match.kind === 'down') {
          // A press while one is under way means its release was missed.
          end();
          dragging = {
            drag: { stage: 'pressed', press: match.point },
            displays: [],
            target: null,
            shown: null,
          };
        } else if (match.kind === 'up' && dragging) {
          letGo(dragging);
        }
        return;
      case SNAP_DRAG_ID:
        if (match.kind === 'drag' && dragging) moved(dragging, match.point);
        return;
      case SNAP_COMMAND_DRAG_ID:
        // ⌘ held: nothing is snapped while it is, and the preview goes.
        if (match.kind === 'drag' && dragging) {
          dragging.target = null;
          preview(dragging, null);
        }
        return;
      default:
        return;
    }
  };

  return {
    spec: EDGE_SNAP,
    last: () => last,
    start(ctx) {
      if (!ctx.input) throw new Error('This Mac can’t watch the mouse.');
      if (!deps.windows()?.canSnap()) {
        throw new Error('This Mac can’t move windows.');
      }
      dragging = null;
      const given = ctx.input.set(EDGE_SNAP_OWNER, {
        rules: snapRules(),
        match: (match) => {
          if (!input) return;
          try {
            matched(match);
          } catch (error) {
            end();
            log(`A drag couldn’t be followed: ${describe(error)}`);
          }
        },
      });
      if (!given.ok) throw new Error(given.error);
      input = ctx.input;
    },
    stop() {
      const was = input;
      input = null;
      end();
      was?.remove(EDGE_SNAP_OWNER);
    },
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
