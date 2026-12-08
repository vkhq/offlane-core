// SPDX-License-Identifier: GPL-3.0-or-later
// Idle App Closer: the apps the person chose are quit, politely, once they
// have gone unused a while. Only the rules are here: what is kept of the
// choice, when an app counts as used, which apps are due, and what keeps
// one open all the same. The core's native part says which apps run, which
// play sound and which have unsaved changes. No Electron, Node or React
// imports, so every face and the unit tests load it.
import {
  appOffers,
  isRunningApp,
  type RunningApp,
  type RunningAppAction,
} from './appActions';
import { type ExcludedApp, readExcluded } from './clipboard';

export const IDLE_CLOSER_COMMAND = {
  id: 'command:idle-app-closer',
  title: 'Idle App Closer',
  keywords: ['quit unused apps', 'close idle', 'inactive', 'automatically'],
} as const;

/** How long an app may go unused before it is quit, in minutes. */
export const IDLE_MINUTES = [15, 30, 60, 120, 240, 480] as const;

export type IdleMinutes = (typeof IDLE_MINUTES)[number];

export const DEFAULT_IDLE_MINUTES: IdleMinutes = 60;

/** Each, as the form names it. */
export const IDLE_MINUTES_TITLES: Record<IdleMinutes, string> = {
  15: '15 minutes',
  30: '30 minutes',
  60: '1 hour',
  120: '2 hours',
  240: '4 hours',
  480: '8 hours',
};

const isIdleMinutes = (value: unknown): value is IdleMinutes =>
  (IDLE_MINUTES as readonly unknown[]).includes(value);

/** An app chosen to be quit when unused, by its bundle id, with its name. */
export type IdleApp = ExcludedApp;

/** What is kept of the choice. It is on while any app is chosen. */
export interface IdleCloserKept {
  minutes: IdleMinutes;
  apps: IdleApp[];
}

export const IDLE_CLOSER_OFF: IdleCloserKept = {
  minutes: DEFAULT_IDLE_MINUTES,
  apps: [],
};

/** What the launcher's file has, made safe to use: an unknown time is the
 *  default one, and only apps with a bundle id and a name are kept. */
export function readIdleCloser(value: unknown): IdleCloserKept {
  if (!value || typeof value !== 'object') {
    return { ...IDLE_CLOSER_OFF, apps: [] };
  }
  const { minutes, apps } = value as Record<string, unknown>;
  return {
    minutes: isIdleMinutes(minutes) ? minutes : DEFAULT_IDLE_MINUTES,
    apps: readExcluded(apps) ?? [],
  };
}

/** The apps that run, as the native part listed them, each checked: one
 *  that isn't an app is passed over. */
export const readRunning = (value: unknown): RunningApp[] =>
  Array.isArray(value) ? value.filter(isRunningApp) : [];

/**
 * When each app that runs was last used, by process id, as of `now`: one
 * in front is in use now, and one not seen before counts from now, so that
 * an app opened, or found running as the closer starts, has its full time.
 * Those that no longer run are forgotten.
 */
export function usedNow(
  used: ReadonlyMap<number, number>,
  running: readonly RunningApp[],
  now: number,
): Map<number, number> {
  const next = new Map<number, number>();
  for (const { pid, front } of running) {
    next.set(pid, front ? now : (used.get(pid) ?? now));
  }
  return next;
}

/** A chosen app that has gone unused long enough to be quit. */
export interface DueApp extends IdleApp {
  /** Every copy of it that runs. */
  pids: number[];
}

const QUIT: RunningAppAction = 'quit-app';

/**
 * The chosen apps due to be quit: each runs, none of its copies is in
 * front, and none has been used for `minutes`. Apps that would never be
 * quit from the launcher (Finder, Offlane's own app) never are here either,
 * whatever was kept. Apps that weren't chosen are never due.
 */
export function appsDue(
  chosen: readonly IdleApp[],
  running: readonly RunningApp[],
  used: ReadonlyMap<number, number>,
  minutes: IdleMinutes,
  now: number,
  own = '',
): DueApp[] {
  const due: DueApp[] = [];
  for (const app of chosen) {
    const mine = running.filter(({ bundleId }) => bundleId === app.bundleId);
    if (mine.length === 0 || mine.some(({ front }) => front)) continue;
    const state = {
      running: true as const,
      pids: mine.map(({ pid }) => pid),
      hidden: mine.every(({ hidden }) => hidden),
      front: false,
    };
    // The path is unused: an app is found by its bundle id here.
    const identity = { bundleId: app.bundleId, path: '' };
    if (!appOffers(QUIT, identity, state, own)) continue;
    const last = Math.max(...state.pids.map((pid) => used.get(pid) ?? now));
    if (now - last < minutes * 60_000) continue;
    due.push({ ...app, pids: state.pids });
  }
  return due;
}

/** A process playing sound, as Core Audio lists it. */
export interface SoundPlayer {
  pid: number;
  /** Its bundle id; empty where it has none. */
  bundleId: string;
}

/** Those the native part listed, checked; null where it couldn't say. */
export function readSoundPlayers(value: unknown): SoundPlayer[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter(
    (one): one is SoundPlayer =>
      !!one &&
      typeof one === 'object' &&
      Number.isSafeInteger((one as SoundPlayer).pid) &&
      (one as SoundPlayer).pid > 0 &&
      typeof (one as SoundPlayer).bundleId === 'string',
  );
}

/**
 * Whether an app is playing sound: one of its copies is, or a helper of its
 * own is. Browsers and apps built on them play sound from a helper process
 * whose bundle id starts with the app's ("com.example.app.helper").
 */
export function playsSound(
  app: Pick<DueApp, 'bundleId' | 'pids'>,
  players: readonly SoundPlayer[],
): boolean {
  return players.some(
    ({ pid, bundleId }) =>
      app.pids.includes(pid) ||
      bundleId === app.bundleId ||
      bundleId.startsWith(`${app.bundleId}.`),
  );
}

/**
 * Whether a due app is quit now. Only when macOS has said both that it is
 * playing no sound and that it has no document with unsaved changes: where
 * either can't be told (null), it is left open, as quitting it might lose
 * or interrupt something.
 */
export const mayQuit = (
  playing: boolean | null,
  edited: boolean | null,
): boolean => playing === false && edited === false;
