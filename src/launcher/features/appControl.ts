// SPDX-License-Identifier: GPL-3.0-or-later
// What is done to an app that runs: hidden, quit, quit by force, quit and
// opened again, and what a press of its hotkey means. Which of these an
// app has now is decided by the rules in shared/launcher/appActions.ts;
// here macOS is asked how each app is and told what to do, through the
// launcher's native part, which is passed in. Nothing here shows a window:
// opening an app is an effect, as anywhere. No Electron import.
import {
  type AppIdentity,
  appOffers,
  type AppRunState,
  type HotkeyMode,
  hotkeyDoes,
  type RunningAppAction,
  runStateOf,
} from '../../../shared/launcher/appActions';
import { Confirm } from '../../../shared/launcher/confirm';
import type { ActionId, RunDone } from '../../../shared/launcher/types';
import type { DetailView } from '../../../shared/launcher/views';
import type { LauncherNative } from '../../native/launcher';
import type { Effects } from '../effects';

/** An installed app, as the app list has it. */
export interface ControlledApp extends AppIdentity {
  name: string;
  /** When it last changed (ms), if that is known. */
  mtime?: number;
}

/** How often an app asked to quit is looked at again, and for how long,
 *  before it is opened again: one asking about unsaved changes may never
 *  quit, and is then left as it is. */
const RESTART_POLL_MS = 200;
const RESTART_WAIT_MS = 15_000;

export interface AppControlDeps {
  /** The launcher's native part, or null where it didn't load. */
  native: () => Pick<
    LauncherNative,
    'runningApps' | 'hideApp' | 'quitApp'
  > | null;
  /** Where what the screen is to do is listed. */
  fx: Effects;
  /** Offlane's own bundle id: it is never hidden or quit from here. */
  ownBundleId?: string;
  /** Says what went wrong after the panel has gone: an app that wouldn't
   *  quit to be opened again. */
  say?: (title: string, body: string) => void;
  /** An app's version, from its bundle; null if it doesn't say. */
  versionOf?: (app: ControlledApp) => Promise<string | null>;
  /** Waits; the clock's, unless a test passes its own. */
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  /** How dates are written. */
  locale?: () => string;
}

export class AppControl {
  /** The second ↵ Force Quit needs: what wasn't saved is lost. */
  private readonly confirm: Confirm;
  /** The apps being quit to be opened again, by bundle id: one is not
   *  restarted twice at once. */
  private readonly restarting = new Set<string>();

  constructor(private readonly deps: AppControlDeps) {
    this.confirm = new Confirm(deps.now);
  }

  /** How an app is now. Where macOS can't be asked, none is said to run. */
  state(app: AppIdentity): AppRunState {
    let running: unknown = [];
    try {
      running = this.deps.native()?.runningApps?.() ?? [];
    } catch (error) {
      console.warn('[launcher] The running apps couldn’t be listed:', error);
    }
    return runStateOf(app, running);
  }

  /** Whether an app has an action as it is now. */
  offers(app: AppIdentity, id: ActionId): boolean {
    return appOffers(id, app, this.state(app), this.deps.ownBundleId);
  }

  /**
   * Does one of the actions for an app that runs. It throws, saying why,
   * for an app that isn't running, for an action the app doesn't have, and
   * where macOS didn't take the request. Force Quit is asked for twice.
   */
  async run(app: ControlledApp, action: RunningAppAction): Promise<RunDone> {
    const state = this.state(app);
    if (!state.running) throw new Error(`${app.name} isn’t running`);
    if (!appOffers(action, app, state, this.deps.ownBundleId)) {
      throw new Error(`That can’t be done to ${app.name}`);
    }
    switch (action) {
      case 'hide-app':
        // The panel first, so that the app behind it is what goes.
        this.deps.fx.add({ kind: 'hide' });
        this.hide(app, state.pids);
        return { kind: 'done', hide: true };
      case 'quit-app':
        this.deps.fx.add({ kind: 'hide' });
        this.quit(app, state.pids, false);
        return { kind: 'done', hide: true };
      case 'force-quit-app':
        if (!this.confirm.ask(`${app.bundleId}\n${state.pids.join(',')}`)) {
          return { kind: 'done', hide: false, confirm: true };
        }
        this.quit(app, state.pids, true);
        // The panel stays, to say so: nothing else shows it has gone.
        return { kind: 'done', hide: false, toast: `${app.name} was quit` };
      case 'restart-app':
        return this.restart(app, state.pids);
    }
  }

  /**
   * What a press of an app's hotkey does, by how the hotkey was set: true
   * if that was all of it (the app was hidden, or there was nothing to
   * do), false if the app is to be opened, as ↵ on its row opens it.
   */
  pressed(app: ControlledApp, mode: HotkeyMode): boolean {
    const state = this.state(app);
    const does = hotkeyDoes(mode, state);
    if (does === 'open') return false;
    if (does === 'hide' && state.running) this.hide(app, state.pids);
    return true;
  }

  /** What an app is, as a view: its name, version, where it is and
   *  whether it runs. */
  async info(app: ControlledApp): Promise<DetailView> {
    const state = this.state(app);
    const version = await this.deps.versionOf?.(app).catch(() => null);
    const metadata = [
      { label: 'Name', value: app.name },
      ...(version ? [{ label: 'Version', value: version }] : []),
      // One with no bundle id goes by its path, which Where says already.
      ...(app.bundleId !== app.path
        ? [{ label: 'Bundle ID', value: app.bundleId }]
        : []),
      { label: 'Where', value: app.path },
      ...(app.mtime
        ? [
            {
              label: 'Changed',
              value: new Date(app.mtime).toLocaleDateString(
                this.deps.locale?.(),
                { dateStyle: 'medium' },
              ),
            },
          ]
        : []),
      {
        label: 'Status',
        value: !state.running
          ? 'Not Running'
          : state.hidden
            ? 'Running, Hidden'
            : 'Running',
      },
    ];
    return { type: 'detail', title: app.name, markdown: '', metadata };
  }

  private hide(app: ControlledApp, pids: readonly number[]): void {
    const native = this.deps.native();
    const done = pids.map((pid) => native?.hideApp?.(pid) ?? false);
    if (!done.some(Boolean)) throw new Error(`${app.name} couldn’t be hidden`);
  }

  private quit(
    app: ControlledApp,
    pids: readonly number[],
    force: boolean,
  ): void {
    const native = this.deps.native();
    const done = pids.map((pid) => native?.quitApp?.(pid, force) ?? false);
    if (!done.some(Boolean)) throw new Error(`${app.name} couldn’t be quit`);
  }

  /** Asks an app to quit and, once it has, opens it again. The call
   *  answers at once; an app that doesn't quit in time is left as it is,
   *  and that is said. */
  private restart(app: ControlledApp, pids: readonly number[]): RunDone {
    if (this.restarting.has(app.bundleId)) {
      throw new Error(`${app.name} is restarting already`);
    }
    this.deps.fx.add({ kind: 'hide' });
    this.quit(app, pids, false);
    this.restarting.add(app.bundleId);
    this.reopenOnceQuit(app, pids)
      .catch((error) => {
        console.error('[launcher] An app couldn’t be opened again:', error);
        this.deps.say?.(app.name, 'It quit, but couldn’t be opened again.');
      })
      .finally(() => this.restarting.delete(app.bundleId));
    return { kind: 'done', hide: true };
  }

  private async reopenOnceQuit(
    app: ControlledApp,
    pids: readonly number[],
  ): Promise<void> {
    const { now = Date.now, wait = sleep } = this.deps;
    const until = now() + RESTART_WAIT_MS;
    const quit = new Set(pids);
    const still = () => {
      const state = this.state(app);
      return state.running && state.pids.some((pid) => quit.has(pid));
    };
    while (still()) {
      if (now() >= until) {
        this.deps.say?.(
          app.name,
          'It hasn’t quit, so it wasn’t opened again. It may be asking about unsaved changes.',
        );
        return;
      }
      await wait(RESTART_POLL_MS);
    }
    // The call has answered by now, so this is carried out at once.
    await this.deps.fx.now({ kind: 'open', path: app.path });
  }
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
