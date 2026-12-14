// SPDX-License-Identifier: GPL-3.0-or-later
// The core as its own process: what the app's binary runs, started with
// --core, instead of the app. It has no window, no Dock icon and no menu;
// it puts the core together, keeps it running whoever comes and goes, and
// stops it only when Electron quits (asked to, sent SIGTERM, or at logout),
// writing what is kept before it exits.
//
// Built to dist/main.js, which loads the core itself from core.js beside it
// (see scripts/build.ts), so the package carries one copy of the core. The
// app's entry calls runCore() first thing when --core is in its arguments,
// before anything of the app's own loads.
//
// What it writes goes to its own log, never to the streams it was started
// with: whoever started it has usually gone, and a write to a pipe nobody
// reads any more fails.

import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { formatWithOptions } from 'node:util';

import { connectionOf, LOCAL_CONNECTION } from '../shared/core/owner';
import type { OwnerKey } from '../shared/core/owner';
import type { Principal, PrincipalKind } from '../shared/core/principal';
import {
  APP_OPEN_TOPIC,
  APP_SHOW_TOPIC,
  CORE_QUITTING_TOPIC,
} from '../shared/core/topics';
import { electronHost, type CoreHost } from './electron/process';
import type { CoreElectron } from './electron/types';
import {
  appBundle,
  heldWork,
  noteUpdate,
  runningVersion,
  takeUpdateNote,
  watchBundle,
  workersFromOwnBundle,
  type BundleWatch,
  type BundleWatchDeps,
} from './lifecycle/bundle';
import { BusyFile } from './lifecycle/busy';
import {
  type LauncherSecret,
  openLauncherSecret,
  type OpenOptions,
} from './lifecycle/launcherSecret';
import { openShortcutsSecret } from './lifecycle/shortcutsSecret';
import { tidyCore, type Tidy } from './lifecycle/tidy';
import {
  afterStop,
  failedStartCode,
  foundRunningAtLogin,
  LoginStart,
  noteRestart,
  openInBackground,
  startedByLaunchd,
  takeRestartNote,
  wantsLogin,
  type LoginStatus,
} from './lifecycle/login';
import { FaceWatch, type FaceClock } from './lifecycle/faces';
import { AppOpener, appCommand, appEnv } from './lifecycle/reopen';
import { LoginDefault, ranBefore } from './lifecycle/startAtLogin';
import { serveSocket, type ServeContext } from './serve';
import { coreStart } from './usage/emit';
import {
  CoreLife,
  restartCommand,
  showJobCommand,
  startDetached,
  type StopAnswer,
} from './lifecycle';
import {
  addCoreMethods,
  APP_ITSELF,
  bundledTools,
  composeCore,
  coreVersion,
  currentTarget,
  electronForCore,
  SHUTDOWN_MS,
  type ComposeOptions,
  type Core,
  type ToolModules,
} from './index';

/** The argument that makes the app's binary the core. */
export const CORE_ARG = '--core';

/** Whether the binary was started as the core: `--core`, exactly, among
 *  its arguments. */
export function wantsCore(argv: readonly string[]): boolean {
  return argv.includes(CORE_ARG);
}

/**
 * Where the core's own Chromium profile goes, inside the person's data
 * folder. The app's binary keeps its profile, caches and singleton lock in
 * that folder itself; the core's go here instead, so the two processes never
 * share them and neither stops the other from starting. Everything the core
 * keeps of its own is still found from the real folder.
 */
export function coreProfile(userData: string): string {
  return path.join(userData, 'core-profile');
}

/**
 * Whether the page `owner` names is open, for the core's job methods. No
 * page of the app lives in this process, so none named on the app's own
 * connection is. A page on a client's connection counts as open while the
 * connection is: the queue lets go of a connection's runs when it closes.
 */
export function pageOpenInCore(owner: OwnerKey): boolean {
  return connectionOf(owner) !== LOCAL_CONNECTION;
}

// --- The log ---------------------------------------------------------------

/** The core's log file, in the app's logs folder (~/Library/Logs/Offlane),
 *  which Settings › Storage already lists and clears with the app's own. */
export const LOG_FILE = 'core.log';
/** A log file grows to about this before it is put aside for a new one. */
export const LOG_BYTES = 1024 * 1024;
/** How many files are kept: the one being written, and those put aside. */
export const LOG_FILES = 5;
/** A longer entry is cut, so one can never fill a file on its own. */
export const LONGEST_ENTRY = 16 * 1024;
/** How often the file is looked for on disk, in case it was cleared away. */
const LOOK_AGAIN_MS = 60_000;

/**
 * The renames that put `file` aside, oldest first so none is overwritten:
 * core.log.3 → core.log.4, …, core.log → core.log.1. The oldest of `keep`
 * files is replaced by the one before it.
 */
export function rotationMoves(
  file: string,
  keep: number = LOG_FILES,
): [from: string, to: string][] {
  const moves: [string, string][] = [];
  for (let n = keep - 2; n >= 1; n -= 1) {
    moves.push([`${file}.${n}`, `${file}.${n + 1}`]);
  }
  if (keep > 1) moves.push([file, `${file}.1`]);
  return moves;
}

/** An access key's shape (see grants/keys.ts): never written down whole,
 *  even when something logs one by mistake. */
const ACCESS_KEY = /olk_[A-Za-z0-9_-]{8,}/g;

/** `text` with any access key in it hidden. */
export function redact(text: string): string {
  return text.replace(ACCESS_KEY, 'olk_…');
}

export type LogLevel = 'info' | 'warn' | 'error';

/** One entry of the log: its time, level and words, on one line. */
export function logEntry(now: Date, level: LogLevel, text: string): string {
  let body = redact(text).replace(/\r?\n/g, '\n    ');
  if (body.length > LONGEST_ENTRY) body = `${body.slice(0, LONGEST_ENTRY)}…`;
  return `${now.toISOString()} ${level.padEnd(5)} ${body}\n`;
}

/** Where the core writes what it has to say. */
export interface CoreLog {
  write(level: LogLevel, text: string): void;
  close(): void;
}

/** Opens `file` to add to, never through a link, readable by the person
 *  alone. */
function openLogFile(file: string): number {
  return openSync(
    file,
    constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NOFOLLOW,
    0o600,
  );
}

/**
 * The core's log in `dir`: `LOG_FILE`, put aside as it reaches `bytes`,
 * keeping `keep` files. If the file goes from under it (Settings › Storage
 * clears the logs folder), a new one is started. A log that can't be
 * written loses its entries rather than stopping the core.
 */
export function openCoreLog(
  dir: string,
  {
    bytes = LOG_BYTES,
    keep = LOG_FILES,
    now = () => new Date(),
  }: { bytes?: number; keep?: number; now?: () => Date } = {},
): CoreLog {
  const file = path.join(dir, LOG_FILE);
  let fd: number | null = null;
  let size = 0;
  let inode = 0;
  let lookedAt = 0;
  let closed = false;

  const open = () => {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      fd = openLogFile(file);
      const stats = fstatSync(fd);
      size = stats.size;
      inode = stats.ino;
    } catch {
      fd = null;
    }
    lookedAt = now().getTime();
  };

  const shut = () => {
    if (fd === null) return;
    try {
      closeSync(fd);
    } catch {
      // Already gone; nothing more to write to it.
    }
    fd = null;
  };

  const putAside = () => {
    shut();
    for (const [from, to] of rotationMoves(file, keep)) {
      try {
        renameSync(from, to);
      } catch {
        // One not there yet, as in the first days: nothing to move.
      }
    }
    open();
  };

  /** Starts a new file if this one was removed or replaced. */
  const stillThere = () => {
    if (now().getTime() - lookedAt < LOOK_AGAIN_MS) return;
    lookedAt = now().getTime();
    try {
      if (statSync(file).ino === inode) return;
    } catch {
      // Gone: start again below.
    }
    shut();
    open();
  };

  open();
  return {
    write(level, text) {
      if (closed) return;
      stillThere();
      if (fd === null) open();
      if (fd === null) return;
      const entry = Buffer.from(logEntry(now(), level, text));
      if (size > 0 && size + entry.length > bytes) putAside();
      if (fd === null) return;
      try {
        writeSync(fd, entry);
        size += entry.length;
      } catch {
        // A full disk, say: the entry is lost, the core carries on.
      }
    },
    close() {
      closed = true;
      shut();
    },
  };
}

/** The console's ways of writing, by the level each goes to the log at. */
const CONSOLE_LEVELS: Record<string, LogLevel> = {
  log: 'info',
  info: 'info',
  debug: 'info',
  warn: 'warn',
  error: 'error',
  trace: 'error',
};

/** The parts of the process `routeOutput` changes; tests give their own. */
export interface OutputTarget {
  console: Record<string, unknown>;
  stdout: { on(event: 'error', listener: () => void): unknown };
  stderr: { on(event: 'error', listener: () => void): unknown };
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

/**
 * The real process's parts: Node's console is the global `console`, not a
 * property of `process`, so the target is put together from both.
 */
export function processOutput(): OutputTarget {
  return {
    console: console as unknown as Record<string, unknown>,
    stdout: process.stdout,
    stderr: process.stderr,
    on: (event, listener) =>
      process.on(event as 'warning', listener as (warning: Error) => void),
  };
}

/**
 * Sends everything the core's code writes to the console to `log`, and
 * notes errors nothing caught. Electron would show a window for an error
 * nothing caught in its main process; a core has no window to show, so it
 * writes the error down and carries on, as Electron does once that window
 * is closed. A stream whose reader has gone is ignored rather than allowed to
 * fail the process.
 */
export function routeOutput(
  log: CoreLog,
  target: OutputTarget = processOutput(),
): void {
  for (const [name, level] of Object.entries(CONSOLE_LEVELS)) {
    target.console[name] = (...args: unknown[]) =>
      log.write(level, formatWithOptions({ colors: false }, ...args));
  }
  const ignore = () => {};
  target.stdout.on('error', ignore);
  target.stderr.on('error', ignore);
  target.on('uncaughtException', (error) =>
    log.write('error', `Uncaught: ${formatWithOptions({}, error)}`),
  );
  target.on('unhandledRejection', (reason) =>
    log.write('error', `Unhandled rejection: ${formatWithOptions({}, reason)}`),
  );
  target.on('warning', (warning) =>
    log.write('warn', formatWithOptions({}, warning)),
  );
}

// --- Running ---------------------------------------------------------------

/** What the core serves its clients through, once listening (the socket's
 *  server); closed before the core stops. */
export interface CoreServer {
  close(): Promise<void>;
  /** Who is connected now, each connection let in once. */
  clients?(): readonly Principal[];
  /** Calls `listener` as each client is let in. */
  onJoin?(listener: (principal: Principal) => void): void;
  /** Whether a client of `kind` follows `topic` now. */
  follows?(topic: typeof APP_OPEN_TOPIC, kind: PrincipalKind): boolean;
  /** Calls `listener` as a client starts following a topic. */
  onFollow?(listener: (topic: string, principal: Principal) => void): void;
}

// --- The core's own life ---------------------------------------------------

/** What the core's own life is given besides the core. */
export interface LifeGiven {
  electron: CoreElectron;
  tools: ToolModules;
  packaged: boolean;
  /** Who is connected now: the socket's server says, once there is one. */
  clients: () => readonly Principal[];
  /** Restarts once the work under way has ended (`core.restart` with
   *  `whenIdle`), as a new version of the app put in place does. */
  restartWhenIdle: () => StopAnswer;
  /** Started by launchd: a restart ends the process with the restart code
   *  and starts nothing itself (see lifecycle/login.ts). */
  launchd: boolean;
  /** Whether it was started at login, and whether opening the app failed. */
  login: () => LoginStatus;
  /** The core is to stop: nothing may start the app from now on. */
  stopping: () => void;
  /** Told each time the Mac wakes, besides what the life does then. */
  woke?: () => void;
  /** Told how many tool jobs are queued or running as that changes (see
   *  lifecycle/busy.ts). */
  busy?: (jobs: number) => void;
  log: CoreLog;
}

/**
 * The core's own life in this process (see lifecycle.ts): `core.status`,
 * `core.stop`, `core.restart` and `core.quit`, the feed asked daily and this
 * Mac every half hour and on waking, SIGTERM and SIGINT stopping it and
 * SIGHUP ignored, and a notification as each job ends, which, clicked, shows
 * the job in the app.
 */
export function startLife(core: Core, given: LifeGiven): CoreLife {
  const { electron, tools, log } = given;
  const write = (line: string) => log.write('info', line);
  const life = new CoreLife({
    version: coreVersion,
    pid: process.pid,
    now: Date.now,
    memory: () => process.memoryUsage.rss(),
    queue: core.local.tools,
    downloads: core.local.manager,
    toolName: (id) => tools.names.get(id),
    ownRuns: APP_ITSELF,
    clients: given.clients,
    launcher: () => core.launcher?.activity() ?? null,
    checkFeed: () => core.checkForUpdates(),
    refreshMac: () => core.local.macCapabilities.refresh(),
    onWake: (fn) => electron.onWake(fn),
    every: (ms, fn) => {
      const timer = setInterval(fn, ms);
      timer.unref();
      return () => clearInterval(timer);
    },
    signals: process,
    quit: () => electron.app.quit(),
    stopping: given.stopping,
    quitting: () => core.hub.emit(CORE_QUITTING_TOPIC, {}),
    // Under launchd, launchd starts it again once it ends with the restart
    // code: a copy started here would be ended with its process group.
    relaunch: () => {
      if (afterStop({ restarting: true, launchd: given.launchd }).relaunch) {
        startDetached(restartCommand(process.execPath, process.argv), write);
      }
    },
    note: (note) => electron.notifier.make({ ...note, buttons: [] }),
    showInApp: (job) => core.hub.emit(APP_SHOW_TOPIC, { job }),
    openApp: (job) => {
      const command = showJobCommand(job, {
        execPath: process.execPath,
        argv: process.argv,
        packaged: given.packaged,
      });
      if (command) startDetached(command, write);
    },
    log: write,
    login: given.login,
    busy: given.busy,
  });
  addCoreMethods(core.registry, {
    life,
    restartWhenIdle: given.restartWhenIdle,
  });
  const { woke } = given;
  if (woke) electron.onWake(woke);
  return life;
}

/** What runCore uses; each has the real one by default, and tests give
 *  their own. */
export interface RunCoreDeps {
  host: CoreHost;
  compose: (options: ComposeOptions) => Core;
  electron: () => CoreElectron;
  tools: () => ToolModules;
  /** Starts serving the core to clients on its socket, once it is put
   *  together; null serves nothing, as some tests ask. */
  serve: ((core: Core, context: ServeContext) => Promise<CoreServer>) | null;
  /** Opens the log in the app's logs folder. */
  openLog: (dir: string) => CoreLog;
  /** Sends the process's own output to the log. */
  route: (log: CoreLog) => void;
  /** How long the core's shutdown may take before the process ends anyway. */
  stopMs: number;
  /** Starts the core's own life once it is put together; null, none. */
  life: ((core: Core, given: LifeGiven) => CoreLife) | null;
  /** Watches the app's bundle beneath the core for a new version, or none
   *  (see lifecycle/bundle.ts), doing what `hooks` say; null, none. */
  bundle: ((hooks: BundleHooks) => BundleWatch) | null;
  /** The arguments and environment it was started with: --login, and
   *  whether launchd started it. */
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  /** Opens the app in the background, at login; rejects if it couldn't. */
  openApp: () => Promise<void>;
  /** Finds the launcher's own secret in the Keychain: null in a core run
   *  from a checkout, or where a packaged one can't reach it. */
  launcherSecret: (options: OpenOptions) => Promise<LauncherSecret | null>;
  /** The same for Offlane's extension for Shortcuts. */
  shortcutsSecret: (options: OpenOptions) => Promise<LauncherSecret | null>;
  /** Starts the app on its own, when macOS opened Offlane with no app
   *  connected to show it (see lifecycle/reopen.ts). */
  startApp: () => void;
  /** The clock the app's start is spaced by. */
  now: () => number;
  /** The timers the watch for a face looks on; tests give a fake one. */
  faceClock?: FaceClock;
}

/** What the bundle's watch is given by the core's process. */
export type BundleHooks = Omit<
  BundleWatchDeps,
  'look' | 'clock' | 'running' | 'updating'
>;

/**
 * The watch of the bundle the core runs from. A packaged core finds it from
 * Electron's Resources folder and its own binary, and compares it with the
 * version Electron loaded (`loaded`); a core run from a checkout has no
 * bundle to note, so it never acts on a look, but a newer client can still
 * ask it to restart once idle. `folder` is the core's own, where the note
 * against starting again in a loop is kept.
 */
export function watchOwnBundle(
  packaged: boolean,
  hooks: BundleHooks,
  { loaded, folder }: { loaded: string | null; folder: string },
): BundleWatch {
  const { resourcesPath } = process as { resourcesPath?: string };
  const bundle =
    packaged && resourcesPath
      ? appBundle({ resourcesPath, execPath: process.execPath })
      : null;
  if (!bundle) {
    return watchBundle({ ...hooks, look: () => ({ kind: 'unsure' }) });
  }
  const first = bundle.look();
  const onDisk = first.kind === 'here' ? first.id.version : null;
  const startedAgainFor = takeUpdateNote(folder);
  const running = runningVersion(loaded, onDisk, startedAgainFor);
  if (loaded && !running && startedAgainFor) {
    hooks.log(
      `Offlane says ${onDisk ?? 'unknown'} on disk and ${loaded} when loaded; taken as the same version.`,
    );
  }
  return watchBundle({
    ...hooks,
    look: () => bundle.look(),
    running,
    updating: (to) => {
      if (to) noteUpdate(folder, to);
    },
  });
}

/** The core, running. */
export interface RunningCore {
  core: Core;
  server: CoreServer | null;
  life: CoreLife | null;
  /** What macOS asks of Offlane through this process, passed to the app. */
  opener: AppOpener;
}

/**
 * Runs the core in this process. Called before anything else of the app's
 * loads: Electron's paths and Dock settings must be made before `ready`.
 * Resolves once the core is running; the process then lives until Electron
 * quits, when the core's shutdown runs (at most `stopMs`) and the process
 * exits. If the core can't be put together, the process exits with 1.
 */
export async function runCore(
  given: Partial<RunCoreDeps> = {},
): Promise<RunningCore> {
  const host = given.host ?? electronHost();
  const argv = given.argv ?? process.argv;
  const deps: RunCoreDeps = {
    host,
    compose: given.compose ?? composeCore,
    electron: given.electron ?? electronForCore,
    tools: given.tools ?? bundledTools,
    serve: given.serve === undefined ? serveSocket : given.serve,
    openLog: given.openLog ?? ((dir) => openCoreLog(dir)),
    route: given.route ?? ((log) => routeOutput(log)),
    stopMs: given.stopMs ?? SHUTDOWN_MS,
    life: given.life === undefined ? startLife : given.life,
    bundle: null,
    argv,
    env: given.env ?? process.env,
    openApp:
      given.openApp ??
      (() =>
        openInBackground({
          execPath: process.execPath,
          argv,
          packaged: host.packaged,
        })),
    launcherSecret: given.launcherSecret ?? openLauncherSecret,
    shortcutsSecret: given.shortcutsSecret ?? openShortcutsSecret,
    startApp:
      given.startApp ??
      (() =>
        startDetached(
          appCommand(process.execPath, argv),
          (line) => log.write('warn', line),
          appEnv(process.env),
        )),
    now: given.now ?? Date.now,
    faceClock: given.faceClock,
  };
  const atLogin = wantsLogin(deps.argv);
  const launchd = startedByLaunchd(deps.env);
  deps.bundle =
    given.bundle === undefined
      ? (hooks) =>
          watchOwnBundle(host.packaged, hooks, {
            loaded: host.appVersion ?? null,
            folder: ownFolder,
          })
      : given.bundle;

  // The person's data folder, as Electron names it before the profile is
  // moved: everything the core keeps is found from here.
  const userData = host.getPath('userData');
  const logs = host.getPath('logs');
  host.moveProfile(coreProfile(userData));
  host.stayOutOfDock();

  const log = deps.openLog(logs);
  deps.route(log);

  // What macOS asks of Offlane through this process, as the app's bundle:
  // opening it again, a link or files. Hooked before `ready`, as a link or
  // file that started the process comes before it. Each is passed to the
  // app, or the app is started to take it; and since being asked may have
  // brought the process forward, it is kept out of the Dock again.
  let running = null as RunningCore | null;
  // Never in the tests' hidden mode, and never from a core run from a
  // checkout, whose binary is Electron's own and not the app.
  const mayStartApp = host.packaged && deps.env.OFFLANE_HIDDEN !== '1';
  const opener = new AppOpener({
    appFollows: () =>
      running?.server?.follows?.(APP_OPEN_TOPIC, 'app') ?? false,
    tell: (request) => running?.core.hub.emit(APP_OPEN_TOPIC, request),
    startApp: deps.startApp,
    mayStart: mayStartApp,
    now: deps.now,
    log: (line) => log.write('info', line),
  });
  host.onOpen((asked) => {
    host.stayOutOfDock();
    if (asked.kind === 'reopen') opener.reopen();
    else if (asked.kind === 'link') opener.link(asked.url);
    else opener.files([asked.path]);
  });
  host.onActive(() => host.stayOutOfDock());
  log.write(
    'info',
    `Offlane's core ${coreVersion} starting (${process.pid})${
      atLogin ? ' at login' : ''
    }${launchd ? ', by launchd' : ''}.`,
  );
  /** The core's own folder, where a restart under launchd leaves its note. */
  const ownFolder = path.join(userData, 'core');
  /** Says, for what can't ask the core, whether tool jobs are queued or
   *  running (see lifecycle/busy.ts). Only once the socket is this core's. */
  const busy = new BusyFile({
    dir: userData,
    pid: process.pid,
    log: (line) => log.write('warn', line),
  });

  /** Whether this start follows a restart under launchd. The note is taken
   *  away as it is read, so it is read once, for everything that asks. */
  let restartNote: boolean | null = null;
  const restarted = () => (restartNote ??= takeRestartNote(ownFolder));

  let stopping = false;
  let bundle: BundleWatch | null = null;
  /** The core's clean-ups of its own memory, once its work has started. */
  let tidy: Tidy | null = null;
  let login: LoginStart | null = null;
  /** The connections turned away since the core started, and the last
   *  reason, for the log should the app never come. */
  const turnedAway = { count: 0, last: '' };
  /** While the core runs, the app or the launcher shows it: with neither
   *  connected for a few seconds, the app is started in the background (see
   *  lifecycle/faces.ts). */
  const faces = new FaceWatch({
    clients: () => running?.server?.clients?.() ?? [],
    startApp: deps.openApp,
    mayStart: mayStartApp,
    stopping: () => stopping || opener.stopped,
    // A start at login, or Offlane opened again, is already bringing the
    // app: a second start would be a second app.
    busy: () => opener.starting || (login?.busy ?? false),
    // A core that can't admit the app because Offlane was updated beneath it
    // ends to start again from the new version, rather than give up.
    updated: () => {
      bundle?.check();
      return bundle?.changed() ?? false;
    },
    explain: () =>
      turnedAway.count > 0
        ? `${turnedAway.count} connection(s) were turned away, the last as ${turnedAway.last}.`
        : null,
    now: deps.now,
    log: (line) => log.write('info', line),
    clock: deps.faceClock,
  });
  /** The core is to stop, by any way out: from now on Offlane opened again,
   *  a link or files are ignored, and nothing starts the app, so quitting
   *  everything isn't undone by the core it leaves behind. Said as soon as a
   *  stop is decided, before Electron's quit has begun. */
  const going = () => {
    // Whatever runs now is being stopped: the core is no longer busy.
    busy.close();
    tidy?.stop();
    opener.stop();
    faces.stop();
    // Not opened now, if it wasn't yet: the core is going.
    login?.cancel();
  };
  /** The life's end, and the code the process ends with: the restart code
   *  for a restart under launchd, which first leaves its note. */
  const ended = (): number => {
    running?.life?.ended();
    const { code } = afterStop({
      restarting: running?.life?.restarting ?? false,
      launchd,
    });
    if (code !== 0) {
      try {
        noteRestart(ownFolder);
      } catch (error) {
        log.write(
          'warn',
          `The restart note couldn't be left: ${formatWithOptions({}, error)}`,
        );
      }
    }
    return code;
  };
  const exit = (code: number) => {
    busy.close();
    bundle?.close();
    log.close();
    host.exit(code);
  };

  /** The core's own shutdown, then exit; the process ends after `stopMs`
   *  whatever is still waiting. */
  const stop = async () => {
    const late = setTimeout(() => {
      log.write('warn', 'Stopping took too long; ending now.');
      exit(ended());
    }, deps.stopMs);
    try {
      await running?.server?.close();
    } catch (error) {
      log.write('error', `Closing the socket: ${formatWithOptions({}, error)}`);
    }
    try {
      await running?.core.shutdown();
      log.write('info', 'Stopped.');
    } catch (error) {
      log.write('error', `Stopping: ${formatWithOptions({}, error)}`);
    }
    clearTimeout(late);
    // A restart starts the new core only now, with the socket and what was
    // kept let go of; under launchd, launchd starts it on this exit.
    const code = ended();
    // An ended process can't be asked to quit again, so exiting here is
    // final: Electron's quit was held for this, and app.quit() would be
    // ignored inside it.
    exit(code);
  };

  // Hooked before `ready`, so a quit that comes while the core starts up
  // still waits for what it has done so far to be written.
  let started: Promise<unknown> = Promise.resolve();
  /** Stops as at any quit, once, after what started has. */
  const stopOnce = () => {
    if (stopping) return;
    stopping = true;
    going();
    started.then(stop, stop).catch(() => exit(0));
  };
  host.onWillQuit((hold) => {
    hold();
    stopOnce();
  });

  // A new version of the app put in place beneath the core, or the app gone
  // (see lifecycle/bundle.ts). Both end through the core's own life, so a
  // restart onto the new version is the same restart the person's Restart
  // makes, starting the binary again only once the socket is let go of.
  const bundleHooks: BundleHooks = {
    underWay: () => running?.core.work.underWay() ?? { runs: 0, resumable: 0 },
    holdNewWork: () => running?.core.registry.hold(heldWork),
    suspendResumable: async () => running?.core.work.suspendResumable(),
    restart: () => {
      const life = running?.life;
      if (!life) {
        // Nothing here could start it again: it stops, and the next client
        // that finds no core starts one.
        stopOnce();
        return true;
      }
      return life.stop({ force: false, restart: true }).stopping;
    },
    // The app is gone: whatever runs can't be shown or kept by it, and
    // nothing could start the core again.
    stop: () => {
      const life = running?.life;
      if (life) life.stop({ force: true });
      else stopOnce();
    },
    log: (line) => log.write('info', line),
  };
  const restartWhenIdle = (): StopAnswer => {
    if (!bundle) {
      return (
        running?.life?.stop({ force: false, restart: true }) ?? {
          stopping: true,
        }
      );
    }
    bundle.restart();
    return { stopping: true, whenIdle: true };
  };

  const start = async (): Promise<RunningCore> => {
    await host.whenReady();
    // Set again now Electron is ready: macOS may have made the process a
    // normal app as it finished launching, and only now does that hold.
    host.stayOutOfDock();
    // The bundle is noted first, before anything is loaded from it.
    bundle = deps.bundle?.(bundleHooks) ?? null;
    // No worker is started from a bundle that is no longer the core's own:
    // it would load the new version's files into this version's work.
    const electron = workersFromOwnBundle(
      deps.electron(),
      () => bundle?.changed() ?? false,
    );
    const tools = deps.tools();
    // The launcher's own secret, which a packaged core keeps in a Keychain
    // item Offlane's launcher reads too. Found before the core is put
    // together, so erasing Offlane's data can replace it.
    // Looked at before this run writes anything: a first run is the one
    // that turns Start at Login on.
    const firstRun = !ranBefore(userData);
    const launcherSecret = await deps.launcherSecret({
      packaged: host.packaged,
      coreDir: __dirname,
      log: (line) => log.write('info', line),
    });
    // The same for Offlane's extension for Shortcuts.
    const shortcutsSecret = await deps.shortcutsSecret({
      packaged: host.packaged,
      coreDir: __dirname,
      log: (line) => log.write('info', line),
    });
    const secrets = [launcherSecret, shortcutsSecret].filter(
      (secret): secret is LauncherSecret => secret !== null,
    );
    const core = deps.compose({
      dataRoot: userData,
      isPackaged: host.packaged,
      target: currentTarget(),
      electron,
      tools,
      // The launcher's service runs here, with no screen of its own, from
      // the core's start: its faces reach it through its methods. An app
      // that runs this core runs no launcher service of its own, so one
      // database never has two owners.
      launcher: true,
      launcherAlone: true,
      pageOpen: pageOpenInCore,
      // A page the launcher opens on a screen that isn't the app's (the
      // native launcher's) is the app's to open: passed on as links and
      // files are, and dropped once the core is stopping.
      openPageInApp: (request) => opener.page(request),
      eraseElsewhere:
        secrets.length > 0
          ? async () => {
              await Promise.all(secrets.map((secret) => secret.replace()));
            }
          : undefined,
    });
    running = { core, server: null, life: null, opener };
    // Start at Login is on by default: the first run turns it on once a
    // face says it is off, and no later run ever does (see
    // lifecycle/startAtLogin.ts).
    const startAtLogin = core.launcher?.startAtLogin;
    if (startAtLogin) {
      const loginDefault = new LoginDefault({
        dir: ownFolder,
        ranBefore: !firstRun,
        state: () => startAtLogin.state(),
        turnOn: () => startAtLogin.turnOn(),
        log: (line) => log.write('info', line),
      });
      startAtLogin.onReported(() => loginDefault.reported());
    }
    // The core's own life, before any client can call core.*. It only
    // listens and waits until there is work, so it can come before the work
    // starts.
    if (deps.life) {
      const now = running;
      now.life = deps.life(core, {
        electron,
        tools,
        packaged: host.packaged,
        clients: () => now.server?.clients?.() ?? [],
        restartWhenIdle,
        launchd,
        login: () =>
          login?.status() ?? { startedAtLogin: atLogin, appOpenFailed: false },
        stopping: going,
        // The Mac may have slept through an update.
        woke: () => bundle?.check(),
        busy: (jobs) => {
          busy.set(jobs);
          tidy?.jobs(jobs);
        },
        log,
      });
    }
    // Served before the core's work starts. The socket is what makes this
    // the one core: a core that finds another already answering there stops
    // here, before it resumes a download or an install, sweeps a folder or
    // asks the feed, all of which are the running one's to do. No call can
    // reach the work before it starts: a client must say hello first, which
    // takes a turn of the event loop that start() comes before.
    if (deps.serve) {
      running.server = await deps.serve(core, {
        userData,
        packaged: host.packaged,
        version: coreVersion,
        keychain: electron.keychain,
        log: (line) => log.write('info', line),
        // Another core took the socket: this one can't be reached any more,
        // so it stops as at any quit.
        lost: stopOnce,
        // A peer turned away may be an app newer than this core: a moment to
        // look at the bundle again.
        turnedAway: (why) => {
          turnedAway.count += 1;
          turnedAway.last = why;
          bundle?.check();
        },
        env: deps.env,
        launcherSecret: launcherSecret ? () => launcherSecret.get() : undefined,
        shortcutsSecret: shortcutsSecret
          ? () => shortcutsSecret.get()
          : undefined,
      });
    }
    // Made the first time a packaged core runs, and only once the socket is
    // this core's, so the launcher finds it before it first connects. Not
    // waited for: the core runs either way, and the launcher's first hello
    // asks again.
    launcherSecret?.ensure().catch((error: unknown) => {
      log.write(
        'warn',
        `The launcher's secret couldn't be made: ${formatWithOptions({}, error)}`,
      );
    });
    shortcutsSecret?.ensure().catch((error: unknown) => {
      log.write(
        'warn',
        `Shortcuts’ secret couldn't be made: ${formatWithOptions({}, error)}`,
      );
    });
    // A quit that came while the socket was being taken stops the core
    // before its work starts, rather than straight after.
    if (!stopping) {
      // Only now is this the one core, so a file left by one that crashed
      // is this core's to remove; a core that found another running has
      // stopped above without touching that one's.
      busy.open();
      core.start();
      // What starting left behind is let go of once nobody is waiting (see
      // lifecycle/tidy.ts): here alone, never in another program's core.
      tidy = tidyCore(core, {
        stopping: () => stopping,
        log: (line) => log.write('info', line),
      });
      // Counted only if the person shares usage data, which the core's
      // start has just begun to read.
      core.usage.coreStarted(
        coreStart({ login: atLogin, restarted: atLogin && restarted() }),
      );
    }
    const { life } = running;
    // The app, once it follows `app:open`, is told what waited for it.
    running.server?.onFollow?.((topic, principal) => {
      if (topic === APP_OPEN_TOPIC && principal.kind === 'app') {
        opener.followed();
      }
    });
    running.server?.onJoin?.((principal) => {
      life?.joined(principal);
      // A client connecting is a moment to look at the bundle again: it
      // may have been started from a new version.
      bundle?.check();
    });
    log.write('info', 'Running.');
    // Started at login: once listening, the launcher is warmed and the app
    // opened in the background, unless it isn't wanted (see
    // lifecycle/login.ts). Not waited for: the core runs either way.
    if (atLogin && !stopping) {
      const now = running;
      login = new LoginStart({
        warm: async () => {
          await now.core.launcher?.service.warm();
        },
        launcherOn: () => now.core.launcher?.service.isOn() ?? false,
        appConnected: () =>
          (now.server?.clients?.() ?? []).some(
            (principal) => principal.kind === 'app',
          ),
        openApp: deps.openApp,
        restarted,
        log: (line) => log.write('info', line),
      });
      login.run().catch(() => {});
    }
    if (!stopping) faces.start();
    return running;
  };

  const starting = start();
  started = starting;
  try {
    return await starting;
  } catch (error) {
    // Started at login while another core runs: nothing went wrong.
    const quiet = foundRunningAtLogin(error, atLogin);
    if (quiet) log.write('info', 'Already running; this one ends.');
    else log.write('error', `Could not start: ${formatWithOptions({}, error)}`);
    if (!stopping) {
      stopping = true;
      // What did start is stopped as at any quit, then the process ends
      // with 1, so whoever started it can tell, however long that takes.
      let late: NodeJS.Timeout | undefined;
      await Promise.race([
        running?.core.shutdown().catch(() => {}),
        new Promise((resolve) => (late = setTimeout(resolve, deps.stopMs))),
      ]);
      clearTimeout(late);
      // Under launchd, another core already serving isn't a failure to be
      // started again every few seconds: this one ends with 0.
      exit(quiet ? 0 : failedStartCode(error, launchd));
    }
    throw error;
  }
}
