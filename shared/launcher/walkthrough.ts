// SPDX-License-Identifier: GPL-3.0-or-later
// The walkthrough the launcher shows the first time it opens: set the
// hotkey, allow Accessibility, then try three things. It is shown until it
// is finished or skipped, and never again after either. What is kept, which
// step comes next and what each step says are decided here; a face only
// draws what it is given. No Electron, Node or React imports, so main, the
// launcher page and the unit tests load it.
import { formatAccelerator } from './hotkey';
import type { PermissionRow } from './permissions';

export type WalkStep = 'hotkey' | 'accessibility' | 'try';

/** The steps, in the order they are shown. */
export const WALK_STEPS: readonly WalkStep[] = [
  'hotkey',
  'accessibility',
  'try',
];

export const isWalkStep = (value: unknown): value is WalkStep =>
  WALK_STEPS.includes(value as WalkStep);

/** The three things to try: opening an app, working out a sum, and using a
 *  tool on a file. */
export type WalkTry = 'app' | 'sum' | 'tool';

export const WALK_TRIES: readonly WalkTry[] = ['app', 'sum', 'tool'];

export const isWalkTry = (value: unknown): value is WalkTry =>
  WALK_TRIES.includes(value as WalkTry);

/** What is kept of it, in launcher.json. */
export interface WalkthroughKept {
  /** Finished or skipped: it is never shown again. */
  done: boolean;
  /** The step it is at. */
  step: WalkStep;
  /** The things tried so far. */
  tried: WalkTry[];
}

/** As it is before the launcher has ever been opened. */
export const newWalkthrough = (): WalkthroughKept => ({
  done: false,
  step: 'hotkey',
  tried: [],
});

/**
 * How it starts where nothing was kept of it. A launcher that has been
 * opened before belongs to someone who already uses it, from before there
 * was a walkthrough: they are not walked through it now.
 */
export const startingWalkthrough = (opens: number): WalkthroughKept => ({
  ...newWalkthrough(),
  done: opens > 0,
});

/** Whether it shows: not once done, and never in the tests' hidden mode. */
export const showsWalkthrough = ({
  kept,
  hidden,
}: {
  kept: Readonly<WalkthroughKept>;
  hidden: boolean;
}) => !hidden && !kept.done;

/**
 * What is kept after the button of the step `from` was pressed: the step
 * after it, or done after the last. A press for a step it is no longer at
 * (a second press, arriving late) changes nothing.
 */
export function afterStep(
  kept: Readonly<WalkthroughKept>,
  from: WalkStep,
): WalkthroughKept {
  const same = { ...kept, tried: [...kept.tried] };
  if (kept.done || kept.step !== from) return same;
  const next = WALK_STEPS[WALK_STEPS.indexOf(from) + 1];
  return next ? { ...same, step: next } : { ...same, done: true };
}

/** What is kept once it was skipped: done, wherever it was. */
export const skipped = (kept: Readonly<WalkthroughKept>): WalkthroughKept => ({
  ...kept,
  tried: [...kept.tried],
  done: true,
});

/**
 * What is kept after one of the three things was done. It counts only while
 * the last step asks for it, and only once; the walkthrough stays until its
 * button is pressed, so all three are seen ticked.
 */
export function afterTry(
  kept: Readonly<WalkthroughKept>,
  what: WalkTry,
): WalkthroughKept {
  const same = { ...kept, tried: [...kept.tried] };
  if (kept.done || kept.step !== 'try' || kept.tried.includes(what)) {
    return same;
  }
  // Kept in the order they are listed, whatever order they were done in.
  return {
    ...same,
    tried: WALK_TRIES.filter((one) => one === what || kept.tried.includes(one)),
  };
}

/** One of the three things to try, as the last step lists it. */
export interface WalkTryRow {
  id: WalkTry;
  title: string;
  detail: string;
  done: boolean;
}

/** The walkthrough as a face draws it: one step at a time. */
export interface Walkthrough {
  step: WalkStep;
  /** Which step this is, from 1, and of how many. */
  number: number;
  count: number;
  title: string;
  detail: string;
  /** The hotkey step: the hotkey as it is set now, as macOS writes one
   *  ("⌥Space"), and how to free ⌘Space for it. The face changes it as
   *  Settings › Launcher does. */
  hotkey?: { shown: string; freeing: { title: string; steps: string[] } };
  /** The Accessibility step: whether macOS allows it now. The face asks
   *  for it as Settings › Launcher does. */
  accessibility?: PermissionRow['state'];
  /** The last step: the three things, and which are done. */
  tries?: WalkTryRow[];
  /** What the button that moves on is called. */
  next: string;
  /** What the button that ends it at once is called. */
  skip: string;
}

/** How ⌘Space is taken from macOS, so that the launcher can have it. */
const FREEING = {
  title: 'To Use ⌘Space',
  steps: [
    'Open System Settings › Keyboard › Keyboard Shortcuts.',
    'Choose Spotlight, and untick Show Spotlight Search.',
    'Come back here and press ⌘Space as the new hotkey.',
  ],
};

const TRY_TEXT: Record<WalkTry, { title: string; detail: string }> = {
  app: {
    title: 'Open an App',
    detail: 'Type the start of its name, then press ↵.',
  },
  sum: {
    title: 'Work Out a Sum',
    detail: 'Type 12 * 7, then press ↵ to copy the answer.',
  },
  tool: {
    title: 'Use a Tool on a File',
    detail: 'Drop a file here, then pick what to do with it.',
  },
};

/**
 * The step to draw now, or null where none shows. `hotkey` is the
 * launcher's, as accelerator text; `accessibility` is as macOS says now.
 */
export function walkthroughView({
  kept,
  hidden,
  hotkey,
  accessibility,
}: {
  kept: Readonly<WalkthroughKept>;
  hidden: boolean;
  hotkey: string;
  accessibility: PermissionRow['state'];
}): Walkthrough | null {
  if (!showsWalkthrough({ kept, hidden })) return null;
  const base = {
    step: kept.step,
    number: WALK_STEPS.indexOf(kept.step) + 1,
    count: WALK_STEPS.length,
    next: 'Continue',
    skip: 'Skip',
  };
  if (kept.step === 'hotkey') {
    return {
      ...base,
      title: 'Choose Your Hotkey',
      detail: `${formatAccelerator(hotkey)} opens the launcher from anywhere. Keep it, or record another.`,
      hotkey: { shown: formatAccelerator(hotkey), freeing: FREEING },
    };
  }
  if (kept.step === 'accessibility') {
    return {
      ...base,
      title: 'Allow Accessibility',
      detail:
        accessibility === 'granted'
          ? 'Offlane is allowed. What you pick is pasted straight into the app you are in.'
          : 'With it, what you pick is pasted straight into the app you are in. Without it, it is only copied.',
      accessibility,
    };
  }
  return {
    ...base,
    title: 'Try Three Things',
    detail: 'Each is ticked once you have done it.',
    tries: WALK_TRIES.map((id) => ({
      id,
      ...TRY_TEXT[id],
      done: kept.tried.includes(id),
    })),
    next: 'Done',
  };
}

/** What was kept, read back from a file that anything may have written to:
 *  null where it isn't a walkthrough's. */
export function readWalkthrough(read: unknown): WalkthroughKept | null {
  if (typeof read !== 'object' || read === null) return null;
  const { done, step, tried } = read as Record<string, unknown>;
  if (typeof done !== 'boolean') return null;
  return {
    done,
    step: isWalkStep(step) ? step : 'hotkey',
    tried: Array.isArray(tried)
      ? WALK_TRIES.filter((one) => tried.includes(one))
      : [],
  };
}
