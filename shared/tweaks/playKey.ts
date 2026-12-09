// SPDX-License-Identifier: GPL-3.0-or-later
// Play Key Guard's rules. Pressed with nothing to play, the play key has
// macOS open Music; this decides when the key is kept from macOS instead.
// It is kept only when nothing plays, nothing played lately, and no media
// app runs. Whenever any of those can't be told, it goes through as it
// always has, so the guard never stops the key working where it should.
//
// macOS doesn't say which app the play key will go to, so sound that
// stopped only lately counts as playing: a player paused a moment ago, a
// browser tab say, can still be started again with the key.
//
// No imports beyond types, so the core, the app's pages and the tests all
// load it.
import type { RunningApp } from '../launcher/appActions';

/** Apps that play media and take the play key themselves, by bundle id:
 *  Music, TV, Podcasts and QuickTime Player. */
export const MEDIA_APPS: readonly string[] = [
  'com.apple.Music',
  'com.apple.TV',
  'com.apple.podcasts',
  'com.apple.QuickTimePlayerX',
];

/** How long after sound stops the play key still goes through, so that
 *  what was paused can be started again. */
export const RESUME_MS = 10 * 60_000;

/** The most apps the person may add, and the longest name of one. */
export const MEDIA_APP_LIMITS = { count: 64, length: 255 } as const;

/** The apps the person added, from the setting: names or bundle ids, with
 *  commas between. Blanks and repeats are left out. */
export function readMediaApps(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const apps: string[] = [];
  for (const part of value.split(',')) {
    const app = part.trim();
    if (!app || app.length > MEDIA_APP_LIMITS.length) continue;
    if (apps.some((one) => one.toLowerCase() === app.toLowerCase())) continue;
    apps.push(app);
    if (apps.length === MEDIA_APP_LIMITS.count) break;
  }
  return apps;
}

/** An app's name as Finder shows it: its bundle's name without ".app". */
function appName(path: string): string {
  const base = path.replace(/\/+$/, '').split('/').pop() ?? '';
  return base.replace(/\.app$/i, '');
}

/** Whether a running app is a media app: one of Apple's, or one the person
 *  added, by its bundle id or its name. */
export function isMediaApp(
  app: Pick<RunningApp, 'bundleId' | 'path'>,
  added: readonly string[],
): boolean {
  const bundleId = app.bundleId.toLowerCase();
  const name = appName(app.path).toLowerCase();
  if (bundleId && MEDIA_APPS.some((one) => one.toLowerCase() === bundleId)) {
    return true;
  }
  return added.some((one) => {
    const wanted = one.toLowerCase();
    return (
      (bundleId !== '' && wanted === bundleId) ||
      (name !== '' && wanted === name)
    );
  });
}

/** What the guard knows when it decides. */
export interface PlayKeyFacts {
  /** Whether anything plays sound now; null where macOS doesn't say. */
  playing: boolean | null;
  /** When sound was last heard playing, in milliseconds since 1970; null
   *  if it hasn't been since the guard started. */
  lastPlayed: number | null;
  /** The apps that run; null where macOS doesn't say. */
  apps: readonly Pick<RunningApp, 'bundleId' | 'path'>[] | null;
  /** The media apps the person added. */
  added: readonly string[];
  now: number;
}

/** Why the play key goes through, or that it is kept from macOS. */
export type PlayKeyReason =
  | 'unknown'
  | 'playing'
  | 'media-app'
  | 'played-lately'
  | 'nothing-to-play';

export interface PlayKeyDecision {
  /** Whether the play key is kept from macOS. */
  swallow: boolean;
  why: PlayKeyReason;
  /** When to decide again though nothing else changes: as sound that
   *  stopped lately stops counting. */
  lookAgainAt?: number;
}

/**
 * Whether the play key is kept from macOS now: only with nothing playing,
 * nothing played lately, and no media app running. Anything that can't be
 * told lets it through.
 */
export function decidePlayKey(facts: PlayKeyFacts): PlayKeyDecision {
  if (facts.playing === null || facts.apps === null) {
    return { swallow: false, why: 'unknown' };
  }
  if (facts.playing) return { swallow: false, why: 'playing' };
  if (facts.apps.some((app) => isMediaApp(app, facts.added))) {
    return { swallow: false, why: 'media-app' };
  }
  if (facts.lastPlayed !== null) {
    const until = facts.lastPlayed + RESUME_MS;
    if (facts.now < until) {
      return { swallow: false, why: 'played-lately', lookAgainAt: until };
    }
  }
  return { swallow: true, why: 'nothing-to-play' };
}
