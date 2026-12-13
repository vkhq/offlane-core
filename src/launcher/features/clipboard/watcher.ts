// Looks at the clipboard while clipboard history is on, and keeps what is new.
// macOS counts its changes, which costs next to nothing to look at, so that is
// done four times a second and the rest only when it has changed. Where the
// count can't be had, the content is compared once a second, by its hash.
//
// Before anything is read, each time, the markers password managers put
// beside a password are looked for; a copy with one is never read. Nothing
// copied is ever logged.
//
// A copied link can be tidied: its tracking parameters are taken out and the
// link written back, once, with its hash noted so that the next look doesn't
// take it for a new copy.
//
// Clipboard expiry is told of each change the count shows, read or not, and
// asks here whether the clipboard still holds what was seen last.
//
// No Electron import: the clipboard, the thumbnail maker and the clock are
// passed in, so unit tests can load it.
import {
  classify,
  MAX_CLIP_TEXT,
  MAX_IMAGE_BYTES,
  COUNT_POLL_MS,
  PAUSE_MS,
  POLL_MS,
  SECRET_MARKERS,
} from '../../../../shared/launcher/clipboard';
import { tidyLink } from '../../../../shared/launcher/clipboard/tidyLink';
import type { Clock } from '../../scheduler';
import type { ClipHistory, CopiedImage } from './history';

/** The clipboard, as the watcher reads it. */
export interface ClipboardSource {
  /** Whether it holds data of this type: one of SECRET_MARKERS. */
  has(format: string): Promise<boolean>;
  readText(): Promise<string>;
  /** Its picture as PNG, if it holds one; 'too-big' for one over `max`
   *  bytes, which isn't read. */
  readImage(max: number): Promise<Buffer | 'too-big' | null>;
  /** How often it has changed; null where that can't be had. */
  changeCount?(): number | null;
}

export interface WatcherDeps {
  source: ClipboardSource;
  history: Pick<ClipHistory, 'mac' | 'addText' | 'addImage'>;
  /** A picture's size and its thumbnail; throws for what isn't one. */
  thumbnail: (png: Buffer) => Promise<Omit<CopiedImage, 'png'>>;
  /** The app in front, where what is new was copied. */
  frontApp?: () => { bundleId: string; name: string } | null;
  /** Whether what is copied in an app isn't to be kept. */
  excluded?: (bundleId: string) => boolean;
  /** Tidying copied links: whether it is on, and how the tidied link is put
   *  on the clipboard (false if it couldn't be). */
  tidy?: { on: () => boolean; write: (text: string) => Promise<boolean> };
  /** Clipboard expiry: told when a look finds the clipboard changed, by its
   *  count, whatever it holds, and when watching stops. */
  expiry?: { copied: () => void; stopped: () => void };
  /** Told the count each time it is looked at, so that what else needs to
   *  know when the clipboard changed doesn't look at it too. */
  counted?: (count: number | null) => void;
  clock?: Clock;
}

const realClock: Clock = {
  now: Date.now,
  wait: (ms, then) => {
    const timer = setTimeout(then, ms);
    return () => clearTimeout(timer);
  },
};

export class ClipboardWatcher {
  private readonly clock: Clock;
  /** Rises each time it starts or stops: a look begun before is dropped. */
  private session = 0;
  private running = false;
  private callOff: (() => void) | null = null;
  /** The hash of what was on the clipboard at the last look. */
  private last: string | null = null;
  /** The hash of a tidied link whose writing wasn't confirmed: should it
   *  be on the clipboard after all, it isn't a new copy. */
  private wrote: string | null = null;
  /** Rises when Offlane itself copies: a look begun before is dropped. */
  private copies = 0;
  /** The first look since it started, or since a pause: what is on the
   *  clipboard by then was copied while it wasn't to be kept. */
  private first = true;
  /** Offlane copied a picture back: macOS may hand it back in other bytes,
   *  so the next picture read is taken to be that one. */
  private ownImage = false;
  private pausedUntil = 0;
  /** The change count at the last look; null before the first. */
  private seen: number | null = null;
  /** Offlane is using the clipboard for a moment. */
  private held = false;
  /** The look under way, if any. */
  private looking: Promise<void> | null = null;

  constructor(private readonly deps: WatcherDeps) {
    this.clock = deps.clock ?? realClock;
  }

  /** Starts looking, if it isn't. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.session += 1;
    this.first = true;
    this.seen = null;
    this.next(0);
  }

  /** Stops at once: a look under way keeps nothing. */
  stop(): void {
    this.running = false;
    this.session += 1;
    this.callOff?.();
    this.callOff = null;
    this.pausedUntil = 0;
    this.deps.expiry?.stopped();
  }

  isRunning(): boolean {
    return this.running;
  }

  /** Keeps nothing for five minutes. */
  pause(ms = PAUSE_MS): void {
    this.first = true;
    this.seen = null;
    this.pausedUntil = this.clock.now() + ms;
  }

  resume(): void {
    this.pausedUntil = 0;
  }

  isPaused(): boolean {
    return this.running && this.clock.now() < this.pausedUntil;
  }

  /**
   * Offlane is putting something kept on the clipboard, which has this
   * hash: it isn't a new copy. Its row is moved to the top by the caller.
   */
  ownCopy(hash: string, kind: 'text' | 'image'): void {
    this.copies += 1;
    this.last = hash;
    this.ownImage = kind === 'image';
  }

  /** While Offlane uses the clipboard itself (to read what is selected), and
   *  puts it back, nothing on it is new. */
  hold(on: boolean): void {
    this.held = on;
    this.copies += 1;
    if (!on) this.seen = this.count();
  }

  /**
   * Whether the clipboard still holds what was there at the last look. Only
   * its count can say so without reading it: where that can't be had, or
   * the watcher is stopped or paused, it is taken not to.
   */
  holdsLastSeen(): boolean {
    if (!this.running || this.isPaused() || this.held) return false;
    const count = this.count();
    return count !== null && count === this.seen;
  }

  /** Offlane emptied the clipboard: that isn't a copy, and what was there
   *  before is new if it is copied again. */
  emptied(): void {
    this.copies += 1;
    this.seen = this.count();
    this.last = null;
    this.ownImage = false;
  }

  private count(): number | null {
    return this.deps.source.changeCount?.() ?? null;
  }

  /** Waits, then looks; the next wait begins only once a look is done, so
   *  a slow one never overlaps the next. */
  private next(ms: number): void {
    const session = this.session;
    this.callOff = this.clock.wait(ms, () => {
      this.callOff = null;
      const count = this.count();
      this.deps.counted?.(count);
      // Unchanged: nothing to look at.
      if (count !== null && count === this.seen) {
        this.next(COUNT_POLL_MS);
        return;
      }
      this.looking = this.look().finally(() => {
        this.looking = null;
        if (this.running && session === this.session) {
          this.next(count === null ? POLL_MS : COUNT_POLL_MS);
        }
      });
    });
  }

  /** Once the look under way, if any, is done: for tests. */
  async idle(): Promise<void> {
    await this.looking;
  }

  /** One look at the clipboard. Exposed for tests. */
  async look(): Promise<void> {
    if (!this.running || this.isPaused() || this.held) return;
    // Before it is read: what changes meanwhile is looked at again.
    const count = this.count();
    const changed = count !== null && count !== this.seen;
    this.seen = count;
    // Also for what is never read: a password is what most needs emptying.
    if (changed) this.deps.expiry?.copied();
    const session = this.session;
    const copies = this.copies;
    const current = () =>
      this.running &&
      session === this.session &&
      copies === this.copies &&
      !this.held &&
      !this.isPaused();
    try {
      const first = this.first;
      const secret = await this.secret();
      // Stopped, paused or started again meanwhile: the next look is first.
      if (!current()) return;
      this.first = false;
      if (secret) return;
      const app = this.deps.frontApp?.() ?? null;
      if (app && this.deps.excluded?.(app.bundleId)) return;
      const text = await this.deps.source.readText();
      if (text.trim()) {
        // Something else was copied since that picture.
        if (current()) this.ownImage = false;
        if (text.length > MAX_CLIP_TEXT) return;
        const hash = this.deps.history.mac('text', text);
        if (!hash || !(await this.isNew(hash, first, current))) return;
        const kind = classify(text);
        const tidied = kind === 'link' ? await this.tidy(text, hash) : null;
        // Stopped or paused while it was written back.
        if (!current()) return;
        if (tidied) {
          this.deps.history.addText(tidied.text, kind, tidied.hash, app?.name);
        } else this.deps.history.addText(text, kind, hash, app?.name);
        return;
      }
      const png = await this.deps.source.readImage(MAX_IMAGE_BYTES);
      if (!png || png === 'too-big') return;
      const hash = this.deps.history.mac('image', png);
      if (!hash) return;
      if (this.ownImage && current()) {
        this.ownImage = false;
        this.last = hash;
        return;
      }
      if (!(await this.isNew(hash, first, current))) return;
      const made = await this.deps.thumbnail(png);
      if (!current()) return;
      await this.deps.history.addImage({ ...made, png }, hash, app?.name);
    } catch (error) {
      // Its message, never what was copied.
      console.error(
        '[launcher] Clipboard history missed a copy:',
        error instanceof Error ? error.message : 'unknown error',
      );
    }
  }

  /**
   * Takes the tracking parameters out of a link just copied, on the
   * clipboard too: the tidied link and its hash, which is the one to keep.
   * Null if tidying is off, there is nothing to take out, something else
   * was copied meanwhile, or it couldn't be written; the link is then kept
   * as it was copied.
   */
  private async tidy(
    text: string,
    hash: string,
  ): Promise<{ text: string; hash: string } | null> {
    const { tidy, history, source } = this.deps;
    if (!tidy?.on()) return null;
    const tidied = tidyLink(text);
    const tidiedHash = tidied === null ? null : history.mac('text', tidied);
    if (tidied === null || !tidiedHash) return null;
    // A newer copy is never written over: the count says whether there is
    // one, and where it can't be had the clipboard is read again.
    const count = this.count();
    const same =
      count === null ? (await source.readText()) === text : count === this.seen;
    if (!same) return null;
    // Before it is written, so that no look takes it for a new copy.
    this.last = tidiedHash;
    try {
      if (await tidy.write(tidied)) return { text: tidied, hash: tidiedHash };
    } catch (error) {
      console.error(
        '[launcher] Couldn’t tidy a copied link:',
        error instanceof Error ? error.message : 'unknown error',
      );
    }
    // It may have been written all the same, or be yet.
    this.last = hash;
    this.wrote = tidiedHash;
    return null;
  }

  /**
   * Whether what has this hash is to be kept: it is new since the last look,
   * which the first one only takes note of,
   * no marker was put beside it meanwhile, and nothing has changed under the
   * look (stopped, or Offlane copied). Remembers it either way.
   */
  private async isNew(
    hash: string,
    first: boolean,
    current: () => boolean,
  ): Promise<boolean> {
    if (hash === this.last || !current()) return false;
    // Marked while it was read: read just as a password was copied.
    if (await this.secret()) return false;
    if (!current()) return false;
    const own = hash === this.wrote;
    this.last = hash;
    this.wrote = null;
    return !first && !own;
  }

  /** Whether what is on the clipboard is marked not to be kept. If that
   *  can't be told, it is taken to be. */
  private async secret(): Promise<boolean> {
    try {
      const marked = await Promise.all(
        SECRET_MARKERS.map((marker) => this.deps.source.has(marker)),
      );
      return marked.some(Boolean);
    } catch {
      return true;
    }
  }
}
