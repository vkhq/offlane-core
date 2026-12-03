// How much each app is used on this Mac, as macOS itself counts it (Spotlight
// keeps a use count and a last-used date per app). It orders the apps the
// launcher suggests before the launcher has seen anything used. Read only;
// nothing is stored. No Electron import, so unit tests can load it.
import { execFile } from 'node:child_process';

import {
  FRECENCY_HALF_LIFE,
  valueAt,
} from '../../../../shared/launcher/frecency';

/** One app's use: how many times it was opened, and when last (ms). */
export interface AppUse {
  count: number;
  lastUsed: number;
}

/** App path → its use. */
export type AppUses = ReadonlyMap<string, AppUse>;

/**
 * The most macOS's count can add to an app: half of one use in the launcher.
 * So an item picked there goes above apps it has only seen macOS count, and
 * stays there for about a week before it fades to among them.
 */
export const MAX_BASELINE = 0.5;

/** Apps every Mac has, in the order suggested when macOS has counted
 *  nothing (a new Mac, or Spotlight turned off). */
const COMMON_APPS = [
  'com.apple.finder',
  'com.apple.Safari',
  'com.apple.mail',
  'com.apple.MobileSMS',
  'com.apple.iCal',
  'com.apple.Notes',
  'com.apple.Photos',
  'com.apple.systempreferences',
];

/** What a common app scores at most: under any app in real use. */
const MAX_COMMON = 0.001;

/** How old what was read may get before it's read again. */
const STALE_MS = 5 * 60 * 1000;

/** `mdfind -attr` output: "<path>   kMDItemUseCount = <n>
 *  kMDItemLastUsedDate = <date>" a line. Lines without both are skipped. */
export function parseAppUses(out: string): Map<string, AppUse> {
  const uses = new Map<string, AppUse>();
  const pattern =
    /^(\/.*?\.app) {3}kMDItemUseCount = (\d+) {3}kMDItemLastUsedDate = (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) \+0000$/;
  for (const line of out.split('\n')) {
    const match = pattern.exec(line.trimEnd());
    if (!match) continue;
    const [, path = '', count, day, time] = match;
    const lastUsed = Date.parse(`${day}T${time}Z`);
    if (Number.isFinite(lastUsed)) {
      uses.set(path, { count: Number(count), lastUsed });
    }
  }
  return uses;
}

/** Every app macOS has counted a use of; about 0.2 s. */
function readAppUses(): Promise<Map<string, AppUse>> {
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/mdfind',
      [
        '-attr',
        'kMDItemUseCount',
        '-attr',
        'kMDItemLastUsedDate',
        "kMDItemContentType == 'com.apple.application-bundle' && kMDItemUseCount > 0",
      ],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 10_000 },
      (error, stdout) =>
        error ? reject(error) : resolve(parseAppUses(stdout)),
    );
  });
}

/**
 * Each app's score from macOS's count, 0 to MAX_BASELINE, faded by how long
 * ago it was last used (as frecency fades) and on a log scale against the
 * app used most. Common apps get a little, so there is always a list.
 */
export function baselineScores(
  apps: readonly { bundleId: string; path: string }[],
  uses: AppUses,
  now: number,
): Map<string, number> {
  const faded = apps.map((app) => {
    const use = uses.get(app.path);
    return use
      ? valueAt([use.count, use.lastUsed], now, FRECENCY_HALF_LIFE)
      : 0;
  });
  const max = Math.max(0, ...faded);
  const scores = new Map<string, number>();
  apps.forEach((app, index) => {
    const use = faded[index] ?? 0;
    const counted =
      max > 0 ? (MAX_BASELINE * Math.log1p(use)) / Math.log1p(max) : 0;
    const order = COMMON_APPS.indexOf(app.bundleId);
    const common =
      order < 0 ? 0 : MAX_COMMON * (1 - order / COMMON_APPS.length);
    const score = Math.max(counted, common);
    if (score > 0) scores.set(app.path, score);
  });
  return scores;
}

/** What macOS has counted, kept fresh by `refresh()`. */
export class AppUsage {
  private uses: AppUses = new Map();
  private readAt: number | null = null;
  private reading: Promise<void> | null = null;

  constructor(
    private readonly read: () => Promise<AppUses> = readAppUses,
    private readonly now: () => number = Date.now,
  ) {}

  current(): AppUses {
    return this.uses;
  }

  /** Reads again, unless that was done in the last 5 minutes. If it fails,
   *  what was read before stands. */
  refresh(): Promise<void> {
    if (this.reading) return this.reading;
    const now = this.now();
    if (this.readAt !== null && now - this.readAt < STALE_MS) {
      return Promise.resolve();
    }
    this.readAt = now;
    this.reading = this.read()
      .then((uses) => {
        this.uses = uses;
      })
      .catch((error) => console.warn('[launcher] App use not read:', error))
      .finally(() => {
        this.reading = null;
      });
    return this.reading;
  }
}
