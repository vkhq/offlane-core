// SPDX-License-Identifier: GPL-3.0-or-later
// Taking a capture: an area the person drags out, a window they click, the
// screen the pointer is on, or the area picked last, again. The Mac helper
// dims the screen for the person to pick, and takes the picture through
// ScreenCaptureKit at the display's own sharpness, leaving out Offlane's
// own windows and the pointer. Between picking and taking, the chosen delay
// is waited, so a menu can be opened first. One capture at a time; the
// rest are refused until it is done.
//
// Each picture goes into the capture folder (./store.ts) under its id, and
// is told to those that follow captures without its path. Whatever stops a
// capture part way (Esc, Cancel, the caller going, the helper failing, the
// core stopping) leaves nothing behind: the file being written is deleted,
// and one a core that stopped didn't get to is swept at the next start.
// Captures nobody saved are deleted after seven days. A scrolling capture
// (./scrolling.ts) is taken the same way, from an area picked, and holds
// the same one place while it runs.
//
// No Electron import: the helper, the permission and the clock are passed
// in, so tests run under plain Node.
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  type Area,
  type Capture,
  CAPTURE_SWEEP_MS,
  CAPTURE_WORDS,
  type CaptureOptions,
  type CaptureRecord,
  type CaptureTaken,
  type CaptureTarget,
  captureFileName,
  captureOf,
  captureOptionsOf,
  checkArea,
} from '../../shared/capture/types';
import type { CaptureShot, HelperRequests } from '../../shared/helper/protocol';
import type { ScrollProgress, ScrollStop } from '../../shared/capture/scroll';
import type { HelperRun } from '../helper/run';
import { ScrollFailed, ScrollSession, type ScrollingDeps } from './scrolling';
import type { CaptureStore } from './store';

/** Why a capture wasn't taken, in words for the person. */
export class CaptureError extends Error {
  constructor(readonly reason: keyof typeof CAPTURE_WORDS) {
    super(CAPTURE_WORDS[reason]);
    this.name = 'CaptureError';
  }
}

export interface CapturesDeps {
  store: Pick<
    CaptureStore,
    | 'folder'
    | 'list'
    | 'get'
    | 'add'
    | 'remove'
    | 'lastArea'
    | 'setLastArea'
    | 'options'
    | 'setOptions'
    | 'sweep'
    | 'namedPathOf'
  >;
  /** The Mac helper's capture commands. */
  helper: HelperRun;
  /** Whether macOS lets Offlane read the screen. */
  screenRecording: () => boolean;
  /** Asks macOS for Screen Recording; the person answers in System
   *  Settings, so a capture asked for now is still refused. */
  askScreenRecording: () => Promise<void>;
  /** Bundle ids whose windows are never in a capture: Offlane's own. */
  leaveOut: readonly string[];
  /** Told of each capture as it is kept. */
  onTaken?: (capture: Capture) => void;
  /** Told of the captures deleted, by id: by the person, or as old. */
  onGone?: (ids: string[]) => void;
  now?: () => number;
  /** Waits `ms`, ending early, rejected, if `signal` is aborted. */
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** The helper's scrolling capture, and how its pictures are read and
   *  drawn; without it, none can be taken. */
  scrolling?: Omit<ScrollingDeps, 'onProgress'>;
  /** Told as a scrolling capture grows. */
  onScrolling?: (progress: ScrollProgress) => void;
}

/** How a capture is taken: a delay and a shadow in place of the person's
 *  choices, and a signal that cancels it. */
export interface TakeOptions {
  delay?: number;
  shadow?: boolean;
  signal?: AbortSignal;
  /** Told where a scrolling capture stopped before the person finished
   *  it, keeping what it had. */
  onStopped?: (why: ScrollStop) => void;
}

/** The longest delay asked for by a caller, in seconds. */
export const MAX_DELAY = 60;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Cancelled'));
    const done = () => {
      signal.removeEventListener('abort', stop);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(new Error('Cancelled'));
    };
    signal.addEventListener('abort', stop, { once: true });
  });

export class Captures {
  /** The capture under way: one at a time, and Cancel ends it. */
  private running: AbortController | null = null;
  /** Files being written now, which a sweep leaves alone. */
  private readonly writing = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  /** The scrolling capture under way, if any. */
  private scroll: ScrollSession | null = null;

  constructor(private readonly deps: CapturesDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Sweeps now and every few hours, until `stop`. */
  start(): void {
    this.sweep().catch((error) =>
      console.error('[capture] Old captures remain:', error),
    );
    this.timer ??= setInterval(() => {
      this.sweep().catch((error) =>
        console.error('[capture] Old captures remain:', error),
      );
    }, CAPTURE_SWEEP_MS);
    this.timer.unref();
  }

  /** Stops sweeping and ends the capture under way. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.cancel();
  }

  /** Deletes captures kept seven days, and leftovers. */
  async sweep(): Promise<string[]> {
    const gone = await this.deps.store.sweep(this.now(), this.writing);
    if (gone.length > 0) this.tellGone(gone);
    return gone;
  }

  private tellGone(ids: string[]): void {
    try {
      this.deps.onGone?.(ids);
    } catch {
      // A listener's mistake doesn't undo the deletion.
    }
  }

  /** Whether a capture is being taken. */
  get busy(): boolean {
    return this.running !== null;
  }

  /** Ends the capture under way, if any: nothing is kept of it. */
  cancel(): boolean {
    if (!this.running) return false;
    this.running.abort();
    return true;
  }

  /** Finishes the scrolling capture under way, keeping what it has;
   *  false where there is none. */
  finish(): boolean {
    if (!this.scroll) return false;
    this.scroll.finish();
    return true;
  }

  /** A small copy of the scrolling capture under way, as it is so far. */
  preview(width: number) {
    return this.scroll?.preview(width) ?? Promise.resolve(null);
  }

  async list(): Promise<Capture[]> {
    return (await this.deps.store.list()).map(captureOf);
  }

  async remove(id: string): Promise<void> {
    if (!(await this.deps.store.remove(id))) throw new CaptureError('gone');
    this.tellGone([id]);
  }

  /** Where a capture's picture is, under the name it leaves Offlane's
   *  folder by, for the parts of the core that send it on and the app's
   *  own process; never for a page. Null for one that isn't kept. */
  namedPathOf(id: string): Promise<string | null> {
    return this.deps.store.namedPathOf(id);
  }

  /** Every capture's picture, by those names, newest first: recordings
   *  aren't pictures, so Screenshot Finder never lists them. */
  async namedPaths(): Promise<string[]> {
    const paths = await Promise.all(
      (await this.deps.store.list())
        .filter(({ kind }) => kind === 'picture')
        .map(({ id }) => this.deps.store.namedPathOf(id)),
    );
    return paths.filter((one): one is string => one !== null);
  }

  options(): Promise<CaptureOptions> {
    return this.deps.store.options();
  }

  async setOptions(change: Partial<CaptureOptions>): Promise<CaptureOptions> {
    const now = await this.deps.store.options();
    return this.deps.store.setOptions(captureOptionsOf({ ...now, ...change }));
  }

  /**
   * Takes a capture of `target`. Resolves with it once kept, or with null
   * where the person pressed Esc or it was cancelled; rejects with a
   * CaptureError where it can't be taken: no Screen Recording (which is
   * then asked for), another under way, no area picked before, or the
   * helper failing.
   */
  async take(
    target: CaptureTarget,
    options: TakeOptions = {},
  ): Promise<Capture | null> {
    if (this.running) throw new CaptureError('busy');
    if (target === 'scrolling' && !this.deps.scrolling) {
      throw new CaptureError('failed');
    }
    if (!this.deps.screenRecording()) {
      await this.deps.askScreenRecording().catch(() => undefined);
      throw new CaptureError('allow');
    }
    const controller = new AbortController();
    this.running = controller;
    const { signal } = controller;
    const outer = options.signal;
    const cancel = () => controller.abort();
    if (outer?.aborted) controller.abort();
    outer?.addEventListener('abort', cancel, { once: true });
    try {
      return await this.taking(target, options, signal);
    } finally {
      outer?.removeEventListener('abort', cancel);
      if (this.running === controller) this.running = null;
    }
  }

  private async taking(
    target: CaptureTarget,
    options: TakeOptions,
    signal: AbortSignal,
  ): Promise<Capture | null> {
    const chosen = await this.deps.store.options();
    const delay = Math.min(
      MAX_DELAY,
      Math.max(0, Math.round(options.delay ?? chosen.delay)),
    );
    const shadow = options.shadow ?? chosen.shadow;
    const leaveOut = [...this.deps.leaveOut];

    // What to take, picked by the person where it is theirs to pick.
    let shot: CaptureShot;
    let area: Area | null = null;
    if (target === 'screen') {
      shot = { kind: 'screen' };
    } else if (target === 'last-area') {
      area = checkArea(await this.deps.store.lastArea());
      if (!area) throw new CaptureError('noArea');
      shot = { kind: 'area', ...area };
    } else {
      const answer = await this.ask(
        'capture-pick',
        { mode: target === 'window' ? 'window' : 'area', leaveOut },
        signal,
      );
      if (answer === null || answer.picked === null) return null;
      const { picked } = answer;
      if (picked.kind === 'window') {
        shot = { kind: 'window', window: picked.window, shadow };
      } else {
        area = { display: picked.display, rect: picked.rect };
        shot = { kind: 'area', ...area };
      }
    }
    if (signal.aborted) return null;
    // An area is kept as soon as it is picked, so Last Area Again finds it
    // even if this capture is then cancelled.
    if (area && target === 'area') await this.deps.store.setLastArea(area);

    if (delay > 0) {
      try {
        await (this.deps.wait ?? sleep)(delay * 1000, signal);
      } catch {
        return null;
      }
    }
    if (signal.aborted) return null;

    const id = randomUUID();
    const file = captureFileName(id);
    const out = path.join(await this.deps.store.folder(), file);
    if (target === 'scrolling' && area) {
      return this.scrolling(area, id, out, leaveOut, signal, options);
    }
    this.writing.add(file);
    try {
      const taken = await this.ask(
        'capture-take',
        { target: shot, out, leaveOut },
        signal,
      );
      if (taken === null) {
        await rm(out, { force: true });
        return null;
      }
      // What was shot, not what was asked: the helper may give back a
      // window where an area was asked for, and the picture is of that.
      return await this.keep(id, taken, shot.kind);
    } catch (error) {
      await rm(out, { force: true });
      throw error;
    } finally {
      this.writing.delete(file);
    }
  }

  /** Keeps a picture already written, and what it was taken of, and tells
   *  of it. */
  private async keep(
    id: string,
    taken: { width: number; height: number; scale: number; app: string | null },
    of: CaptureTaken,
  ): Promise<Capture> {
    const record: CaptureRecord = {
      id,
      kind: 'picture',
      width: taken.width,
      height: taken.height,
      scale: taken.scale,
      ...(taken.app !== null && { app: taken.app }),
      taken: of,
      at: this.now(),
      file: captureFileName(id),
    };
    await this.deps.store.add(record);
    const capture = captureOf(record);
    try {
      this.deps.onTaken?.(capture);
    } catch {
      // A listener's mistake doesn't undo the capture.
    }
    return capture;
  }

  /** A scrolling capture of `area`, its pictures in a folder of its own
   *  beside the captures, which goes once it ends. */
  private async scrolling(
    area: Area,
    id: string,
    out: string,
    leaveOut: string[],
    signal: AbortSignal,
    options: TakeOptions,
  ): Promise<Capture | null> {
    const file = captureFileName(id);
    const work = `scrolling-${id}`;
    const folder = path.join(path.dirname(out), work);
    this.writing.add(file);
    this.writing.add(work);
    const session = new ScrollSession(
      {
        ...this.deps.scrolling!,
        onProgress: (progress) => this.deps.onScrolling?.(progress),
      },
      area,
      folder,
      leaveOut,
    );
    this.scroll = session;
    try {
      await mkdir(folder, { mode: 0o700 });
      const made = await session.run(out, signal);
      if (!made || signal.aborted) {
        await rm(out, { force: true });
        return null;
      }
      const capture = await this.keep(id, made, 'area');
      if (made.stopped) {
        try {
          options.onStopped?.(made.stopped);
        } catch {
          // The caller's own mistake; the capture is kept.
        }
      }
      return capture;
    } catch (error) {
      await rm(out, { force: true });
      if (error instanceof ScrollFailed) {
        if (error.code === 'not-enabled') throw new CaptureError('allow');
        if (error.code === 'unsupported-os') throw new CaptureError('tooOld');
      } else if (!(error instanceof CaptureError)) {
        // Drawing or keeping it failed: said plainly, as its own words may
        // hold a path.
        console.warn('[capture] A scrolling capture couldn’t be kept:', error);
      }
      throw error instanceof CaptureError ? error : new CaptureError('failed');
    } finally {
      if (this.scroll === session) this.scroll = null;
      await rm(folder, { recursive: true, force: true });
      this.writing.delete(file);
      this.writing.delete(work);
    }
  }

  /** Asks the helper; null where the capture was cancelled meanwhile. */
  private async ask<C extends 'capture-pick' | 'capture-take'>(
    command: C,
    request: HelperRequests[C],
    signal: AbortSignal,
  ) {
    try {
      return await this.deps.helper(command, request, { signal });
    } catch (error) {
      if (signal.aborted) return null;
      const code = (error as { code?: unknown }).code;
      if (code === 'cancelled') return null;
      throw new CaptureError(code === 'unsupported-os' ? 'tooOld' : 'failed');
    }
  }
}
