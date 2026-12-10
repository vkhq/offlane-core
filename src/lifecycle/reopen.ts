// SPDX-License-Identifier: GPL-3.0-or-later
// What the person asks of Offlane through macOS, when macOS hands it to the
// core. The core is the app's own binary, with the app's bundle id, and keeps
// running after the app quits; so opening Offlane again from the Dock, the
// Finder, Spotlight or a launcher, an offlane:// link, or files opened with
// it, may reach the core rather than the app, or reach the core with no app
// running at all. So may a page the core's launcher opened while its screen
// was not the app's own. None of these is the core's to answer: each is passed on to
// the app (the `app:open` event) if the app follows it, and otherwise the app
// is started and told once it does, so the person's click is never lost to a
// process with no window. Once the core is stopping, nothing is passed on and
// the app is never started: quitting Offlane must not bring it straight back.
//
// No Electron here: main.ts gives it Electron's events and a way to start the
// app, so its tests run under plain Node.

import type { AppOpenRequest } from '../../shared/core/topics';
import type { OpenRequest } from '../../shared/launcher/types';
import type { Command } from '../lifecycle';
import { AGENT_LABEL, LOGIN_ARG } from './login';

/** The app is started at most this often, however often it is asked for:
 *  a slow start must not become several apps, nor a stuck one a loop. */
export const START_EVERY_MS = 10_000;

/** What is waiting for the app is kept this long at most, so a link opened
 *  long ago never opens by surprise once the app finally comes. */
export const PENDING_MS = 60_000;

/** At most this many requests wait for the app; the oldest go first. */
export const PENDING_MAX = 32;

/** The longest link passed on: anything longer is no link of Offlane's. */
export const LONGEST_LINK = 8 * 1024;

/** The longest path passed on, in bytes, as macOS allows. */
export const LONGEST_PATH = 1024;

/** At most this many files are passed on in one request. */
export const FILES_MAX = 256;

/** The scheme Offlane's links use. */
const LINK_SCHEME = 'offlane:';

/** What the core is given to pass requests on. */
export interface AppOpenerDeps {
  /** Whether the app is connected and follows `app:open`, so an event would
   *  reach it. */
  appFollows(): boolean;
  /** Tells the app (the `app:open` event). */
  tell(request: AppOpenRequest): void;
  /** Starts the app, on its own; never awaited. */
  startApp(): void;
  /** Whether the app may be started at all: never in the tests' hidden
   *  mode, nor by a development core whose app isn't packaged. */
  mayStart: boolean;
  now(): number;
  log(line: string): void;
}

type Pending = { request: AppOpenRequest; at: number };

/**
 * Passes each request on to the app, or keeps it, in order, while the app is
 * started. A link, files or a page kept are told once the app follows
 * `app:open`; a
 * request kept longer than `PENDING_MS`, or pushed out by `PENDING_MAX` newer
 * ones, is dropped.
 */
export class AppOpener {
  readonly #deps: AppOpenerDeps;
  readonly #pending: Pending[] = [];
  #startedAt: number | null = null;
  #saidCantStart = false;
  #stopped = false;

  constructor(deps: AppOpenerDeps) {
    this.#deps = deps;
  }

  /**
   * The core is stopping: from now on every request is ignored, what waited
   * for the app is dropped, and the app is never started. Once.
   */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#pending.splice(0);
  }

  /** Whether the core is stopping, so requests are ignored. */
  get stopped(): boolean {
    return this.#stopped;
  }

  /** Offlane was opened again: the app should show its window. */
  reopen(): void {
    this.#ask({ kind: 'reopen' });
  }

  /** A link was opened with Offlane. Anything but an offlane:// link of a
   *  sensible length is ignored. */
  link(url: unknown): void {
    if (!isOfflaneLink(url)) {
      this.#deps.log('A link that isn’t Offlane’s was ignored.');
      return;
    }
    this.#ask({ kind: 'link', url });
  }

  /** Files were opened with Offlane. Anything that isn't a full path is
   *  left out. */
  files(paths: readonly unknown[]): void {
    const files = paths.filter(isFullPath).slice(0, FILES_MAX);
    if (files.length === 0) return;
    this.#ask({ kind: 'files', files });
  }

  /** The launcher opened a page of the main window on a screen that isn't
   *  the app's own. Each is kept on its own, never merged with another:
   *  each names its own tool and files. The request is the core's, built
   *  from checked items, so it is passed on as it is. */
  page(request: OpenRequest): void {
    this.#ask({ kind: 'page', request });
  }

  /** A client started following `app:open`: if it is the app, it is told
   *  what waited for it. */
  followed(): void {
    if (this.#stopped || !this.#deps.appFollows()) return;
    this.#drop();
    const waiting = this.#pending.splice(0);
    for (const { request } of waiting) this.#tell(request);
  }

  /** Whether it started the app lately, so the app may still be coming:
   *  the watch for a face (lifecycle/faces.ts) waits for it rather than
   *  start a second. */
  get starting(): boolean {
    return (
      !this.#stopped &&
      this.#startedAt !== null &&
      this.#deps.now() - this.#startedAt < START_EVERY_MS
    );
  }

  /** What waits for the app now, oldest first, for status and tests. */
  get pending(): readonly AppOpenRequest[] {
    this.#drop();
    return this.#pending.map(({ request }) => request);
  }

  #ask(request: AppOpenRequest) {
    if (this.#stopped) {
      this.#deps.log('Offlane was opened while its core stops; ignored.');
      return;
    }
    if (this.#deps.appFollows()) {
      this.#tell(request);
      return;
    }
    this.#keep(request);
    this.#start();
  }

  #tell(request: AppOpenRequest) {
    try {
      this.#deps.tell(request);
    } catch (error) {
      this.#deps.log(`Telling the app to open failed: ${String(error)}`);
    }
  }

  #keep(request: AppOpenRequest) {
    this.#drop();
    // Opening it again twice while it starts is still one window to show.
    if (
      request.kind === 'reopen' &&
      this.#pending.some((kept) => kept.request.kind === 'reopen')
    ) {
      return;
    }
    this.#pending.push({ request, at: this.#deps.now() });
    if (this.#pending.length > PENDING_MAX) {
      this.#pending.splice(0, this.#pending.length - PENDING_MAX);
      this.#deps.log('The oldest requests waiting for the app were dropped.');
    }
  }

  /** Drops what waited too long. */
  #drop() {
    const now = this.#deps.now();
    const stale = this.#pending.findIndex(({ at }) => now - at <= PENDING_MS);
    const count = stale === -1 ? this.#pending.length : stale;
    if (count > 0) this.#pending.splice(0, count);
  }

  #start() {
    if (this.#stopped) return;
    if (!this.#deps.mayStart) {
      if (!this.#saidCantStart) {
        this.#saidCantStart = true;
        this.#deps.log('Offlane was opened, but this core starts no app.');
      }
      return;
    }
    const now = this.#deps.now();
    if (this.#startedAt !== null && now - this.#startedAt < START_EVERY_MS) {
      return;
    }
    this.#startedAt = now;
    this.#deps.log('Offlane was opened with no app to show it: starting it.');
    try {
      this.#deps.startApp();
    } catch (error) {
      this.#deps.log(`Starting the app failed: ${String(error)}`);
    }
  }
}

/** Whether `url` is an offlane:// link of a sensible length, with nothing in
 *  it that could end a line or a string. */
export function isOfflaneLink(url: unknown): url is string {
  return (
    typeof url === 'string' &&
    url.length <= LONGEST_LINK &&
    url.slice(0, LINK_SCHEME.length).toLowerCase() === LINK_SCHEME &&
    !hasControl(url)
  );
}

/** Whether `file` is a full path macOS could have given. */
export function isFullPath(file: unknown): file is string {
  return (
    typeof file === 'string' &&
    file.startsWith('/') &&
    Buffer.byteLength(file) <= LONGEST_PATH &&
    !hasControl(file)
  );
}

function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Arguments that make the binary the core, or say how it was started, and
 *  so are never passed on to the app. */
const CORE_ONLY = new Set(['--core', LOGIN_ARG]);

/**
 * How to start the app from the core: the same binary, with the arguments
 * the core was started with less its own, so it starts as the app. Started
 * directly rather than through Launch Services, which would find the core
 * already running under the app's bundle id and only activate it again.
 */
export function appCommand(execPath: string, argv: readonly string[]): Command {
  return {
    file: execPath,
    args: argv.slice(1).filter((arg) => !CORE_ONLY.has(arg)),
  };
}

/**
 * The environment the app is started with: the core's, less launchd's name
 * for the core's agent, so a core the app later starts never takes itself to
 * be the one launchd runs.
 */
export function appEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const copy = { ...env };
  if (copy.XPC_SERVICE_NAME === AGENT_LABEL) delete copy.XPC_SERVICE_NAME;
  return copy;
}
