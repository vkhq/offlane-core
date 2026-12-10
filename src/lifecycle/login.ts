// SPDX-License-Identifier: GPL-3.0-or-later
// The core started at login. With Start at Login on, launchd runs the core
// from the app's bundle with --login, before the person has opened anything.
// The core starts as it always does; once it is listening, it warms the
// launcher (its list of apps, its database), so the first press of the
// hotkey answers at once, and then opens the app in the background, so the
// launcher's panel, hotkey and menu bar item are there. It doesn't when the
// launcher is turned off, nor when the app has already connected (the person
// opened it first). If the app can't be opened, that is said in the core's
// status and its log, and not tried again here. Whatever it decides, the
// watch for a face (lifecycle/faces.ts) waits for it, then starts the app
// itself if neither the app nor the launcher has come, so a core is never
// left running with nothing showing it.
//
// launchd also starts the core again when it ends with a code other than 0.
// So a core it started never starts a copy of itself to restart, which
// launchd would end with the rest of its process group: it ends with
// RESTART_EXIT_CODE instead, and launchd starts it again, from the bundle now
// in place. Stopped by the person, or at logout, it ends with 0, and launchd
// leaves it stopped until the next login. Started again that way it is given
// --login once more, so it leaves a note that it is only restarting, and the
// app the person may have quit on purpose isn't opened again.
//
// No Electron import: what it does comes in as arguments, so its tests run
// under plain Node with a fake clock and a fake app.

import { spawn } from 'node:child_process';
import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

import { ListenError } from '../transport/server';
import { bundleOf, type Command } from '../lifecycle';

/** The argument launchd starts the core with at login. */
export const LOGIN_ARG = '--login';

/** What the app is started with when the core opens it at login: its window
 *  stays closed, and the launcher gets ready. */
export const BACKGROUND_ARG = '--background';

/** The label of the agent that starts the core at login, which launchd gives
 *  the process as XPC_SERVICE_NAME. */
export const AGENT_LABEL = 'app.offlane.desktop.core';

/** The code a core started by launchd ends with to be started again, as a
 *  restart: any but 0 makes launchd start it again. EX_TEMPFAIL. */
export const RESTART_EXIT_CODE = 75;

/** The longest warming may hold up opening the app. */
export const WARM_MS = 15_000;

/** The note a core started by launchd leaves as it ends to restart, in the
 *  core's own folder. */
export const RESTART_NOTE = 'restarting';

/** How long a restart note is believed: launchd starts the core again within
 *  seconds, so an older one was left by a restart that never came. */
export const RESTART_NOTE_MS = 2 * 60_000;

/** Whether the core was started at login: --login, exactly, among its
 *  arguments. */
export function wantsLogin(argv: readonly string[]): boolean {
  return argv.includes(LOGIN_ARG);
}

/** Whether launchd started the core, as the agent that runs it at login. A
 *  core the app started (whose own XPC_SERVICE_NAME it may inherit) isn't. */
export function startedByLaunchd(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return env.XPC_SERVICE_NAME === AGENT_LABEL;
}

/**
 * How the process ends once the core has stopped: a restart under launchd
 * ends with the restart code and starts nothing itself; one otherwise starts
 * the new core itself and ends with 0; a plain stop ends with 0.
 */
export function afterStop({
  restarting,
  launchd,
}: {
  restarting: boolean;
  launchd: boolean;
}): { code: number; relaunch: boolean } {
  if (!restarting) return { code: 0, relaunch: false };
  return launchd
    ? { code: RESTART_EXIT_CODE, relaunch: false }
    : { code: 0, relaunch: true };
}

/**
 * The code a core that couldn't start ends with. Under launchd, finding
 * another core already running (or starting) isn't a failure to be tried
 * again every few seconds: that one serves, and this one ends with 0, so
 * launchd leaves it until the next login. Anything else ends with 1.
 */
export function failedStartCode(error: unknown, launchd: boolean): number {
  if (
    launchd &&
    error instanceof ListenError &&
    (error.fault === 'already-running' || error.fault === 'starting')
  ) {
    return 0;
  }
  return 1;
}

/**
 * Whether a core started at login found another core already serving (or
 * starting). That is the usual case when Start at Login is turned on while
 * Offlane runs: launchd starts a core of its own at once. The one running
 * serves, so this one ends quietly, with 0, and says so in one plain line
 * rather than as an error.
 */
export function foundRunningAtLogin(error: unknown, atLogin: boolean): boolean {
  return (
    atLogin &&
    error instanceof ListenError &&
    (error.fault === 'already-running' || error.fault === 'starting')
  );
}

/** Arguments that make the binary the core, or say how it was started, and
 *  so are never passed on to the app. */
const CORE_ONLY = new Set(['--core', LOGIN_ARG]);

/**
 * How to open the app in the background. A packaged app is opened through
 * Launch Services, as the person would open it, so it is a normal app with
 * its Dock and its second-instance handling; `-g` keeps it from coming to
 * the front and `-j` starts it hidden. A development build is its own binary
 * again with the arguments it was started with, less the core's own. Null
 * when a packaged binary isn't inside a bundle.
 */
export function backgroundAppCommand({
  execPath,
  argv,
  packaged,
}: {
  execPath: string;
  argv: readonly string[];
  packaged: boolean;
}): Command | null {
  if (packaged) {
    const bundle = bundleOf(execPath);
    if (!bundle) return null;
    // A new instance (-n): the core is itself a process of this bundle, so
    // without it macOS takes the app as running already and starts nothing.
    return {
      file: '/usr/bin/open',
      args: ['-n', '-g', '-j', '-a', bundle, '--args', BACKGROUND_ARG],
    };
  }
  return {
    file: execPath,
    args: [
      ...argv.slice(1).filter((arg) => !CORE_ONLY.has(arg)),
      BACKGROUND_ARG,
    ],
  };
}

/** How long `open` may take to say whether the app opened. */
const OPEN_MS = 60_000;

/**
 * Runs `command` on its own, never through a shell, with none of the core's
 * streams. `/usr/bin/open` is waited for, since it says whether Launch
 * Services opened the app; a development binary is the app itself, so it is
 * only seen to start, and left to run on its own.
 */
export function runOpen(
  command: Command,
  { waits = command.file === '/usr/bin/open', timeoutMs = OPEN_MS } = {},
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command.file, command.args, {
      detached: true,
      stdio: 'ignore',
    });
    let late: NodeJS.Timeout | undefined;
    child.once('error', (error) => {
      clearTimeout(late);
      reject(error);
    });
    if (!waits) {
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
      return;
    }
    late = setTimeout(() => {
      child.unref();
      reject(new Error('Opening Offlane took too long.'));
    }, timeoutMs);
    late.unref();
    child.once('exit', (code) => {
      clearTimeout(late);
      if (code === 0) resolve();
      else reject(new Error(`Opening Offlane failed (${code}).`));
    });
  });
}

/** Opens the app in the background; rejects if it couldn't be. */
export async function openInBackground(found: {
  execPath: string;
  argv: readonly string[];
  packaged: boolean;
}): Promise<void> {
  const command = backgroundAppCommand(found);
  if (!command) throw new Error('Offlane’s app wasn’t found.');
  await runOpen(command);
}

// --- The note a restart leaves ----------------------------------------------

/** Writes the note that the core is ending only to restart, as `now`. Never
 *  through a link; readable by the person alone. */
export function noteRestart(dir: string, now: number = Date.now()): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(
    path.join(dir, RESTART_NOTE),
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, String(now));
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether a core restarting left its note lately, `now`: the note is taken
 * away either way, so it counts once. One that can't be read, or is older
 * than RESTART_NOTE_MS, or from later than now, doesn't count.
 */
export function takeRestartNote(
  dir: string,
  now: number = Date.now(),
): boolean {
  const file = path.join(dir, RESTART_NOTE);
  let text = '';
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(32);
      text = buffer.subarray(0, readSync(fd, buffer, 0, 32, 0)).toString();
    } finally {
      closeSync(fd);
    }
  } catch {
    // None, or a link: no restart to believe.
  }
  try {
    rmSync(file, { force: true });
  } catch {
    // A folder in its place, say: it can't be a note, and is left alone.
  }
  if (!/^\d{1,16}$/.test(text)) return false;
  const age = now - Number(text);
  return age >= 0 && age <= RESTART_NOTE_MS;
}

// --- Opening the app at login -----------------------------------------------

/** What `core.status` says of the core's start. */
export type LoginStatus = {
  /** Started at login, by launchd. */
  startedAtLogin: boolean;
  /** Opening the app at login was tried and failed. */
  appOpenFailed: boolean;
};

/** How far opening the app at login has got. */
export type LoginStep =
  | 'waiting'
  | 'warming'
  | 'opening'
  | 'opened'
  | 'not-needed'
  | 'failed'
  | 'cancelled';

/** The timers it uses; tests give a fake clock. */
export interface LoginClock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

const realClock: LoginClock = {
  setTimeout: (fn, ms) => {
    // Never what keeps the process alive.
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

export interface LoginDeps {
  /** Gets the launcher ready: its list of apps, its database. */
  warm: () => Promise<void>;
  /** Whether the launcher is turned on. */
  launcherOn: () => boolean;
  /** Whether the app is connected now. */
  appConnected: () => boolean;
  /** Opens the app in the background; rejects if it couldn't be. */
  openApp: () => Promise<void>;
  /** Whether this start is a restart rather than a login (its note, taken
   *  once). */
  restarted: () => boolean;
  log: (line: string) => void;
  clock?: LoginClock;
  /** The longest warming may take; WARM_MS by default. */
  warmMs?: number;
}

/** What the core does once listening, when started at login. */
export class LoginStart {
  readonly #deps: LoginDeps;
  #step: LoginStep = 'waiting';
  #running: Promise<void> | null = null;

  constructor(deps: LoginDeps) {
    this.#deps = deps;
  }

  step(): LoginStep {
    return this.#step;
  }

  /** Whether it may still open the app: until it has, or decided not to,
   *  nothing else should start a second one. */
  get busy(): boolean {
    return (
      this.#step === 'waiting' ||
      this.#step === 'warming' ||
      this.#step === 'opening'
    );
  }

  status(): LoginStatus {
    return { startedAtLogin: true, appOpenFailed: this.#step === 'failed' };
  }

  /** The core is stopping: the app isn't opened now, if it wasn't yet. */
  cancel(): void {
    if (this.#step === 'waiting' || this.#step === 'warming') {
      this.#step = 'cancelled';
    }
  }

  /** Warms the launcher, then opens the app if it is wanted. Once; never
   *  rejects. */
  run(): Promise<void> {
    this.#running ??= this.#run().catch((error: unknown) => {
      this.#deps.log(`Getting ready at login failed: ${String(error)}`);
    });
    return this.#running;
  }

  async #run(): Promise<void> {
    const deps = this.#deps;
    if (this.#step !== 'waiting') return;
    if (deps.restarted()) {
      this.#step = 'not-needed';
      deps.log('Started again after a restart; the app is left as it was.');
      return;
    }
    this.#step = 'warming';
    await this.#warm();
    if (this.#step !== 'warming') return;
    if (!deps.launcherOn()) {
      this.#step = 'not-needed';
      deps.log('Started at login; the launcher is off, so the app stays shut.');
      return;
    }
    if (deps.appConnected()) {
      this.#step = 'not-needed';
      deps.log('Started at login; the app is already open.');
      return;
    }
    this.#step = 'opening';
    try {
      await deps.openApp();
      this.#step = 'opened';
      deps.log('Started at login; opened the app in the background.');
    } catch (error) {
      this.#step = 'failed';
      deps.log(
        `Started at login; the app couldn’t be opened: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Warms the launcher, for at most its time; a failure is only noted. */
  async #warm(): Promise<void> {
    const deps = this.#deps;
    const clock = deps.clock ?? realClock;
    let timer: unknown = null;
    const late = new Promise<void>((resolve) => {
      timer = clock.setTimeout(() => {
        deps.log('Getting the launcher ready is taking a while; going on.');
        resolve();
      }, deps.warmMs ?? WARM_MS);
    });
    let warming: Promise<void>;
    try {
      warming = deps.warm();
    } catch (error) {
      warming = Promise.reject(error);
    }
    const warmed = warming.catch((error: unknown) =>
      deps.log(`Getting the launcher ready failed: ${String(error)}`),
    );
    await Promise.race([warmed, late]);
    if (timer !== null) clock.clearTimeout(timer);
  }
}
