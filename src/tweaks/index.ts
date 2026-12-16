// SPDX-License-Identifier: GPL-3.0-or-later
// Tweaks: the one owner of which tweaks are on, their settings, and which
// are running. Each tweak is a module of its own (src/tweaks/<name>.ts) with
// `start` and `stop`; this starts those that are on once the core is up,
// starts or stops one as the person turns it on or off, and stops them all,
// last started first, as the core quits.
//
// A tweak runs only with everything it needs from macOS. Missing something,
// it stays on but doesn't start, and its row says what it is missing; it is
// started once macOS allows it, which is looked at again each time the list
// is asked for. macOS is asked for a permission only as the person turns a
// tweak on, never at start. A tweak that throws as it starts, or says it
// stopped working, is stopped and turned off, its row says so, and the
// others carry on.
//
// The switches that changed the Mac before Tweaks existed are tweaks too,
// but each stays with the feature that had it: that feature keeps whether
// it is on and runs itself, and this only lists it and changes it through
// that feature, so there is still one owner of each.
//
// No Electron import: what reads macOS's permissions is passed in, so unit
// tests run it with fakes.
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import type { FormValues } from '../../shared/launcher/views';
import {
  changeOptions,
  type KeptTweak,
  missingNeeds,
  optionsOf,
  readTweakFile,
  tooOld,
  tweakFile,
} from '../../shared/tweaks/decide';
import type {
  NeedState,
  TweakChange,
  TweakId,
  TweakNeed,
  TweakRow,
  TweakSpec,
} from '../../shared/tweaks/types';
import { writeJsonAtomic } from '../files';
import type { InputMonitor } from '../input/monitor';
import { type Opened, openKeptSync } from '../storage/kept';
import { Watchers } from '../storage/watchers';

/** What a running tweak is given. */
export interface TweakContext {
  /** Its settings as they are now. */
  options(): FormValues;
  /** It stopped working by itself: it is stopped and turned off, and the
   *  pane says so. Ignored once it has been stopped. */
  failed(error: unknown): void;
  /** The one input monitor, for tweaks that watch keys; null where this
   *  core has none. */
  input: Pick<InputMonitor, 'set' | 'remove'> | null;
}

/** A tweak whose on and off this keeps, and which this starts and stops. */
export interface OwnTweak {
  spec: TweakSpec;
  start(ctx: TweakContext): void | Promise<void>;
  /** Stops it, leaving nothing behind that it set up. */
  stop(): void | Promise<void>;
}

/** A switch from before Tweaks: its feature keeps it and runs itself. */
export interface FeatureTweak {
  spec: TweakSpec;
  kept: {
    read(): { on: boolean; options: FormValues };
    /** Turns it on or off with these settings; throws, with nothing
     *  changed, where the feature can't. */
    write(on: boolean, options: FormValues): void | Promise<void>;
  };
}

export type TweakModule = OwnTweak | FeatureTweak;

const isFeature = (module: TweakModule): module is FeatureTweak =>
  'kept' in module;

export interface TweaksDeps {
  /** Where on and off are kept: userData/tweaks.json. */
  file: string;
  /** Whether macOS allows one now, read without asking. */
  need: (need: TweakNeed) => NeedState;
  /** Has macOS ask the person for one, the first time; after that, it may
   *  only be changed in System Settings, which the pane opens. */
  ask?: (need: TweakNeed) => void | Promise<void>;
  /** This Mac's macOS, as "14.4", or null where it can't be read. */
  macos: () => string | null;
  input?: TweakContext['input'];
  /** The list has changed: a pane showing it asks again. */
  changed?: () => void;
  log?: (message: string) => void;
}

/** What a tweak's row says once it stopped working and was turned off. The
 *  error itself is logged, never shown: it may hold a path. */
export const STOPPED_WORKING = 'It stopped working, so it was turned off.';

export class Tweaks {
  private readonly modules = new Map<TweakId, TweakModule>();
  private kept: Map<TweakId, KeptTweak> | null = null;
  /** Set when the file is to be left as it is: it is never written. */
  private held = false;
  /** How the file was found when it was read. */
  private foundAs: Opened['state'] = 'missing';
  /** Told when what is kept changes. */
  private readonly watchers = new Watchers();
  /** Those running, in the order they started, each with which start it
   *  was, so a failure from an earlier one is ignored. */
  private readonly running = new Map<TweakId, number>();
  private readonly errors = new Map<TweakId, string>();
  private starts = 0;
  private started = false;
  private stopped = false;
  /** Each change waits for the one before, so two never interleave. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: TweaksDeps) {}

  private log(message: string): void {
    (this.deps.log ?? console.warn)(`[tweaks] ${message}`);
  }

  private changed(): void {
    try {
      this.deps.changed?.();
    } catch (error) {
      this.log(`Telling of a change failed: ${describe(error)}`);
    }
  }

  private serial<T>(work: () => Promise<T> | T): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => {});
    return next;
  }

  /** Adds a tweak. One that is on starts at once if the core is up. */
  add(module: TweakModule): void {
    const { id } = module.spec;
    if (this.modules.has(id)) throw new Error(`Tweak ${id} was added twice`);
    this.modules.set(id, module);
    if (this.started && !isFeature(module)) {
      this.serial(() => this.startIfOn(module)).catch((error: unknown) =>
        this.log(`${id} couldn’t start: ${describe(error)}`),
      );
    }
  }

  /** The core is up: every tweak that is on starts, in the order added. */
  start(): Promise<void> {
    return this.serial(async () => {
      if (this.started || this.stopped) return;
      this.started = true;
      for (const module of this.modules.values()) {
        if (!isFeature(module)) await this.startIfOn(module);
      }
    });
  }

  /** The core is quitting: every tweak running stops, the last started
   *  first, and none starts again. */
  stop(): Promise<void> {
    return this.serial(async () => {
      this.stopped = true;
      for (const id of [...this.running.keys()].reverse()) {
        await this.halt(id);
      }
    });
  }

  /**
   * Settings reset: every tweak this keeps stops and is off, and its file is
   * deleted, so nothing of what was on is left. The switches from before
   * Tweaks are reset with their features.
   */
  reset(): Promise<void> {
    return this.serial(async () => {
      for (const id of [...this.running.keys()].reverse()) {
        await this.halt(id);
      }
      this.errors.clear();
      for (const file of [this.deps.file, `${this.deps.file}.tmp`]) {
        rmSync(file, { force: true });
      }
      this.kept = new Map();
      this.watchers.tell();
      this.changed();
    });
  }

  /** How tweaks.json was found when it was read. */
  found(): Opened['state'] {
    this.load();
    return this.foundAs;
  }

  /** Calls `listener` each time what is kept changes; gives what stops it. */
  watch(listener: () => void): () => void {
    return this.watchers.add(listener);
  }

  /** Whether each tweak this keeps is on, and its settings, as kept: those
   *  never turned on or off aren't named. */
  saved(): Record<string, KeptTweak> {
    const kept = this.load();
    return Object.fromEntries(
      [...this.modules.values()]
        .filter((module) => !isFeature(module) && kept.has(module.spec.id))
        .map(({ spec }) => {
          const { on, options } = kept.get(spec.id)!;
          return [spec.id, { on, options: optionsOf(spec, options) }];
        }),
    );
  }

  /** What a tweak's entry read from elsewhere, and so untrusted, comes to
   *  here: null for one this keeps no such tweak of, or that isn't sound. */
  checked(id: string, entry: unknown): KeptTweak | null {
    const module = this.modules.get(id as TweakId);
    if (!module || isFeature(module)) return null;
    const read = readTweakFile({ v: 1, tweaks: { [id]: entry } }).get(
      id as TweakId,
    );
    return read
      ? { on: read.on, options: optionsOf(module.spec, read.options) }
      : null;
  }

  /**
   * Takes in tweaks from the Offlane folder, each checked. macOS is never
   * asked for anything: one that is on and lacks what it needs waits, and
   * its row says what that is. One too new for this Mac's macOS stays off.
   */
  takeIn(entries: Readonly<Record<string, unknown>>): Promise<void> {
    return this.serial(async () => {
      for (const [id, entry] of Object.entries(entries)) {
        const read = this.checked(id, entry);
        const module = this.modules.get(id as TweakId);
        if (!read || !module || isFeature(module)) continue;
        const on = read.on && !tooOld(module.spec, this.deps.macos());
        const was = this.load().get(module.spec.id);
        const same =
          was?.on === on &&
          JSON.stringify(optionsOf(module.spec, was.options)) ===
            JSON.stringify(read.options);
        if (same) continue;
        try {
          this.save(module.spec.id, { on, options: read.options });
        } catch {
          continue;
        }
        this.errors.delete(module.spec.id);
        // New settings take effect as it starts again.
        await this.halt(module.spec.id);
        if (on) await this.startIfOn(module);
      }
      this.changed();
    });
  }

  /** Whether a tweak is doing its work now. */
  isRunning(id: TweakId): boolean {
    return this.running.has(id);
  }

  /**
   * Starts those on that now have what they need, and stops those running
   * that no longer do: after the person may have changed a permission.
   */
  sync(): Promise<void> {
    return this.serial(() => this.syncNow());
  }

  /** Every tweak as it is now, after looking at macOS's permissions again. */
  list(): Promise<TweakRow[]> {
    return this.serial(async () => {
      await this.syncNow();
      return [...this.modules.keys()].map((id) => this.row(id));
    });
  }

  /**
   * Turns a tweak on or off, with any of its settings changed. Refused, with
   * nothing changed, for a tweak this Mac doesn't have, one its macOS is
   * too old for, or settings it can't take. Turned on, macOS is asked for
   * what it is missing; it starts once it has it.
   */
  set(change: TweakChange): Promise<TweakRow> {
    return this.serial(async () => {
      const module = this.modules.get(change.id);
      if (!module) throw new Error('That tweak isn’t on this Mac.');
      const { spec } = module;
      const old = change.on ? tooOld(spec, this.deps.macos()) : undefined;
      if (old) throw new Error(old);
      if (isFeature(module)) await this.setFeature(module, change);
      else await this.setOwn(module, change);
      this.changed();
      return this.row(spec.id);
    });
  }

  private async setFeature(module: FeatureTweak, change: TweakChange) {
    const { spec, kept } = module;
    const now = optionsOf(spec, kept.read().options);
    const options = change.options
      ? changeOptions(spec, now, change.options)
      : now;
    // Its feature asks macOS for what it needs as it is turned on.
    await kept.write(change.on, options);
    this.errors.delete(spec.id);
  }

  private async setOwn(module: OwnTweak, change: TweakChange) {
    const { id } = module.spec;
    const kept = this.load();
    const was = kept.get(id);
    const now = optionsOf(module.spec, was?.options);
    const options = change.options
      ? changeOptions(module.spec, now, change.options)
      : now;
    // Kept first: a change that can't be written is refused whole.
    this.save(id, { on: change.on, options });
    this.errors.delete(id);
    if (!change.on) {
      await this.halt(id);
      return;
    }
    await this.askFor(module.spec);
    if (!this.started || this.stopped) return;
    // New settings take effect as it starts again.
    const optionsChanged = JSON.stringify(now) !== JSON.stringify(options);
    if (this.running.has(id) && optionsChanged) await this.halt(id);
    await this.startIfOn(module);
  }

  /** Has macOS ask for what a tweak being turned on is missing. */
  private async askFor(spec: TweakSpec): Promise<void> {
    for (const need of missingNeeds(spec.needs, this.deps.need)) {
      try {
        await this.deps.ask?.(need);
      } catch (error) {
        this.log(`${need} couldn’t be asked for: ${describe(error)}`);
      }
    }
  }

  private async syncNow(): Promise<void> {
    if (!this.started || this.stopped) return;
    let moved = false;
    for (const module of this.modules.values()) {
      if (isFeature(module)) continue;
      const { id, needs } = module.spec;
      if (this.running.has(id)) {
        if (missingNeeds(needs, this.deps.need).length === 0) continue;
        // A permission taken away: it waits, still on, until it is back.
        await this.halt(id);
        moved = true;
      } else if (await this.startIfOn(module)) moved = true;
    }
    if (moved) this.changed();
  }

  /** Starts a tweak if it is on, not running, and has what it needs;
   *  whether it started. */
  private async startIfOn(module: OwnTweak): Promise<boolean> {
    const { id, needs } = module.spec;
    if (!this.started || this.stopped || this.running.has(id)) return false;
    if (!this.load().get(id)?.on || this.errors.has(id)) return false;
    if (tooOld(module.spec, this.deps.macos())) return false;
    if (missingNeeds(needs, this.deps.need).length > 0) return false;
    const start = ++this.starts;
    const ctx: TweakContext = {
      options: () => optionsOf(module.spec, this.load().get(id)?.options),
      failed: (error) => this.failed(id, start, error),
      input: this.deps.input ?? null,
    };
    this.running.set(id, start);
    try {
      await module.start(ctx);
      return true;
    } catch (error) {
      this.log(`${id} couldn’t start: ${describe(error)}`);
      await this.turnOff(id);
      this.changed();
      return false;
    }
  }

  /** A running tweak said it stopped working. */
  private failed(id: TweakId, start: number, error: unknown): void {
    if (this.running.get(id) !== start) return;
    this.log(`${id} stopped working: ${describe(error)}`);
    this.serial(async () => {
      if (this.running.get(id) !== start) return;
      await this.turnOff(id);
      this.changed();
    }).catch((failure: unknown) =>
      this.log(`${id} couldn’t be turned off: ${describe(failure)}`),
    );
  }

  /** Stops a tweak that failed, and keeps it off, saying why. */
  private async turnOff(id: TweakId): Promise<void> {
    await this.halt(id);
    this.errors.set(id, STOPPED_WORKING);
    const was = this.load().get(id);
    try {
      this.save(id, { on: false, options: was?.options ?? {} });
    } catch (error) {
      // Kept on in the file, it is tried again at the next start.
      this.log(`${id} couldn’t be kept off: ${describe(error)}`);
    }
  }

  /** Stops a tweak if it is running. One whose stop throws is let go of
   *  all the same: nothing more is asked of it. */
  private async halt(id: TweakId): Promise<void> {
    if (!this.running.delete(id)) return;
    const module = this.modules.get(id);
    if (!module || isFeature(module)) return;
    try {
      await module.stop();
    } catch (error) {
      this.log(`${id} couldn’t stop: ${describe(error)}`);
    }
  }

  private row(id: TweakId): TweakRow {
    const module = this.modules.get(id);
    if (!module) throw new Error('That tweak isn’t on this Mac.');
    const { spec } = module;
    const missing = missingNeeds(spec.needs, this.deps.need);
    let on: boolean;
    let values: FormValues;
    let running: boolean;
    if (isFeature(module)) {
      const now = module.kept.read();
      on = now.on;
      values = optionsOf(spec, now.options);
      // Its feature runs it, and checks for itself what it needs.
      running = on && missing.length === 0;
    } else {
      const kept = this.load().get(id);
      on = kept?.on ?? false;
      values = optionsOf(spec, kept?.options);
      running = this.running.has(id);
    }
    const error = this.errors.get(id) ?? tooOld(spec, this.deps.macos());
    return {
      ...spec,
      needs: [...spec.needs],
      on,
      running,
      missing,
      values,
      ...(error && { error }),
    };
  }

  /** What is kept, read once. */
  private load(): Map<TweakId, KeptTweak> {
    if (this.kept) return this.kept;
    // A file in a newer form is left as it is, and nothing is written over
    // it; one that can't be read is set aside. Either way every tweak is
    // off.
    const opened = openKeptSync(this.deps.file, { marker: 'v' });
    this.foundAs = opened.state;
    if (opened.state === 'held') this.held = true;
    if (opened.state === 'setAside') {
      this.log('The tweaks file couldn’t be read, so every tweak is off');
    }
    this.kept = readTweakFile(opened.state === 'read' ? opened.value : null);
    return this.kept;
  }

  /** Keeps one tweak as given, on disk first: refused whole if it can't be
   *  written. */
  private save(id: TweakId, entry: KeptTweak): void {
    const next = new Map(this.load());
    next.set(id, entry);
    // Kept for this run only, while the file is one to leave as it is.
    if (this.held) {
      this.kept = next;
      this.watchers.tell();
      return;
    }
    try {
      mkdirSync(path.dirname(this.deps.file), { recursive: true });
      writeJsonAtomic(this.deps.file, tweakFile(next));
    } catch (error) {
      this.log(`The tweaks file couldn’t be written: ${describe(error)}`);
      throw new Error('Your tweaks couldn’t be saved.');
    }
    this.kept = next;
    this.watchers.tell();
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
