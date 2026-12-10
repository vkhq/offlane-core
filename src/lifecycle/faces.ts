// SPDX-License-Identifier: GPL-3.0-or-later
// While the core runs, something the person can see always shows it: the
// app's menu bar icon, or the launcher's own when it connects by itself. The
// core keeps running when the app quits or crashes, and may be started with
// no app at all: at login, by launchd after a crash, or by an AI app's
// bridge. So the core watches for a face (an `app` or `launcher` client):
// once none has been connected for a few seconds, it starts the app in the
// background, as a start at login does, and the app hands over to the
// launcher as it always does.
//
// It is never a loop: the app is started at most a few times in a while, and
// then the core stops trying and says why in its log. A core whose own bundle
// has been replaced meanwhile doesn't give up: an app started from the new
// bundle may not be one the old core can admit, so it ends instead, and the
// next start comes from the new version. Nothing is started once the core is
// stopping, in the tests' hidden mode, or by a core run from a checkout, whose
// binary is Electron's own and not the app.
//
// No Electron import: what it does comes in as arguments, so its tests run
// under plain Node with a fake clock.

import type { Principal } from '../../shared/core/principal';

/** How long the core may be without a face before the app is started. */
export const FACE_GRACE_MS = 5_000;

/** At most this many starts of the app in `START_WINDOW_MS`. */
export const STARTS_MAX = 3;

/** The span the starts are counted over. */
export const START_WINDOW_MS = 10 * 60_000;

/** How long an app this watch started is given to connect before it counts
 *  as not having come: starting it again sooner would make a second app. */
export const START_WAIT_MS = 30_000;

/** How often the clients are looked at. */
export const LOOK_EVERY_MS = 1_000;

/** Whether a client is one the person sees Offlane by. */
export const isFace = (principal: Principal): boolean =>
  principal.kind === 'app' || principal.kind === 'launcher';

/** The timers it uses; tests give a fake clock. */
export interface FaceClock {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(timer: unknown): void;
}

const realClock: FaceClock = {
  setInterval: (fn, ms) => {
    // Never what keeps the process alive.
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearInterval: (timer) => clearInterval(timer as NodeJS.Timeout),
};

export interface FaceWatchDeps {
  /** Who is connected now, each connection once. */
  clients(): readonly Principal[];
  /** Starts the app in the background; rejects if it couldn't be. */
  startApp(): Promise<void>;
  /** Whether the app may be started at all: never in the tests' hidden
   *  mode, nor by a development core whose app isn't packaged. */
  mayStart: boolean;
  /** Whether the core is on its way out, so nothing may be started. */
  stopping(): boolean;
  /** Whether something else is starting the app now (a start at login, or
   *  Offlane opened again), so this watch waits for that to come. */
  busy?(): boolean;
  /** Asked as the watch would give up: whether Offlane was updated beneath
   *  the core, which then ends to start again rather than give up. */
  updated?(): boolean;
  /** Asked as the watch gives up: what may have kept the app away, as a
   *  sentence for the log, or null. */
  explain?(): string | null;
  now(): number;
  log(line: string): void;
  clock?: FaceClock;
  graceMs?: number;
  waitMs?: number;
  lookEveryMs?: number;
}

/** Watches for a face, and starts the app when there has been none. */
export class FaceWatch {
  readonly #deps: FaceWatchDeps;
  readonly #clock: FaceClock;
  /** When the core was last seen without a face, or null while it has one. */
  #missingSince: number | null = null;
  /** When this watch started the app, the latest last. */
  #starts: number[] = [];
  #starting = false;
  #gaveUp = false;
  #timer: unknown = null;
  #stopped = false;

  constructor(deps: FaceWatchDeps) {
    this.#deps = deps;
    this.#clock = deps.clock ?? realClock;
  }

  /** Begins watching: the grace starts now. Once. */
  start(): void {
    if (this.#timer !== null || this.#stopped) return;
    if (!this.#deps.mayStart) {
      this.#deps.log(
        'The app is never started to show the core here: it isn’t packaged, or this is a test.',
      );
      return;
    }
    this.#missingSince = this.#deps.now();
    this.#timer = this.#clock.setInterval(
      () => this.look(),
      this.#deps.lookEveryMs ?? LOOK_EVERY_MS,
    );
  }

  /** The core is stopping: nothing is started from now on. Once. */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#timer !== null) this.#clock.clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Whether it has started the app as often as it may, and stopped trying. */
  get gaveUp(): boolean {
    return this.#gaveUp;
  }

  /** Looks at the clients now, and starts the app if it is time. Called on
   *  its own timer; tests call it directly. */
  look(): void {
    const deps = this.#deps;
    if (this.#stopped || this.#gaveUp || !deps.mayStart) return;
    if (deps.stopping()) {
      this.stop();
      return;
    }
    const now = deps.now();
    if (deps.clients().some(isFace)) {
      this.#missingSince = null;
      return;
    }
    // Something else starting the app is waited for, and the grace is
    // counted from when it is done.
    if (this.#starting || (deps.busy?.() ?? false)) {
      this.#missingSince = now;
      return;
    }
    this.#missingSince ??= now;
    if (now - this.#missingSince < (deps.graceMs ?? FACE_GRACE_MS)) return;
    const last = this.#starts.at(-1);
    if (last !== undefined && now - last < (deps.waitMs ?? START_WAIT_MS)) {
      return;
    }
    this.#starts = this.#starts.filter((at) => now - at < START_WINDOW_MS);
    if (this.#starts.length >= STARTS_MAX) {
      this.#gaveUp = true;
      this.stop();
      const tried = `No app or launcher connected after starting the app ${STARTS_MAX} times in ${
        START_WINDOW_MS / 60_000
      } minutes`;
      if (this.#asked(() => deps.updated?.() ?? false, false)) {
        deps.log(
          `${tried}; Offlane was updated, so this core ends to start again from the new version.`,
        );
        return;
      }
      const why = this.#asked(() => deps.explain?.() ?? null, null);
      deps.log(
        `${tried}; it won’t be started again by this core.${why ? ` ${why}` : ''}`,
      );
      return;
    }
    this.#start(now);
  }

  /** What `ask` answers, or `otherwise` if it throws: giving up is said
   *  either way. */
  #asked<T>(ask: () => T, otherwise: T): T {
    try {
      return ask();
    } catch {
      return otherwise;
    }
  }

  #start(now: number) {
    const deps = this.#deps;
    this.#starts.push(now);
    this.#starting = true;
    deps.log('No app or launcher is connected; starting the app.');
    let started: Promise<void>;
    try {
      started = deps.startApp();
    } catch (error) {
      started = Promise.reject(error);
    }
    started
      .catch((error: unknown) => {
        deps.log(
          `The app couldn’t be started: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      })
      .finally(() => {
        this.#starting = false;
        this.#missingSince = deps.now();
      })
      .catch(() => {});
  }
}
