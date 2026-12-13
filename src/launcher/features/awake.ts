// SPDX-License-Identifier: GPL-3.0-or-later
// Keeps the Mac awake for as long as the person asked: until they stop it,
// for a time, or while an app runs. macOS's own `caffeinate` holds the Mac
// awake for exactly as long as it runs, so this only starts one and ends
// it: there is nothing to undo, and nothing kept. One at a time; a new one
// takes the place of the one before. No Electron import: what starts the
// program is passed in, so unit tests keep nothing awake.
import { spawn } from 'node:child_process';

/** Starts the program that keeps the Mac awake, with these arguments, and
 *  calls `ended` once it has gone, however it went. What it answers with
 *  ends it. */
export type Hold = (args: readonly string[], ended: () => void) => () => void;

/** A Hold that runs the program at `file`. */
export function holdWith(file: string): Hold {
  return (args, ended) => {
    const child = spawn(file, [...args], { stdio: 'ignore' });
    let gone = false;
    // However the core goes, what it started doesn't keep the Mac awake
    // after it.
    const atExit = () => child.kill();
    process.once('exit', atExit);
    const end = () => {
      if (gone) return;
      gone = true;
      process.off('exit', atExit);
      ended();
    };
    child.on('exit', end);
    // One that couldn't start has ended too.
    child.on('error', (error) => {
      console.error('[launcher] Staying awake failed:', error);
      end();
    });
    return () => {
      if (!gone) child.kill();
    };
  };
}

/** Displays on and the Mac awake, as the person would expect of it. */
const CAFFEINATE_FLAGS = '-di';

/** The Mac awake, but its displays may sleep as they would. */
const SCREEN_MAY_SLEEP = '-i';

/** What was asked: for a time, while an app runs, or neither; and whether
 *  the displays may sleep meanwhile (they are kept on unless so). */
export interface AwakeRequest {
  ms?: number;
  app?: { pid: number; name: string };
  screenOff?: boolean;
}

/** The one being held now. */
interface Held {
  /** When it ends by itself (ms); null if it doesn't. */
  until: number | null;
  app: string | null;
  stop: () => void;
}

export interface StayAwakeDeps {
  hold?: Hold;
  /** It has begun or ended: the menu bar says so. */
  changed?: () => void;
  now?: () => number;
}

export class StayAwake {
  private readonly hold: Hold;
  private held: Held | null = null;

  constructor(private readonly deps: StayAwakeDeps = {}) {
    this.hold = deps.hold ?? holdWith('/usr/bin/caffeinate');
  }

  /** Keeps the Mac awake as asked, in place of how it was being kept. */
  start({ ms, app, screenOff = false }: AwakeRequest): void {
    this.end();
    const args = [screenOff ? SCREEN_MAY_SLEEP : CAFFEINATE_FLAGS];
    if (ms !== undefined) args.push('-t', String(Math.round(ms / 1000)));
    if (app) args.push('-w', String(app.pid));
    const held: Held = {
      until: ms === undefined ? null : (this.deps.now ?? Date.now)() + ms,
      app: app?.name ?? null,
      stop: () => {},
    };
    this.held = held;
    held.stop = this.hold(args, () => {
      // Its time was up, or the app has quit: unless another has taken its
      // place meanwhile.
      if (this.held !== held) return;
      this.held = null;
      this.deps.changed?.();
    });
    this.deps.changed?.();
  }

  /** Lets the Mac sleep again; false if it wasn't being kept awake. */
  stop(): boolean {
    if (!this.end()) return false;
    this.deps.changed?.();
    return true;
  }

  private end(): boolean {
    const { held } = this;
    if (!held) return false;
    this.held = null;
    held.stop();
    return true;
  }

  /** How it is being kept awake; null if it isn't. */
  state(): { until: number | null; app: string | null } | null {
    return this.held && { until: this.held.until, app: this.held.app };
  }
}
