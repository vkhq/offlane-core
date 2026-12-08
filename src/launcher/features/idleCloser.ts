// SPDX-License-Identifier: GPL-3.0-or-later
// Idle App Closer: the apps the person chose are asked to quit, as ⌘Q asks,
// once they haven't been in front for the time chosen. An app playing sound
// counts as used, and one with unsaved changes is left open; one that can't
// be asked either is left open too. It is on exactly while an app is chosen
// and the launcher is on, so choosing none leaves nothing running. The one
// owner of the choice kept and of the watch on which app is in front. The
// rules are in shared/launcher/idleCloser.ts; the native part, passed in,
// says what runs and does the quitting. No Electron import.
import path from 'node:path';

import {
  appsDue,
  type DueApp,
  IDLE_CLOSER_COMMAND,
  IDLE_MINUTES,
  IDLE_MINUTES_TITLES,
  type IdleApp,
  type IdleCloserKept,
  type IdleMinutes,
  mayQuit,
  playsSound,
  readIdleCloser,
  readRunning,
  readSoundPlayers,
  usedNow,
} from '../../../shared/launcher/idleCloser';
import { FINDER_BUNDLE_ID } from '../../../shared/launcher/appActions';
import type { RunDone, RunResult } from '../../../shared/launcher/types';
import type { FormField, FormResult } from '../../../shared/launcher/views';
import type { LauncherNative } from '../../native/launcher';
import type { Views } from '../views';

/** How often the apps chosen are looked at. */
export const IDLE_CHECK_MS = 60_000;

/** The form's fields for apps start so, before the bundle id. */
const APP_FIELD = 'app:';

export interface IdleCloserDeps {
  native: () => Pick<
    LauncherNative,
    | 'runningApps'
    | 'quitApp'
    | 'watchActivations'
    | 'soundPlayers'
    | 'editedDocument'
  > | null;
  /** What is kept of the choice. */
  kept: () => IdleCloserKept;
  keep: (kept: IdleCloserKept) => void;
  /** Whether Offlane has Accessibility, without which unsaved changes
   *  can't be seen; has macOS ask, if `ask`. */
  trusted: (ask: boolean) => boolean;
  /** The panel's views: the choice is made in a form. */
  views: Pick<Views, 'pushForm'>;
  /** An installed app's name, by its bundle id; null if it isn't known. */
  nameOf?: (bundleId: string) => string | null;
  /** Offlane's own bundle id: it never quits itself. */
  ownBundleId?: string;
  /** The tests' hidden mode: no app is ever watched or quit. */
  hidden: boolean;
  now?: () => number;
  /** Calls `fn` every `ms`; what it gives back stops it. */
  every?: (fn: () => void, ms: number) => () => void;
}

const note = (toast: string): RunDone => ({ kind: 'done', hide: false, toast });

const repeat = (fn: () => void, ms: number) => {
  const timer = setInterval(fn, ms);
  // Watching alone doesn't keep the core running.
  timer.unref();
  return () => clearInterval(timer);
};

export class IdleCloser {
  /** Whether it may watch: the launcher is on. */
  private on = false;
  /** Stops the look at the apps each minute; null while not watching. */
  private stopChecks: (() => void) | null = null;
  /** When each app that runs was last used, by process id. Kept in
   *  memory only, and forgotten as the watch ends. */
  private used = new Map<number, number>();
  /** The app in front, as last told. */
  private front: number | null = null;

  constructor(private readonly deps: IdleCloserDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The native part, if it can do all it needs. */
  private native() {
    const native = this.deps.native();
    return native?.runningApps &&
      native.quitApp &&
      native.watchActivations &&
      native.soundPlayers &&
      native.editedDocument
      ? native
      : null;
  }

  /** The launcher turned on: the chosen apps are watched, if any are. */
  start(): void {
    this.on = true;
    this.sync();
  }

  /** The launcher turned off, or the core stops: nothing is watched or
   *  quit. The choice stays for when it is on again. */
  stop(): void {
    this.on = false;
    this.sync();
  }

  /** The choice was changed, here or by something else (a reset): the
   *  watch follows it. */
  sync(): void {
    const want =
      this.on && !this.deps.hidden && this.deps.kept().apps.length > 0;
    if (want === (this.stopChecks !== null)) return;
    const native = this.native();
    if (!want) {
      this.stopChecks?.();
      this.stopChecks = null;
      this.used.clear();
      this.front = null;
      try {
        native?.watchActivations?.(null);
      } catch (error) {
        console.warn('[launcher] The apps in front are still watched:', error);
      }
      return;
    }
    if (!native) return;
    try {
      native.watchActivations?.((pid) => this.activated(pid));
    } catch (error) {
      console.warn('[launcher] The apps in front couldn’t be watched:', error);
      return;
    }
    // Every app that runs now has its full time from here.
    this.look();
    this.stopChecks = (this.deps.every ?? repeat)(
      () => this.check(),
      IDLE_CHECK_MS,
    );
  }

  /** Whether the apps are watched now. */
  watching(): boolean {
    return this.stopChecks !== null;
  }

  /** macOS says an app came to the front: it is in use from now, and the
   *  one that was in front was in use until now. */
  private activated(pid: unknown): void {
    if (!this.stopChecks || !Number.isSafeInteger(pid)) return;
    const now = this.now();
    if (this.front !== null && this.used.has(this.front)) {
      this.used.set(this.front, now);
    }
    this.front = pid as number;
    this.used.set(this.front, now);
  }

  /** What runs now, and when each was last used; null if macOS can't say. */
  private look() {
    const native = this.native();
    if (!native) return null;
    let running;
    try {
      running = readRunning(native.runningApps?.());
    } catch (error) {
      console.warn('[launcher] The running apps couldn’t be listed:', error);
      return null;
    }
    this.used = usedNow(this.used, running, this.now());
    this.front = running.find(({ front }) => front)?.pid ?? null;
    return running;
  }

  /**
   * The apps chosen, looked at: one playing sound is in use now, and each
   * that has gone unused for the time chosen is asked to quit, unless it
   * has unsaved changes, or what it is doing can't be told. Without
   * Accessibility none is quit, as unsaved changes can't be seen.
   */
  check(): void {
    if (!this.stopChecks) return;
    const native = this.native();
    const running = this.look();
    if (!native || !running) return;
    const { apps, minutes } = this.deps.kept();
    const now = this.now();
    const chosen = apps
      .map(({ bundleId }) => ({
        bundleId,
        pids: running
          .filter((one) => one.bundleId === bundleId)
          .map(({ pid }) => pid),
      }))
      .filter(({ pids }) => pids.length > 0);
    if (chosen.length === 0) return;
    let players: ReturnType<typeof readSoundPlayers> = null;
    try {
      players = readSoundPlayers(native.soundPlayers?.());
    } catch (error) {
      console.warn('[launcher] What plays sound couldn’t be listed:', error);
    }
    // Sound is use: an app's time starts again once its sound stops.
    for (const app of chosen) {
      if (players && playsSound(app, players)) {
        for (const pid of app.pids) this.used.set(pid, now);
      }
    }
    const due = appsDue(
      apps,
      running,
      this.used,
      minutes,
      now,
      this.deps.ownBundleId,
    );
    if (due.length === 0 || !this.deps.trusted(false)) return;
    for (const app of due) {
      // Those playing sound were made used above, so none due is.
      if (mayQuit(players === null ? null : false, this.edited(app))) {
        this.quit(app, now);
      }
    }
  }

  /** Whether any copy of an app has unsaved changes; null if one can't
   *  be asked. */
  private edited(app: DueApp): boolean | null {
    const native = this.native();
    let edited: boolean | null = false;
    for (const pid of app.pids) {
      let one: unknown;
      try {
        one = native?.editedDocument?.(pid);
      } catch (error) {
        console.warn('[launcher] An app’s documents couldn’t be read:', error);
        one = null;
      }
      if (one === true) return true;
      if (one !== false) edited = null;
    }
    return edited;
  }

  /** Asks each copy to quit. One that doesn't, because it asks about
   *  something first, has its full time again before it is asked again. */
  private quit(app: DueApp, now: number): void {
    const native = this.native();
    for (const pid of app.pids) {
      this.used.set(pid, now);
      try {
        native?.quitApp?.(pid, false);
      } catch (error) {
        console.warn('[launcher] An idle app couldn’t be quit:', error);
      }
    }
  }

  /** The apps there are to choose: those chosen already, then those that
   *  run now, by name. Finder and Offlane itself are never quit. */
  private choices(): IdleApp[] {
    const own = this.deps.ownBundleId ?? '';
    const names = new Map<string, string>();
    for (const { bundleId, name } of this.deps.kept().apps) {
      names.set(bundleId, name);
    }
    let running: ReturnType<typeof readRunning> = [];
    try {
      running = readRunning(this.native()?.runningApps?.());
    } catch (error) {
      console.warn('[launcher] The running apps couldn’t be listed:', error);
    }
    const more = new Map<string, string>();
    for (const { bundleId, path: where } of running) {
      if (!bundleId || names.has(bundleId) || more.has(bundleId)) continue;
      if (bundleId === own || bundleId === FINDER_BUNDLE_ID) continue;
      const name =
        this.deps.nameOf?.(bundleId) ?? (where && path.basename(where, '.app'));
      if (name) more.set(bundleId, name);
    }
    const sorted = [...more].sort(([, a], [, b]) => a.localeCompare(b));
    return [...names, ...sorted].map(([bundleId, name]) => ({
      bundleId,
      name,
    }));
  }

  /** Idle App Closer: a form of how long, and of the apps to tick. */
  form(): RunResult {
    if (!this.native()) {
      return note('Apps can’t be closed when idle on this Mac');
    }
    const choices = this.choices();
    if (choices.length === 0) {
      return note('There are no apps open to choose from');
    }
    const kept = this.deps.kept();
    const ticked = new Set(kept.apps.map(({ bundleId }) => bundleId));
    const fields: FormField[] = [
      {
        id: 'minutes',
        kind: 'dropdown',
        label: 'Quit After',
        value: String(kept.minutes),
        options: IDLE_MINUTES.map((minutes) => ({
          value: String(minutes),
          label: IDLE_MINUTES_TITLES[minutes],
        })),
        hint: 'Ticked apps are quit once they haven’t been in front this long. Apps playing sound or with unsaved changes are left open.',
      },
      ...choices.map(
        ({ bundleId, name }): FormField => ({
          id: `${APP_FIELD}${bundleId}`,
          kind: 'checkbox',
          label: name,
          value: ticked.has(bundleId),
        }),
      ),
    ];
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: IDLE_CLOSER_COMMAND.title,
        submit: 'Save',
        fields,
      },
      (values): FormResult => {
        const minutes = Number(values.minutes) as IdleMinutes;
        // Read as what is kept on disk is, so only apps are kept.
        const chosen = readIdleCloser({
          minutes,
          apps: choices.filter(
            ({ bundleId }) => values[`${APP_FIELD}${bundleId}`] === true,
          ),
        });
        this.deps.keep(chosen);
        this.sync();
        let toast = said(chosen);
        if (chosen.apps.length > 0 && !this.deps.trusted(false)) {
          // Nothing is quit without it, as unsaved changes can't be seen.
          // The first time macOS asks; after that only Settings can.
          this.deps.trusted(true);
          toast =
            'Idle App Closer needs Accessibility. Allow it in Settings › Launcher.';
        }
        return { kind: 'done', hide: false, pop: true, toast };
      },
    );
  }
}

/** What saving the form says. */
function said({ apps, minutes }: IdleCloserKept): string {
  if (apps.length === 0) return 'Idle App Closer is off';
  const count = apps.length === 1 ? apps[0].name : `${apps.length} apps`;
  return `${count} will be quit after ${IDLE_MINUTES_TITLES[minutes]} unused`;
}
