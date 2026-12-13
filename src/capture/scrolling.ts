// SPDX-License-Identifier: GPL-3.0-or-later
// One scrolling capture, from the area being shown to the long picture
// kept. The Mac helper outlines the area, with a small bar to finish,
// cancel or have Offlane scroll, and writes a picture of the area into a
// folder of this capture's own each time it changes. Each is read here,
// joined on to those before (../../shared/capture/scroll.ts), and deleted
// at once if it adds nothing, so the folder never holds much more than the
// long picture will. The app is told how tall the picture has grown as it
// grows, and can ask for a small copy of it.
//
// It ends when the person presses Done (in the helper's bar or the app),
// when Offlane has scrolled to the end, when a join can't be trusted or the
// picture is as large as one can be (keeping what was joined), or after
// ten minutes. Esc, Cancel or the caller going keep nothing. Whatever way
// it ends, its folder is deleted; one a core that stopped didn't get to is
// swept at the next start, with the other leftovers.
//
// No Electron import: the helper's watch and the pictures' reading and
// drawing are passed in, so tests run under plain Node.
import { rm } from 'node:fs/promises';
import path from 'node:path';

import sharp, { type OverlayOptions } from 'sharp';

import {
  MAX_FRAMES,
  MAX_SCROLL_MS,
  ScrollJoiner,
  type ScrollLine,
  type ScrollProgress,
  type ScrollRequest,
  type ScrollStop,
  type Strip,
  scrollFrameName,
  signatureOf,
} from '../../shared/capture/scroll';
import { type Area, appNameOf, pixelsOf } from '../../shared/capture/types';
import type { FinishingWatch, WatchListener } from '../helper/watch';

/** Starts the helper's `capture-scroll` watch; a test's stands in. */
export type StartScrollWatch = (
  request: ScrollRequest,
  listener: WatchListener<'capture-scroll'>,
) => FinishingWatch;

/** A picture as one byte of grey for each pixel. */
export interface Grey {
  grey: Uint8Array;
  width: number;
  height: number;
}

/** A strip of the long picture, with the file its rows are taken from. */
export type FileStrip = Strip & { file: string };

export interface ScrollingDeps {
  watch: StartScrollWatch;
  /** Reads a picture as grey; sharp, but for tests. */
  readGrey?: (file: string) => Promise<Grey>;
  /** Draws the strips into one picture `width` wide and `height` tall,
   *  made `factor` times as large: at `out` as PNG, or as JPEG bytes for a
   *  small copy. */
  draw?: (
    strips: FileStrip[],
    size: { width: number; height: number; factor: number },
    out?: string,
  ) => Promise<Buffer | null>;
  /** Asks macOS for Accessibility, which scrolling for the person needs. */
  askAccessibility?: () => Promise<void>;
  /** Told as the picture grows. */
  onProgress?: (progress: ScrollProgress) => void;
  /** How long it may go on, in place of ten minutes (tests). */
  maxMs?: number;
}

/** What a scrolling capture made: the long picture's size in pixels, the
 *  display's pixels per point, the app it shows, and why it stopped
 *  before the person finished, if it did. */
export interface Scrolled {
  width: number;
  height: number;
  scale: number;
  app: string | null;
  stopped: ScrollStop | null;
}

/** Why the helper's watch ended on its own: a HelperError's code. */
export class ScrollFailed extends Error {
  constructor(readonly code: string) {
    super('The scrolling capture failed');
    this.name = 'ScrollFailed';
  }
}

/** The widest small copy the app may ask for, and the tallest made. */
export const MAX_PREVIEW_WIDTH = 320;
export const MAX_PREVIEW_HEIGHT = 2400;

/** The most bytes a small copy may take, well inside one answer over the
 *  socket once in base64. */
export const MAX_PREVIEW_BYTES = 600_000;

async function readWithSharp(file: string): Promise<Grey> {
  const { data, info } = await sharp(file)
    .removeAlpha()
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels === 1) {
    return { grey: data, width: info.width, height: info.height };
  }
  // A grey with more than one channel: the first is the grey.
  const grey = new Uint8Array(info.width * info.height);
  for (let i = 0; i < grey.length; i++) grey[i] = data[i * info.channels];
  return { grey, width: info.width, height: info.height };
}

async function drawWithSharp(
  strips: FileStrip[],
  size: { width: number; height: number; factor: number },
  out?: string,
): Promise<Buffer | null> {
  const { width, factor } = size;
  const across = Math.max(1, Math.round(width * factor));
  // Each strip at its place, made smaller where asked: places and heights
  // are rounded from where each strip ends, so none overlaps or leaves a
  // row between.
  const parts: OverlayOptions[] = [];
  let bottom = 0;
  for (const strip of strips) {
    const top = Math.round(strip.at * factor);
    const end = Math.round((strip.at + strip.rows) * factor);
    if (end <= top) continue;
    let piece = sharp(strip.file, { limitInputPixels: false }).extract({
      left: 0,
      top: strip.from,
      width,
      height: strip.rows,
    });
    if (factor !== 1) {
      piece = sharp(await piece.png({ compressionLevel: 1 }).toBuffer()).resize(
        across,
        end - top,
        { fit: 'fill' },
      );
    }
    parts.push({
      input: await piece.png({ compressionLevel: 1 }).toBuffer(),
      top,
      left: 0,
    });
    bottom = Math.max(bottom, end);
  }
  if (bottom === 0) return null;
  const canvas = sharp({
    create: {
      width: across,
      height: bottom,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    },
    limitInputPixels: false,
  }).composite(parts);
  if (out) {
    await canvas.png().toFile(out);
    return null;
  }
  return canvas.jpeg({ quality: 70 }).toBuffer();
}

export class ScrollSession {
  private readonly joiner = new ScrollJoiner();
  private watch: FinishingWatch | null = null;
  /** Pictures are read one after another, in the order they came. */
  private queue: Promise<void> = Promise.resolve();
  private lastSeq = -1;
  private taken = 0;
  private scale = 1;
  private size: { width: number; height: number } | null = null;
  private app: string | null = null;
  private finishing = false;
  /** Set once run has ended: pictures still to be read are left. */
  private over = false;
  /** Why the helper ended or went wrong by itself, if it did: a failure
   *  only where no picture was joined, which is known once those it told
   *  of are read. */
  private failure: string | null = null;
  private asked = false;
  private settle: (outcome: 'finish' | 'cancel') => void = () => {};
  /** How it ends: made at once, so Done pressed before it runs counts. */
  private readonly ended = new Promise<'finish' | 'cancel'>((resolve) => {
    this.settle = resolve;
  });

  constructor(
    private readonly deps: ScrollingDeps,
    private readonly area: Area,
    /** The folder made for this capture's pictures. */
    private readonly folder: string,
    private readonly leaveOut: readonly string[],
  ) {}

  /** Done: the long picture is made of what there is. */
  finish(): void {
    if (this.finishing) return;
    this.finishing = true;
    this.settle('finish');
  }

  /**
   * Runs the capture until it is finished, writing the long picture at
   * `out`. Resolves with it, or null where the person cancelled, the
   * signal was aborted or nothing was taken; rejects with ScrollFailed
   * where the helper failed before any picture.
   */
  async run(out: string, signal: AbortSignal): Promise<Scrolled | null> {
    if (signal.aborted) return null;
    const abort = () => this.settle('cancel');
    signal.addEventListener('abort', abort, { once: true });
    const limit = setTimeout(
      () => this.finish(),
      this.deps.maxMs ?? MAX_SCROLL_MS,
    );
    limit.unref?.();
    this.watch = this.deps.watch(
      {
        display: this.area.display,
        rect: this.area.rect,
        folder: this.folder,
        leaveOut: [...this.leaveOut],
      },
      {
        onState: (line) => this.heard(line),
        onEnd: (error) => {
          // Ended by itself: what was joined is kept, unless nothing was.
          this.failure ??= error.code;
          this.finish();
        },
      },
    );
    try {
      const outcome = await this.ended;
      if (outcome === 'cancel' || signal.aborted) {
        this.watch.stop();
        return null;
      }
      // The helper writes what it has and ends; pictures it tells of
      // meanwhile are joined too.
      await this.watch.finish();
      await this.queue;
      if (signal.aborted) return null;
      if (this.failure && this.taken === 0) {
        throw new ScrollFailed(this.failure);
      }
      const strips = this.strips();
      if (strips.length === 0) return null;
      const width = this.joiner.width;
      const height = this.joiner.height;
      await (this.deps.draw ?? drawWithSharp)(
        strips,
        { width, height, factor: 1 },
        out,
      );
      return {
        width,
        height,
        scale: this.scale,
        app: this.app,
        stopped: this.joiner.stop,
      };
    } finally {
      clearTimeout(limit);
      signal.removeEventListener('abort', abort);
      this.watch.stop();
      // Nothing is read from the folder once it may be deleted.
      this.over = true;
      await this.queue;
    }
  }

  /** A small copy of the picture so far, `width` pixels wide at most, or
   *  null before the first picture. */
  async preview(
    width: number,
  ): Promise<{ jpeg: Buffer; width: number; height: number } | null> {
    const strips = this.strips();
    const full = { width: this.joiner.width, height: this.joiner.height };
    if (strips.length === 0 || full.width === 0) return null;
    const factor = Math.min(
      1,
      Math.min(width, MAX_PREVIEW_WIDTH) / full.width,
      MAX_PREVIEW_HEIGHT / full.height,
    );
    const jpeg = await (this.deps.draw ?? drawWithSharp)(strips, {
      ...full,
      factor,
    });
    if (!jpeg || jpeg.length > MAX_PREVIEW_BYTES) return null;
    return {
      jpeg,
      width: Math.max(1, Math.round(full.width * factor)),
      height: Math.max(1, Math.round(full.height * factor)),
    };
  }

  private strips(): FileStrip[] {
    return this.joiner.plan().map((strip) => ({
      ...strip,
      file: path.join(this.folder, scrollFrameName(strip.frame)),
    }));
  }

  private heard(line: ScrollLine): void {
    switch (line.type) {
      case 'shown':
        this.app = appNameOf(line.app) ?? null;
        return;
      case 'finish':
      case 'bottom':
        return this.finish();
      case 'cancel':
        return this.settle('cancel');
      case 'scroll-refused':
        if (!this.asked) {
          this.asked = true;
          this.deps.askAccessibility?.().catch(() => undefined);
        }
        this.tell({ needs: 'accessibility' });
        return;
      case 'frame': {
        // Pictures come in order; one out of it means the helper can't be
        // trusted with the rest.
        if (line.seq <= this.lastSeq) {
          this.failure ??= 'failed';
          return this.finish();
        }
        this.lastSeq = line.seq;
        this.queue = this.queue
          .then(() => this.join(line))
          .catch((error) => {
            // What was joined before it is kept.
            console.warn(
              '[capture] A scrolled picture couldn’t be read:',
              error,
            );
            this.finish();
          });
      }
    }
  }

  /** Joins picture `seq` on, or deletes it. */
  private async join(
    line: Extract<ScrollLine, { type: 'frame' }>,
  ): Promise<void> {
    const file = path.join(this.folder, scrollFrameName(line.seq));
    if (this.over) return;
    if (this.joiner.stop) {
      await rm(file, { force: true });
      return;
    }
    // Every picture is the area's own size at its display's sharpness,
    // give or take a pixel for rounding.
    const made = pixelsOf(this.area.rect, line.scale);
    const fits =
      Math.abs(made.width - line.width) <= 1 &&
      Math.abs(made.height - line.height) <= 1 &&
      (!this.size ||
        (this.size.width === line.width && this.size.height === line.height));
    if (!fits) {
      await rm(file, { force: true });
      this.finish();
      return;
    }
    const picture = await (this.deps.readGrey ?? readWithSharp)(file);
    if (picture.width !== line.width || picture.height !== line.height) {
      await rm(file, { force: true });
      this.finish();
      return;
    }
    if (this.taken >= MAX_FRAMES) {
      await rm(file, { force: true });
      this.joiner.end('longest');
      this.finish();
      return;
    }
    this.size ??= { width: line.width, height: line.height };
    if (this.taken === 0) this.scale = line.scale;
    this.taken += 1;
    const added = this.joiner.add(
      line.seq,
      signatureOf(picture.grey, picture.width, picture.height),
      line.scrolled,
    );
    if (added.kind !== 'kept') await rm(file, { force: true });
    // A picture the plan no longer uses (cut to fit) goes too.
    if (added.kind === 'stopped') {
      await this.dropUnused();
      this.finish();
    }
    this.tell({});
  }

  private async dropUnused(): Promise<void> {
    const used = new Set(this.joiner.frameNumbers());
    for (let seq = 0; seq <= this.lastSeq; seq++) {
      if (!used.has(seq)) {
        await rm(path.join(this.folder, scrollFrameName(seq)), { force: true });
      }
    }
  }

  private tell(extra: Partial<ScrollProgress>): void {
    try {
      this.deps.onProgress?.({
        width: this.joiner.width,
        height: this.joiner.height,
        frames: this.taken,
        ...extra,
      });
    } catch {
      // A listener's mistake doesn't stop the capture.
    }
  }
}
