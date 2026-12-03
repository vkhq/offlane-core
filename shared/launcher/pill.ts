// SPDX-License-Identifier: GPL-3.0-or-later
// The small pill a hotkey's run shows near the pointer, with no panel: how
// it goes, then how it ended, for a moment. It never takes the keys or a
// click. What it says and where it goes are worked out here; no Electron,
// Node or React imports, so main, the launcher page and the unit tests
// load it.
import type { QuickJob } from './quickJobs';

/** How long the pill stays once its run has ended. */
export const PILL_MS = 3000;

/** Its size, in points. */
export const PILL_WIDTH = 320;
export const PILL_HEIGHT = 64;

/** How far from the pointer it shows, down and to the right. */
const OFFSET = 18;

/** What the pill shows (`launcher:pill`). */
export interface PillView {
  title: string;
  detail: string;
  state: QuickJob['state'];
  /** 0 to 100 while it runs and can tell; null else. */
  progress: number | null;
}

/** What it shows of a run, as the run's card would say it. */
export const pillView = (job: QuickJob): PillView => ({
  title: job.title,
  detail: job.detail,
  state: job.state,
  progress: job.state === 'running' ? job.progress : null,
});

/**
 * Where it goes: just below and to the right of the pointer, on the
 * display the pointer is on, kept inside that display's work area (above
 * the Dock, below the menu bar).
 */
export function pillPlace(
  pointer: { x: number; y: number },
  area: { x: number; y: number; width: number; height: number },
  size = { width: PILL_WIDTH, height: PILL_HEIGHT },
): { x: number; y: number } {
  const clamp = (value: number, low: number, high: number) =>
    Math.round(Math.min(Math.max(value, low), Math.max(low, high)));
  // Above the pointer where there is no room below it.
  const below = pointer.y + OFFSET;
  const y =
    below + size.height > area.y + area.height
      ? pointer.y - OFFSET - size.height
      : below;
  return {
    x: clamp(pointer.x + OFFSET, area.x, area.x + area.width - size.width),
    y: clamp(y, area.y, area.y + area.height - size.height),
  };
}

/** Whether a run the pill follows has ended, so it goes after PILL_MS. */
export const pillEnded = (view: PillView | null) =>
  view === null || view.state !== 'running';
