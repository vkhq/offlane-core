// SPDX-License-Identifier: GPL-3.0-or-later
// Work Sessions' sites: while a session keeps sites away, the tab in front
// in Safari or a Chromium browser is looked at each second, and a page the
// list keeps away is replaced with one that shows the goal and the time
// left. A browser add-on, where one is paired, is told the rules first and
// keeps its own browsers' tabs; those aren't asked. Made and owned by
// WorkSessions, which says when to look; the rules are in
// shared/launcher/workSites.ts. No Electron import.
import { browserFor } from '../../../shared/launcher/browserTab';
import {
  addressOf,
  keptAwayPage,
  REPLACED,
  replaceScript,
  SITE_CHECK_MS,
  type SiteRules,
  siteRules,
  sessionBlocksPage,
  sessionKeepsSites,
  sitesRefused,
} from '../../../shared/launcher/workSites';
import {
  endsAt,
  type RunningSession,
} from '../../../shared/launcher/workSessions';
import { runAppleScript, runOsascript, type RunScript } from '../applescript';
import type { FrontApp } from '../../native/launcher';

/** How long a browser may take to answer. The first time, macOS asks the
 *  person whether Offlane may, and the script waits on their answer; no
 *  other look starts meanwhile. */
const ASK_TIMEOUT_MS = 60_000;

/** A browser that wouldn't let Offlane ask is asked again after this long,
 *  in case the person allowed it meanwhile. */
export const REFUSED_RETRY_MS = 60_000;

/** A paired browser add-on, as Work Sessions uses it. */
export interface SiteBridge {
  /** Keeps sites away by these rules, or none with null; gives the bundle
   *  ids of the browsers it now keeps them away in, which aren't asked. */
  keepSitesAway(rules: SiteRules | null): readonly string[];
}

export interface WorkSitesDeps {
  /** The session under way, if there is one. */
  session: () => RunningSession | null;
  /** The app in front. */
  front: () => FrontApp | null;
  run?: RunScript;
  /** The paired browser add-on, if there is one. */
  bridge?: () => SiteBridge | null;
  /** A page was kept away, in the session of that id. */
  keptAway: (session: string) => void;
  tell: (title: string, body: string) => void;
  now: () => number;
  /** Calls `fn` every `ms`; what it gives back stops it. */
  every?: (fn: () => void, ms: number) => () => void;
  timeout?: number;
}

const repeat = (fn: () => void, ms: number) => {
  const timer = setInterval(fn, ms);
  // Looking alone doesn't keep the core running.
  timer.unref();
  return () => clearInterval(timer);
};

export class WorkSites {
  /** Stops the look each second; null while not looking. */
  private stopChecks: (() => void) | null = null;
  /** Whether a look is under way: one at a time. */
  private busy = false;
  /** The browsers the add-on keeps sites away in, by bundle id. */
  private bridged = new Set<string>();
  /** What the add-on was last told, to tell it only of a change. */
  private told = 'null';
  /** When each browser last wouldn't let Offlane ask, by bundle id. */
  private refused = new Map<string, number>();
  /** The session the person was told of a refusal in, for each browser:
   *  once a session is enough. */
  private warned = new Map<string, string>();

  constructor(private readonly deps: WorkSitesDeps) {}

  /** Whether the tab in front is looked at now. */
  looking(): boolean {
    return this.stopChecks !== null;
  }

  /**
   * Follows the session: looks each second while it keeps sites away and
   * `may` (the launcher is on, and this isn't the tests' hidden mode), and
   * tells the add-on what to keep away. Stopping forgets every browser that
   * refused, so it is asked again after a break or in the next session.
   */
  update(may: boolean): void {
    const session = this.deps.session();
    const now = this.deps.now();
    const want = may && sessionKeepsSites(session, now);
    this.tellBridge(want ? siteRules(session, now) : null);
    if (want && !this.stopChecks) {
      this.stopChecks = (this.deps.every ?? repeat)(() => {
        this.check().catch((error: unknown) =>
          console.warn(
            '[launcher] A browser’s tab couldn’t be looked at:',
            error,
          ),
        );
      }, SITE_CHECK_MS);
      this.check().catch((error: unknown) =>
        console.warn(
          '[launcher] A browser’s tab couldn’t be looked at:',
          error,
        ),
      );
    } else if (!want && this.stopChecks) {
      this.stopChecks();
      this.stopChecks = null;
      this.refused.clear();
    }
    if (!session) this.warned.clear();
  }

  private tellBridge(rules: SiteRules | null): void {
    const key = JSON.stringify(rules);
    if (key === this.told) return;
    let bridge: SiteBridge | null = null;
    try {
      bridge = this.deps.bridge?.() ?? null;
    } catch (error) {
      console.warn('[launcher] The browser add-on couldn’t be reached:', error);
    }
    if (!bridge) {
      this.told = 'null';
      this.bridged.clear();
      return;
    }
    try {
      const ids = bridge.keepSitesAway(rules);
      this.bridged = new Set(
        Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [],
      );
      this.told = key;
    } catch (error) {
      console.warn('[launcher] The browser add-on refused the rules:', error);
      this.bridged.clear();
    }
  }

  /** One look at the tab in front; nothing is asked unless a browser that
   *  can be asked is in front and the session keeps sites away now. */
  async check(): Promise<void> {
    if (this.busy) return;
    const now = this.deps.now();
    if (!sessionKeepsSites(this.deps.session(), now)) return;
    let front: FrontApp | null = null;
    try {
      front = this.deps.front();
    } catch (error) {
      console.warn('[launcher] The app in front couldn’t be asked:', error);
      return;
    }
    const bundleId = front?.bundleId;
    const browser = browserFor(bundleId);
    const replace = replaceScript(bundleId);
    if (!browser || !replace || !bundleId) return;
    if (this.bridged.has(bundleId)) return;
    const refusedAt = this.refused.get(bundleId);
    if (refusedAt !== undefined && now - refusedAt < REFUSED_RETRY_MS) return;
    this.busy = true;
    try {
      await this.look(bundleId, browser, replace.script);
    } finally {
      this.busy = false;
    }
  }

  private async look(
    bundleId: string,
    browser: { name: string; script: string },
    replace: string,
  ): Promise<void> {
    const run = this.deps.run ?? runOsascript;
    const timeout = this.deps.timeout ?? ASK_TIMEOUT_MS;
    const read = await runAppleScript(browser.script, timeout, run);
    if (read.kind === 'refused') {
      this.refusedBy(bundleId, browser.name);
      return;
    }
    if (read.kind === 'failed') return;
    this.refused.delete(bundleId);
    const address = addressOf(read.output);
    // The session may have ended, or a break begun, while the browser was
    // asked.
    const session = this.deps.session();
    const now = this.deps.now();
    if (!address || !session || !sessionBlocksPage(session, address, now)) {
      return;
    }
    const page = keptAwayPage({
      goal: session.goal,
      site: new URL(address).hostname.replace(/^www\./i, ''),
      endsAt: endsAt(session),
      now,
    });
    const done = await runAppleScript(replace, timeout, run, [address, page]);
    if (done.kind === 'refused') {
      this.refusedBy(bundleId, browser.name);
      return;
    }
    if (done.kind === 'failed') {
      console.warn(`[launcher] ${browser.name} kept a page: ${done.message}`);
      return;
    }
    if (done.output === REPLACED) this.deps.keptAway(session.id);
  }

  /** macOS won't let Offlane ask that browser: it is left alone for a
   *  while, and the person is told once in each session. */
  private refusedBy(bundleId: string, name: string): void {
    this.refused.set(bundleId, this.deps.now());
    const session = this.deps.session();
    if (!session || this.warned.get(bundleId) === session.id) return;
    this.warned.set(bundleId, session.id);
    const { title, body } = sitesRefused(name);
    this.deps.tell(title, body);
  }
}
