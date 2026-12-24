// SPDX-License-Identifier: GPL-3.0-or-later
// The core's own life once it runs as a process of its own: what it says of
// itself (since when, its memory, the jobs under way and who started them,
// who is connected), how the person stops or restarts it, what it does on a
// timer, which signals stop it, and the notifications it posts as work ends.
//
// It never stops because a client went, however many go and for however
// long: only the person (Stop, Restart, or Quit Offlane), the system
// (SIGTERM, logout) or a new version ends it. Stopping goes through
// Electron's quit, so it runs the same shutdown as every other way out (see
// main.ts). However it stops, unless to restart, the process ends with 0, so
// launchd leaves it stopped.
//
// No Electron import: what it needs comes in as `LifeDeps`, so its tests run
// under plain Node with a fake clock and fake clients.

import { spawn } from 'node:child_process';

import type { OwnerKey } from '../shared/core/owner';
import type { Principal } from '../shared/core/principal';
import type { ToolJob } from '../shared/tools';
import type { Job } from '../shared/types';
import type { LauncherActivity } from './launcher/life';
import type { LoginStatus } from './lifecycle/login';

/** How often the signed feed of newer toolkit builds is asked again. */
export const FEED_EVERY_MS = 24 * 60 * 60 * 1000;

/** The feed is asked when the app connects, but no more often than this,
 *  so an app reconnecting again and again doesn't ask each time. */
export const FEED_AT_MOST_MS = 60 * 60 * 1000;

/** How often this Mac is asked again what it can do. */
export const MAC_EVERY_MS = 30 * 60 * 1000;

/** What the desktop app is started with to show a job, when it isn't
 *  connected: `--show-job <id>`. */
export const SHOW_JOB_ARG = '--show-job';

// --- Status ----------------------------------------------------------------

/** How many of something one caller has: jobs it started, or connections. */
export type Count = { principal: Principal; count: number };

/** A job that stopping would end, for the question the app asks first. */
export type RunningJob = {
  id: string;
  /** The tool's name, as its page shows it. */
  tool: string;
  /** The file name or link it runs on. */
  input: string;
  by: Principal;
};

/** What `core.status` answers. */
export type CoreStatus = {
  /** The core's version. */
  version: string;
  /** When it started, in milliseconds since 1970. */
  since: number;
  pid: number;
  /** The memory its own process holds, in bytes. */
  memory: number;
  /** Tool jobs queued or running, by who started them. */
  jobs: Count[];
  /** Downloads under way (waiting, looking, downloading or finishing). */
  downloads: number;
  /** Connections let in, by who they are. */
  connections: Count[];
  /** What the launcher's service does on its own here, such as keeping
   *  clipboard history; absent where it doesn't run in the core. */
  launcher?: LauncherActivity;
  /** Started at login: with --login, as launchd starts it then (see
   *  lifecycle/login.ts). */
  startedAtLogin: boolean;
  /** Opening the app at login was tried and failed; it isn't tried again. */
  appOpenFailed: boolean;
};

/** Where a principal goes in a list: the app, a launcher, then grants by
 *  name. */
const rank = (principal: Principal) =>
  principal.kind === 'app' ? 0 : principal.kind === 'launcher' ? 1 : 2;

/** The same caller: the same kind, and for a grant the same grant. */
const samePrincipal = (a: Principal, b: Principal) =>
  a.kind === b.kind &&
  (a.kind !== 'grant' || (b.kind === 'grant' && a.grant === b.grant));

/**
 * How many of `principals` each caller has, the app first, then a launcher,
 * then each grant by name. A grant is counted by its id, so two grants with
 * the same name stay apart.
 */
export function tally(principals: readonly Principal[]): Count[] {
  const counts: Count[] = [];
  for (const principal of principals) {
    const found = counts.find((one) => samePrincipal(one.principal, principal));
    if (found) found.count += 1;
    else counts.push({ principal: { ...principal }, count: 1 });
  }
  return counts.sort((a, b) => {
    const byKind = rank(a.principal) - rank(b.principal);
    if (byKind !== 0) return byKind;
    const name = (p: Principal) => (p.kind === 'grant' ? p.name : '');
    return name(a.principal).localeCompare(name(b.principal));
  });
}

/** Download states that are still going somewhere. */
const DOWNLOADING: ReadonlySet<Job['status']> = new Set([
  'queued',
  'probing',
  'downloading',
  'processing',
]);

/** Downloads under way, out of a list of them. */
export function downloadsUnderWay(jobs: readonly Job[]): number {
  return jobs.filter((job) => DOWNLOADING.has(job.status)).length;
}

// --- Stopping --------------------------------------------------------------

/** What `core.stop` and `core.restart` answer. */
export type StopAnswer =
  /** The core is stopping (and, for a restart, starting again). */
  | { stopping: true }
  /** The core will restart once the work under way has ended, taking no
   *  new work meanwhile (a restart asked for `whenIdle`). */
  | { stopping: true; whenIdle: true }
  /** Jobs are running: nothing was done. Asked again with `force`, they
   *  are stopped and their unfinished files deleted. */
  | { stopping: false; message: string; jobs: RunningJob[] };

/** What `core.quit` answers. */
export type QuitAnswer =
  /** The core is quitting, and won't start again on its own. */
  | { stopped: true }
  /** Tool jobs or downloads are under way or queued: nothing was done.
   *  Asked again with `force`, they are stopped as at any quit. */
  | { stopped: false; jobs: number; downloads: number };

/**
 * Whether to quit now: always when forced or when nothing is under way;
 * otherwise nothing is done, and what quitting would stop is counted.
 */
export function decideQuit(
  { jobs, downloads }: { jobs: number; downloads: number },
  force: boolean,
): QuitAnswer {
  if (force || (jobs === 0 && downloads === 0)) return { stopped: true };
  return { stopped: false, jobs, downloads };
}

/** The words for jobs that stopping would end: "2 jobs will be stopped." */
export function jobsWillStopWords(count: number): string {
  return count === 1
    ? '1 job will be stopped.'
    : `${count} jobs will be stopped.`;
}

/**
 * Whether to stop now: always when forced or when nothing runs; otherwise
 * nothing is done, and the jobs that would end are named.
 */
export function decideStop(
  running: readonly RunningJob[],
  force: boolean,
): StopAnswer {
  if (force || running.length === 0) return { stopping: true };
  return {
    stopping: false,
    message: jobsWillStopWords(running.length),
    jobs: [...running],
  };
}

// --- Starting the app ------------------------------------------------------

/** What the core starts the desktop app with: a program and its arguments,
 *  never through a shell. */
export type Command = { file: string; args: string[] };

/** An id the core's queues could have made: letters, digits and dashes, not
 *  starting with a dash, so it can never be read as an option. */
export const isJobId = (id: unknown): id is string =>
  typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id);

/** Arguments that make the binary the core, or say how it was started, and
 *  so are never passed on to the app. */
const CORE_ONLY = new Set(['--core', '--login']);

/** The app's bundle, from its binary's path: …/Offlane.app/Contents/MacOS/
 *  Offlane. Null when the binary isn't inside a bundle. */
export function bundleOf(execPath: string): string | null {
  const parts = execPath.split('/');
  if (parts.length < 4) return null;
  const [bundle, contents, macos] = parts.slice(-4, -1);
  if (!bundle.endsWith('.app') || contents !== 'Contents' || macos !== 'MacOS')
    return null;
  return parts.slice(0, -3).join('/');
}

/**
 * How to start the desktop app to show job `id`. A packaged app is opened
 * through Launch Services, as the person would open it, so it is a normal
 * app with its Dock icon; a development build is its own binary again with
 * the arguments it was started with, less the core's own. Null when `id`
 * isn't one the core could have made, or there is no bundle to open.
 */
export function showJobCommand(
  id: string,
  {
    execPath,
    argv,
    packaged,
  }: { execPath: string; argv: readonly string[]; packaged: boolean },
): Command | null {
  if (!isJobId(id)) return null;
  if (packaged) {
    const bundle = bundleOf(execPath);
    if (!bundle) return null;
    // A new instance (-n): the core is itself a process of this bundle, so
    // without it macOS takes the app as running already and starts nothing,
    // and a click on a finished job's notification would open nothing. An
    // app that is running takes the second start itself and shows the job.
    // It comes to the front, as the person asked for it.
    return {
      file: '/usr/bin/open',
      args: ['-n', '-a', bundle, '--args', SHOW_JOB_ARG, id],
    };
  }
  return {
    file: execPath,
    args: [
      ...argv.slice(1).filter((arg) => !CORE_ONLY.has(arg)),
      SHOW_JOB_ARG,
      id,
    ],
  };
}

/**
 * How to start the core again, as it was started: its own binary with its
 * own arguments. `--login` is left out: a restart isn't a login, and the app
 * it would open is already there or was closed on purpose.
 */
export function restartCommand(
  execPath: string,
  argv: readonly string[],
): Command {
  return {
    file: execPath,
    args: argv.slice(1).filter((arg) => arg !== '--login'),
  };
}

/**
 * Starts `command` on its own: detached in a session of its own, with no
 * streams of the core's, and not waited for, so it outlives the core. A
 * program that can't start is noted in the log, and nothing more. `env`,
 * when given, is its whole environment; otherwise it has the core's.
 */
export function startDetached(
  command: Command,
  log: (line: string) => void,
  env?: NodeJS.ProcessEnv,
): void {
  const child = spawn(command.file, command.args, {
    detached: true,
    stdio: 'ignore',
    ...(env && { env }),
  });
  child.once('error', (error) =>
    log(`Starting a program failed: ${error.message}`),
  );
  child.unref();
}

// --- Notifications ---------------------------------------------------------

/** A notification, as the core posts it. */
export type Note = { title: string; body: string };

/** A job the notifications follow: a tool's run or a download. */
export type NotedJob = { kind: 'tool' | 'download'; id: string };

const toolEnded = (status: ToolJob['status']) =>
  status === 'done' || status === 'failed';
const toolUnderWay = (status: ToolJob['status']) =>
  status === 'queued' || status === 'running';

/**
 * The notification for a tool's run that has just ended, or null when none
 * is posted: one cancelled (the person did that), or one started by Offlane
 * itself (the launcher's runs say so themselves, as they always have).
 * A run an AI app started names that app.
 */
export function toolNote(
  job: ToolJob,
  { tool, by }: { tool: string; by: Principal | null },
): Note | null {
  if (!toolEnded(job.status)) return null;
  const forWhom = by?.kind === 'grant' ? ` for ${by.name}` : '';
  if (job.status === 'done') {
    return { title: tool, body: `Finished ${job.input}${forWhom}.` };
  }
  return {
    title: tool,
    body: `Couldn’t finish ${job.input}${forWhom}.${job.error ? ` ${job.error}` : ''}`,
  };
}

/** The notification for a download that has just ended, or null. */
export function downloadNote(job: Job): Note | null {
  const what = job.title?.trim() || job.url;
  if (job.status === 'completed') {
    const body = job.note ? `${what}: ${job.note}` : what;
    return { title: 'Download Finished', body };
  }
  // One that will be tried again on its own hasn't ended yet.
  if (job.status === 'failed' && job.retryAt === undefined) {
    const why = job.error?.message;
    return { title: 'Download Failed', body: why ? `${what}: ${why}` : what };
  }
  return null;
}

/** As much of Electron's Notification as the core needs. */
export interface PostedNote {
  on(event: 'click' | 'close', listener: () => void): unknown;
  on(
    event: 'failed',
    listener: (event: unknown, error: string) => void,
  ): unknown;
  show(): void;
}

// --- The core's life -------------------------------------------------------

/** What the core's life needs of the tools' queue. */
export interface LifeQueue {
  underWay(): { job: ToolJob }[];
  ownerOf(id: string): { owner: OwnerKey; by: Principal } | undefined;
  on(event: 'job-updated', listener: (job: ToolJob) => void): unknown;
}

/** What it needs of the downloads. */
export interface LifeDownloads {
  list(): Job[];
  on(event: 'job-updated', listener: (job: Job) => void): unknown;
}

/** The process's signals, as `process.on` takes them. */
export interface LifeSignals {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  off(signal: NodeJS.Signals, listener: () => void): unknown;
}

export interface LifeDeps {
  version: string;
  pid: number;
  now: () => number;
  /** The memory the core's process holds, in bytes. */
  memory: () => number;
  queue: LifeQueue;
  downloads: LifeDownloads;
  /** A tool's name by its id. */
  toolName: (toolId: string) => string | undefined;
  /** The owner of runs nobody's page started (the launcher's): those runs
   *  post their own notification. */
  ownRuns: OwnerKey;
  /** Who is connected now, each connection once. */
  clients: () => readonly Principal[];
  /** What the launcher's service is doing on its own; null, or none given,
   *  where it doesn't run here. */
  launcher?: () => LauncherActivity | null;
  /** Whether it was started at login, and whether opening the app then
   *  failed; neither, where none is given. */
  login?: () => LoginStatus;
  /** Asks the signed feed for newer toolkit builds. */
  checkFeed: () => Promise<unknown>;
  /** Asks this Mac again what it can do. */
  refreshMac: () => void;
  /** Calls `fn` each time the Mac wakes. */
  onWake: (fn: () => void) => void;
  /** Runs `fn` every `ms`; the function given back stops that. */
  every: (ms: number, fn: () => void) => () => void;
  signals: LifeSignals;
  /** Asks the process to quit, which runs the core's shutdown. */
  quit: () => void;
  /** Told once, as soon as the core is to stop, before the quit begins: from
   *  then on nothing may start the app. None, where nothing needs telling. */
  stopping?: () => void;
  /** Tells every client the core is quitting for good (the `core:quitting`
   *  event), so the app and the launcher quit too: after `core.quit`'s
   *  answer, before the core closes its connections. */
  quitting?: () => void;
  /** Starts a new core, once this one has let go of everything. */
  relaunch: () => void;
  /** Makes a notification, not yet shown. */
  note: (note: Note) => PostedNote;
  /** Tells connected clients to show a job (the `app:show` event). */
  showInApp: (job: string) => void;
  /** Starts the desktop app to show a job. */
  openApp: (job: string) => void;
  /** Told how many tool jobs are queued or running each time that may have
   *  changed, never for a job's progress; none, where nothing needs it. */
  busy?: (jobs: number) => void;
  log: (line: string) => void;
}

export class CoreLife {
  readonly since: number;
  readonly #deps: LifeDeps;
  readonly #stops: (() => void)[] = [];
  readonly #signals: [NodeJS.Signals, () => void][] = [];
  /** Notifications that can still be clicked: one collected as garbage
   *  can't. */
  readonly #shown = new Set<PostedNote>();
  /** The last status seen of each tool run and download, so a job is noted
   *  only as it ends here, never for one read back from disk. */
  readonly #toolSeen = new Map<string, ToolJob['status']>();
  readonly #downloadSeen = new Map<string, Job['status']>();
  #feedAskedAt = 0;
  #restart = false;
  /** A stop was decided: the core is on its way out. */
  #stopping = false;
  /** A quit was decided, which nothing asked later turns into a restart. */
  #quitting = false;
  #ended = false;
  #refusedLogged = false;

  constructor(deps: LifeDeps) {
    this.#deps = deps;
    this.since = deps.now();
    // The core's own start already asked the feed.
    this.#feedAskedAt = this.since;

    // Newer toolkit builds, once a day, and this Mac, every half hour and
    // on waking: the core runs for days, and neither waits for the app.
    this.#stops.push(deps.every(FEED_EVERY_MS, () => this.#askFeed(true)));
    this.#stops.push(deps.every(MAC_EVERY_MS, () => deps.refreshMac()));
    deps.onWake(() => {
      if (!this.#ended) deps.refreshMac();
    });

    // SIGTERM and SIGINT stop it as a quit does, so the shutdown runs with
    // its hard stop, and the process ends with 0 so launchd leaves it
    // stopped: a restart asked for before is dropped. SIGHUP is ignored: a
    // terminal closed under a core started from it while developing must not
    // stop it.
    const quit = () => {
      this.#restart = false;
      this.#goingNow();
      this.#deps.quit();
    };
    const ignore = () => {};
    for (const [signal, listener] of [
      ['SIGTERM', quit],
      ['SIGINT', quit],
      ['SIGHUP', ignore],
    ] as const) {
      deps.signals.on(signal, listener);
      this.#signals.push([signal, listener]);
    }

    deps.queue.on('job-updated', (job) => this.#toolUpdated(job));
    deps.downloads.on('job-updated', (job) => this.#downloadUpdated(job));
  }

  /** Whether a restart was asked for: the core starts again once stopped. */
  get restarting(): boolean {
    return this.#restart;
  }

  /** The tool jobs queued or running, with who started each. */
  running(): RunningJob[] {
    return this.#deps.queue.underWay().map(({ job }) => ({
      id: job.id,
      tool: this.#deps.toolName(job.toolId) ?? job.toolId,
      input: job.input,
      by: this.#deps.queue.ownerOf(job.id)?.by ?? { kind: 'app' },
    }));
  }

  status(): CoreStatus {
    const deps = this.#deps;
    const launcher = this.#launcher();
    return {
      version: deps.version,
      since: this.since,
      pid: deps.pid,
      memory: deps.memory(),
      jobs: tally(this.running().map((job) => job.by)),
      downloads: downloadsUnderWay(deps.downloads.list()),
      connections: tally(deps.clients()),
      ...(launcher && { launcher }),
      ...this.#login(),
    };
  }

  /** How the core started; a plain start if that can't be told. */
  #login(): LoginStatus {
    const login = this.#deps.login?.();
    return {
      startedAtLogin: login?.startedAtLogin ?? false,
      appOpenFailed: login?.appOpenFailed ?? false,
    };
  }

  /** What the launcher is doing; a status is still given if that can't be
   *  told, without it. */
  #launcher(): LauncherActivity | null {
    try {
      return this.#deps.launcher?.() ?? null;
    } catch (error) {
      this.#deps.log(
        `What the launcher is doing couldn’t be told: ${String(error)}`,
      );
      return null;
    }
  }

  /**
   * Stops the core, or restarts it: refused, with the jobs that would end,
   * while any runs, unless `force`. The answer goes back before the quit
   * starts, so the caller hears it.
   */
  stop({
    force,
    restart = false,
  }: {
    force: boolean;
    restart?: boolean;
  }): StopAnswer {
    // Once quitting, a restart asked for afterwards (a newer app's, say)
    // mustn't bring the core back.
    if (this.#ended || this.#quitting) return { stopping: true };
    const answer = decideStop(this.running(), force);
    if (!answer.stopping) return answer;
    if (restart) this.#restart = true;
    this.#deps.log(restart ? 'Restart asked for.' : 'Stop asked for.');
    this.#goingNow();
    setImmediate(() => this.#deps.quit());
    return answer;
  }

  /**
   * Quits the core for good, as Quit Offlane asks: refused, with how many
   * tool jobs and downloads would stop, while any is under way or queued,
   * unless `force`. A restart asked for before is dropped, so the core
   * doesn't start again. The answer goes back first, then every client is
   * told the core is quitting, and only then does the quit start.
   */
  quit({ force }: { force: boolean }): QuitAnswer {
    if (this.#ended || this.#quitting) return { stopped: true };
    const answer = decideQuit(
      {
        jobs: this.running().length,
        downloads: downloadsUnderWay(this.#deps.downloads.list()),
      },
      force,
    );
    if (!answer.stopped) return answer;
    this.#quitting = true;
    this.#restart = false;
    this.#deps.log('Quit asked for.');
    this.#goingNow();
    // The answer is sent first, then every client is told, and only then
    // does the shutdown close the connections they would hear it on.
    setImmediate(() => {
      try {
        this.#deps.quitting?.();
      } catch (error) {
        this.#deps.log(`Saying the core quits failed: ${String(error)}`);
      }
      this.#deps.quit();
    });
    return answer;
  }

  /** Whether the core is on its way out: a stop was decided, or it ended. */
  get stopping(): boolean {
    return this.#stopping || this.#ended;
  }

  /** The core is to stop: said once, before the quit begins. */
  #goingNow() {
    if (this.#stopping) return;
    this.#stopping = true;
    try {
      this.#deps.stopping?.();
    } catch (error) {
      this.#deps.log(`Getting ready to stop failed: ${String(error)}`);
    }
  }

  /** A client was let in. The app's coming is a moment to ask the feed. */
  joined(principal: Principal): void {
    if (principal.kind === 'app') this.#askFeed(false);
  }

  /**
   * The core has stopped: timers and signal handlers go, and a restart that
   * was asked for starts the new core. Once.
   */
  ended(): void {
    if (this.#ended) return;
    this.#ended = true;
    for (const stop of this.#stops.splice(0)) stop();
    for (const [signal, listener] of this.#signals.splice(0)) {
      this.#deps.signals.off(signal, listener);
    }
    if (this.#restart) {
      try {
        this.#deps.relaunch();
      } catch (error) {
        this.#deps.log(`Starting again failed: ${String(error)}`);
      }
    }
  }

  #askFeed(always: boolean) {
    const now = this.#deps.now();
    if (this.#ended) return;
    if (!always && now - this.#feedAskedAt < FEED_AT_MOST_MS) return;
    this.#feedAskedAt = now;
    this.#deps
      .checkFeed()
      .catch((error) =>
        this.#deps.log(`Checking for toolkit updates failed: ${String(error)}`),
      );
  }

  #toolUpdated(job: ToolJob) {
    const before = this.#toolSeen.get(job.id);
    if (toolEnded(job.status)) this.#toolSeen.delete(job.id);
    else this.#toolSeen.set(job.id, job.status);
    if (before !== job.status) this.#busy();
    if (before === undefined || !toolUnderWay(before)) return;
    const owner = this.#deps.queue.ownerOf(job.id);
    if (owner?.owner === this.#deps.ownRuns) return;
    const note = toolNote(job, {
      tool: this.#deps.toolName(job.toolId) ?? job.toolId,
      by: owner?.by ?? null,
    });
    if (note) this.#post(note, job.id);
  }

  /** Says how many tool jobs are queued or running. Whatever goes wrong
   *  there stays there: it is heard from inside the queue's own event. */
  #busy() {
    const { busy } = this.#deps;
    if (!busy || this.#ended) return;
    try {
      busy(this.#deps.queue.underWay().length);
    } catch (error) {
      this.#deps.log(`Saying the core is busy failed: ${String(error)}`);
    }
  }

  #downloadUpdated(job: Job) {
    const before = this.#downloadSeen.get(job.id);
    // A failure that will be tried again on its own is still under way.
    const retrying = job.status === 'failed' && job.retryAt !== undefined;
    const ended =
      job.status === 'completed' || (job.status === 'failed' && !retrying);
    if (retrying) {
      if (before !== undefined) this.#downloadSeen.set(job.id, 'queued');
      return;
    }
    if (ended || job.status === 'canceled') this.#downloadSeen.delete(job.id);
    else this.#downloadSeen.set(job.id, job.status);
    if (!ended || before === undefined || !DOWNLOADING.has(before)) return;
    const note = downloadNote(job);
    if (note) this.#post(note, job.id);
  }

  /**
   * Posts a notification; clicked, a connected app is asked to show the job,
   * or the app is started to show it.
   */
  #post(note: Note, job: string) {
    if (this.#ended) return;
    let posted: PostedNote;
    try {
      posted = this.#deps.note(note);
    } catch (error) {
      this.#deps.log(`A notification couldn’t be made: ${String(error)}`);
      return;
    }
    this.#shown.add(posted);
    const gone = () => void this.#shown.delete(posted);
    posted.on('click', () => {
      gone();
      this.#show(job);
    });
    posted.on('close', gone);
    // The person turned them off, or the app isn't signed: said once.
    posted.on('failed', (_event, error) => {
      gone();
      if (this.#refusedLogged) return;
      this.#refusedLogged = true;
      this.#deps.log(`Notifications can’t be shown: ${String(error)}`);
    });
    posted.show();
  }

  #show(job: string) {
    const appConnected = this.#deps
      .clients()
      .some((principal) => principal.kind === 'app');
    try {
      if (appConnected) this.#deps.showInApp(job);
      // A core on its way out starts no app: quitting means everything goes.
      else if (!this.stopping) this.#deps.openApp(job);
    } catch (error) {
      this.#deps.log(`Showing a job failed: ${String(error)}`);
    }
  }
}
