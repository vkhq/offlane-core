// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's service in the core's own life. The core runs whether or not
// a face is connected, so what the launcher does by itself runs here from the
// core's start, with no screen: clipboard history keeps what is copied, timers
// and scheduled sweeps come due and their notifications are posted, and the
// person's scripts run in process groups of their own. The core's shutdown
// stops all of it: the watcher and the waits, every script and what it
// started, and the database, then writes what the launcher learnt.
//
// It also says what the launcher is doing, for the core's status (Settings ›
// Background), and adds what the core is doing in the background to the menu
// bar item's menu, so any face shows the same lines.
//
// No Electron import: the service and what is counted come in as
// `LauncherLifeDeps`, so its tests run under plain Node.

import type { LauncherMenu } from '../../shared/core/launcherApi';
import {
  downloadPercent,
  type EngineDownload,
} from '../../shared/engineDownloads';
import { ENGINES } from '../../shared/engines';
import type { ToolkitStatus } from '../../shared/toolkits';
import type { LastWrites } from '../storage/lastWrites';
import type { LauncherService } from './index';

/** Whether clipboard history is recording, paused, or neither. */
export type ClipboardState = LauncherMenu['clipboard'];

/** What the launcher's service is doing on its own, for `core.status`. */
export type LauncherActivity = {
  clipboardHistory: ClipboardState;
  /** Timers and Pomodoros running. */
  timers: number;
  /** Each as Settings › Background lists it: "Clipboard history: on". */
  lines: string[];
};

/** The scheduler's jobs that are the person's timers. */
const TIMER_KINDS: ReadonlySet<string> = new Set([
  'timer',
  'pomodoro-focus',
  'pomodoro-break',
]);

/** What the launcher is doing, in words, from what it says of itself. */
export function activityOf({
  clipboard,
  timers,
}: {
  clipboard: ClipboardState;
  timers: number;
}): LauncherActivity {
  const lines: string[] = [];
  if (clipboard === 'on') lines.push('Clipboard history: on');
  if (clipboard === 'paused') lines.push('Clipboard history: paused');
  if (timers === 1) lines.push('1 timer running');
  if (timers > 1) lines.push(`${timers} timers running`);
  return { clipboardHistory: clipboard, timers, lines };
}

/** The menu's line for tool jobs under way: "Background: 2 Jobs"; null
 *  with none, as there is nothing to show then. */
export function jobsLine(count: number): string | null {
  if (count <= 0) return null;
  return count === 1 ? 'Background: 1 Job' : `Background: ${count} Jobs`;
}

/** "Name: 40%", or the name alone while the size isn't known. */
const progressLine = (name: string, percent: number | null) =>
  percent === null ? name : `${name}: ${Math.floor(percent)}%`;

/** A language's name in English, from its code; the code if it has none. */
function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** What an engine download is called, by its key: an engine's id, or an
 *  engine's id and a language's code ("whisper-small/fr"). Null for one
 *  that isn't known, which isn't listed. */
function engineDownloadName(key: string): string | null {
  const [id, code] = key.split('/');
  const engine = ENGINES.find((one) => one.id === id);
  if (!engine) return null;
  return code ? `${engine.name}, ${languageName(code)}` : engine.name;
}

/**
 * The menu's lines for toolkit and engine downloads under way, one each:
 * "Media Toolkit: 40%", "Whisper Small: 12%", "Media Toolkit: checking".
 * One that failed isn't under way, so isn't listed.
 */
export function downloadLines({
  toolkits,
  engines,
}: {
  toolkits: readonly ToolkitStatus[];
  engines: Readonly<Record<string, EngineDownload>>;
}): string[] {
  const lines: string[] = [];
  for (const kit of toolkits) {
    const name = `${kit.name} Toolkit`;
    const { install } = kit;
    if (install.state === 'downloading') {
      const { received, total } = install;
      lines.push(progressLine(name, total ? (received / total) * 100 : null));
    } else if (install.state !== 'idle' && install.state !== 'error') {
      lines.push(`${name}: checking`);
    }
  }
  for (const [key, download] of Object.entries(engines)) {
    const name = engineDownloadName(key);
    if (!name || download.state === 'error') continue;
    lines.push(
      download.state === 'checking'
        ? `${name}: checking`
        : progressLine(name, downloadPercent(download)),
    );
  }
  return lines;
}

export interface LauncherLifeDeps {
  service: Pick<
    LauncherService,
    'start' | 'screenJoined' | 'stop' | 'lastWrites' | 'store' | 'menu'
  > & {
    /** Whether clipboard history is recording, paused, or neither. */
    clipboardState(): ClipboardState;
  };
  /** Tool jobs queued or running, whoever started them. */
  jobs: () => number;
  /** The toolkits, with how their installs are going. */
  toolkits: () => readonly ToolkitStatus[];
  /** Engine downloads under way or failed, by key. */
  engineDownloads: () => Readonly<Record<string, EngineDownload>>;
}

export class LauncherLife {
  readonly #deps: LauncherLifeDeps;
  #started = false;
  #stopped = false;

  constructor(deps: LauncherLifeDeps) {
    this.#deps = deps;
  }

  /**
   * Starts the service, once: turned on, if it is, with its clipboard
   * watcher, its waits and its scripts' folder. It needs no face for that;
   * one that comes later reaches it through its methods. Never after the
   * core has stopped, so nothing it starts outlives the shutdown.
   */
  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#deps.service.start();
  }

  /**
   * A screen has joined, in place of any before. The service starts with
   * the first, where it doesn't start with the core; a screen that joins
   * later is told what the first was. Nothing once the core has stopped.
   */
  screenJoined(): void {
    if (this.#stopped) return;
    if (!this.#started) this.start();
    else this.#deps.service.screenJoined();
  }

  /**
   * The core is stopping: the watcher, the waits, every script and what it
   * started stop, the database is let go of, and then what the launcher
   * learnt is written, so nothing stopping changes is lost. Once; the
   * writing happens even if stopping fails.
   */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    const { service } = this.#deps;
    try {
      service.stop();
    } finally {
      service.store.flush();
    }
  }

  /** What the service may still be writing once stopped. */
  lastWrites(): LastWrites {
    return this.#deps.service.lastWrites();
  }

  /** Writes what the launcher learnt since it stopped, as what ended with
   *  the core may have changed it. */
  flush(): void {
    this.#deps.service.store.flush();
  }

  /** What the launcher is doing on its own now. */
  activity(): LauncherActivity {
    const { service } = this.#deps;
    const timers = service.store
      .jobs()
      .filter(({ kind }) => TIMER_KINDS.has(kind)).length;
    return activityOf({ clipboard: service.clipboardState(), timers });
  }

  /** The menu bar item's menu, with what the core is doing in the
   *  background: its jobs, and downloads of toolkits and engines. */
  menu(hotkey: string | null): LauncherMenu {
    const deps = this.#deps;
    const jobs = deps.jobs();
    return {
      ...deps.service.menu(hotkey),
      background: {
        jobs,
        jobsLine: jobsLine(jobs),
        downloads: downloadLines({
          toolkits: deps.toolkits(),
          engines: deps.engineDownloads(),
        }),
      },
    };
  }
}
