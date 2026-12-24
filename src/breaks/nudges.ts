// SPDX-License-Identifier: GPL-3.0-or-later
// Break nudges: a gentle note after a stretch of work the person chose, off
// until they turn it on. While on, the clock is looked at once a minute;
// the rules are pure, in shared/breaks/. A nudge due during a call or a
// recording is held back and looked at again a little later, so it never
// shows then. A call is any app using a microphone, which covers a screen
// shared in one. Time away from the Mac counts as a break: no key or
// pointer used for a few minutes, as when it is locked, or as long a gap
// between looks, as when it slept. The note's Later and Skip are each one
// click, and a face may send either as well.
//
// What the person chose is kept in `breaks.json` in the core's data folder,
// written only here. Nothing else is kept: the clock is only in memory, so
// stopping the core is a break like any other.
//
// No Electron import: the clock, the idle time, what holds a nudge back and
// the notification are passed in, so the tests run it with fakes.

import {
  BREAK_DEFAULTS,
  type BreakClock,
  type BreakHold,
  type BreakSettings,
  heldBack,
  later,
  lookAtClock,
  NO_STRETCH,
  NUDGE_BUTTONS,
  nudged,
  nudgeWords,
  readBreakSettings,
  skipped,
  TICK_MS,
} from '../../shared/breaks/breaks';
import { writeTextAtomic } from '../files';
import type { NoteWindow } from '../launcher/notify';
import { openKept } from '../storage/kept';
import { lastWrite } from '../storage/lastWrites';

/** The settings and the stretch so far, as a face is given them. */
export interface BreaksState {
  settings: BreakSettings;
  /** How long the stretch of work has gone on; null while away or off. */
  workingMs: number | null;
}

export interface BreakNudgesDeps {
  /** Where the settings are kept. */
  file: string;
  /** How long since the person last used a key or the pointer; null where
   *  that can't be known, which counts as at the Mac. */
  idleMs: () => number | null;
  /** Why a nudge must wait now, or null if it needn't. Looked at only as a
   *  nudge is due. */
  hold: () => Promise<BreakHold | null>;
  /** A notification with buttons. */
  make: (options: {
    title: string;
    body: string;
    buttons: readonly string[];
  }) => NoteWindow;
  now?: () => number;
  every?: (fn: () => void, ms: number) => { stop(): void };
  log?: (message: string) => void;
}

const defaultEvery = (fn: () => void, ms: number) => {
  const timer = setInterval(fn, ms);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
};

export class BreakNudges {
  private settings: BreakSettings = { ...BREAK_DEFAULTS };
  private clock: BreakClock = { ...NO_STRETCH };
  private timer: { stop(): void } | null = null;
  private loaded: Promise<void> | null = null;
  private writing: Promise<void> = Promise.resolve();
  /** A look at the clock under way, so two never overlap. */
  private looking = false;
  /** The nudge on screen, which can still be answered. */
  private shown: NoteWindow | null = null;
  private closed = false;
  /** Set when the file is to be left as it is: a newer Offlane's, or one
   *  the disk refused. What is chosen is then kept for this run only. */
  private held = false;
  private readonly now: () => number;
  private readonly every: NonNullable<BreakNudgesDeps['every']>;

  constructor(private readonly deps: BreakNudgesDeps) {
    this.now = deps.now ?? Date.now;
    this.every = deps.every ?? defaultEvery;
  }

  /** Reads the settings and, if nudges are on, starts the clock. */
  start(): Promise<void> {
    // A file that can't be read is set aside, and one to be left as it is
    // is never written: either way, what starts is the defaults.
    this.loaded ??= openKept(this.deps.file, { marker: 'v' }).then((opened) => {
      if (opened.state === 'held') this.held = true;
      if (opened.state !== 'read') return;
      try {
        this.settings = readBreakSettings(opened.value);
      } catch {
        this.settings = { ...BREAK_DEFAULTS };
      }
    });
    return this.loaded.then(() => this.run());
  }

  /** Starts or stops the clock to match the settings. */
  private run(): void {
    if (this.settings.on && !this.closed) {
      if (this.timer) return;
      // Turned on, or the core started: a stretch of work starts now.
      this.clock = lookAtClock(
        { ...NO_STRETCH },
        this.now(),
        this.deps.idleMs() ?? 0,
        this.settings,
      ).clock;
      this.timer = this.every(() => {
        this.look().catch((error: unknown) => {
          this.deps.log?.(`The clock couldn’t be looked at: ${String(error)}`);
        });
      }, TICK_MS);
      return;
    }
    this.timer?.stop();
    this.timer = null;
    this.clock = { ...NO_STRETCH };
  }

  async state(): Promise<BreaksState> {
    await this.start();
    const { since } = this.clock;
    return {
      settings: { ...this.settings },
      workingMs:
        this.settings.on && since !== null
          ? Math.max(0, this.now() - since)
          : null,
    };
  }

  /** Changes what the person chose. Turning nudges off stops the clock and
   *  forgets the stretch. */
  async set(change: Partial<Omit<BreakSettings, 'v'>>): Promise<BreaksState> {
    await this.start();
    const next: BreakSettings = { ...this.settings, ...change, v: 1 };
    const text = `${JSON.stringify(next)}\n`;
    const write = this.writing.then(() =>
      this.held ? undefined : writeTextAtomic(this.deps.file, text),
    );
    // The next write waits for this one whether or not it worked.
    this.writing = write.catch(() => {});
    await write;
    this.settings = next;
    this.run();
    return this.state();
  }

  /** Resolves once every change asked for is written, as the core quits. */
  written(): Promise<void> {
    return lastWrite(() => this.writing);
  }

  /** Looks at the clock now, and nudges if one is due and nothing holds it
   *  back. */
  async look(): Promise<void> {
    if (this.looking || this.closed || !this.settings.on) return;
    this.looking = true;
    try {
      const now = this.now();
      const looked = lookAtClock(
        this.clock,
        now,
        this.deps.idleMs() ?? 0,
        this.settings,
      );
      this.clock = looked.clock;
      if (!looked.due) return;
      // Asking what holds it back may take a moment: the answer counts only
      // if nothing else changed the clock meanwhile.
      const before = this.clock;
      let hold: BreakHold | null;
      try {
        hold = await this.deps.hold();
      } catch {
        // Not knowing whether there is a call is taken as there being one:
        // a nudge late is better than one in a call.
        hold = 'call';
      }
      if (this.clock !== before || this.closed || !this.settings.on) return;
      if (hold) {
        this.clock = heldBack(this.clock, this.now());
        return;
      }
      this.nudge(this.now() - (this.clock.since ?? now));
    } finally {
      this.looking = false;
    }
  }

  private nudge(workedMs: number): void {
    this.clock = nudged(this.clock, this.now(), this.settings);
    const note = this.deps.make({
      ...nudgeWords(workedMs),
      buttons: NUDGE_BUTTONS,
    });
    this.shown = note;
    const gone = () => {
      if (this.shown === note) this.shown = null;
    };
    note.on('action', ({ actionIndex }) => {
      if (this.shown !== note) return;
      gone();
      if (actionIndex === 0) this.later();
      if (actionIndex === 1) this.skip();
    });
    note.on('click', gone);
    note.on('close', gone);
    note.on('failed', (_event, error) => {
      gone();
      this.deps.log?.(`A nudge couldn’t be shown: ${error}`);
    });
    note.show();
  }

  /** Later: the same stretch goes on, with a nudge again after a while. */
  later(): void {
    if (!this.settings.on) return;
    this.shown = null;
    this.clock = later(this.clock, this.now(), this.settings);
  }

  /** Skip: no break this time; a new stretch starts now. */
  skip(): void {
    if (!this.settings.on) return;
    this.shown = null;
    this.clock = skipped(this.clock, this.now());
  }

  close(): void {
    this.closed = true;
    this.shown = null;
    this.timer?.stop();
    this.timer = null;
  }
}
