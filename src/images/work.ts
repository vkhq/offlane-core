// The image work itself: one picture in, one file out, by the plan in
// plan.ts. Plain functions that take paths and choices and know nothing of
// Electron, so the worker process runs them and tests call them directly.
//
// The file is read once, into memory, and every check and decode works on
// those bytes: a file swapped for another while it is read can't get past
// the checks. Everything written goes in `dir`, a folder of the caller's
// that is deleted afterwards.
import { constants } from 'node:fs';
import { open, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import sharp, { type Sharp, type SharpOptions } from 'sharp';

import {
  CUTOUT_EXTENSIONS,
  type CutoutOp,
  subjectBox,
} from '../../shared/images/cutout';
import { ALREADY_SMALL } from '../../shared/pdf/compress';
import { redactExif } from './exif';
import { markupWork } from './markup';
import {
  type ImageFormat,
  type Sniffed,
  bmpSize,
  extensionOf,
  sniffImage,
} from './formats';
import { type RawDeps, rawPicture } from './raw/decode';
import { bytesSource, detectImage, rawSignature } from './raw/detect';
import type { ImageJob, ImageResult } from './messages';
import type { OsImage } from './os-image';
import {
  type Encoding,
  ImageError,
  type ImageFacts,
  damaged,
  faithful,
  maxPixels,
  planImage,
  sharpTurn,
  tooLarge,
  worthKeeping,
} from './plan';

export type WorkDeps = {
  os: OsImage;
  signal?: AbortSignal;
  /** 0–100. */
  progress?: (percent: number) => void;
} & Pick<RawDeps, 'raw' | 'run' | 'libRawOnly' | 'onTone'>;

/** The largest file Offlane opens as an image. */
export const maxImageBytes = 1024 * 1024 * 1024;

/** How long sharp may work on one step before it gives up. */
const timeoutSeconds = 120;

/** sharp's input options for every read: the pixel limit, and a damaged
 *  file fails rather than coming out grey at the bottom. */
const readOptions = (animated: boolean): SharpOptions => ({
  limitInputPixels: maxPixels,
  failOn: 'truncated',
  pages: animated ? -1 : 1,
});

/**
 * Reads a whole file into memory: only a regular file, not empty, and not
 * over `maxImageBytes`. Opened once, so what is checked is what is read.
 */
export async function readInput(file: string): Promise<Buffer> {
  if (!path.isAbsolute(file)) throw new ImageError('Can’t read that file.');
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY);
  } catch {
    throw new ImageError('Can’t read this file. It may have been moved.');
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new ImageError('This isn’t a file.');
    if (info.size === 0) throw new ImageError('This file is empty.');
    if (info.size > maxImageBytes) {
      throw new ImageError('This file is too large to open as an image.');
    }
    const bytes = Buffer.alloc(info.size);
    let read = 0;
    // Its first bytes first: what isn't a picture is refused before the
    // rest of it (a whole video, say) is read.
    const head = Math.min(512, info.size);
    while (read < head) {
      const { bytesRead } = await handle.read(bytes, read, head - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    // RAW kinds with a mark of their own aren't pictures sharp knows; the
    // decision on what the file is comes once it is all read (decode).
    const start = bytes.subarray(0, read);
    if (!rawSignature(start)) refuseUnreadable(sniffImage(start));
    while (read < info.size) {
      const { bytesRead } = await handle.read(
        bytes,
        read,
        info.size - read,
        read,
      );
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    // It shrank while being read: it is being written to, or was swapped.
    if (read < info.size) {
      throw new ImageError('This file changed while it was being read.');
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

/** The format, or a sentence saying why the file can't be opened. */
function refuseUnreadable(sniffed: Sniffed): ImageFormat {
  if (sniffed === 'svg') {
    throw new ImageError(
      'SVG drawings aren’t supported. Open it in a browser and save it as a PNG first.',
    );
  }
  if (!sniffed) {
    throw new ImageError('This file isn’t an image Offlane can read.');
  }
  return sniffed;
}

/** Throws if the job was cancelled, between its steps. */
const checkCancelled = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new ImageError('Cancelled');
};

/** The formats sharp names as Offlane does. */
const fromSharp: Record<string, ImageFormat> = {
  jpeg: 'jpeg',
  png: 'png',
  webp: 'webp',
  gif: 'gif',
  tiff: 'tiff',
  heif: 'avif',
};

/**
 * Opens the bytes of the file `name` as a picture sharp can work on: as
 * they are, or, for HEIC and BMP, decoded by the operating system to a
 * lossless PNG first, and for camera RAW, decoded by it and made into an
 * upright PNG with the RAW file's details (raw/decode.ts). A RAW file's
 * own bytes never reach sharp. Returns the bytes to work on, the format
 * the file is in, and its facts.
 */
async function decode(
  bytes: Buffer,
  name: string,
  dir: string,
  deps: WorkDeps,
): Promise<{
  pixels: Buffer;
  facts: ImageFacts;
  timing: Timing;
  note?: string;
}> {
  const kind = await detectImage(bytesSource(bytes), name);
  const sniffed = refuseUnreadable(kind.format);
  let pixels = bytes;
  let note: string | undefined;
  if (sniffed === 'raw') {
    ({ pixels, note } = await rawPicture(bytes, kind, dir, deps));
  } else if (sniffed === 'heic' || sniffed === 'bmp') {
    if (!deps.os.available()) {
      throw new ImageError(
        `${sniffed === 'heic' ? 'HEIC' : 'BMP'} images can only be opened on a Mac.`,
      );
    }
    // The size from the header, before anything decodes it.
    const size =
      sniffed === 'bmp'
        ? bmpSize(bytes)
        : await sharp(bytes, { limitInputPixels: false })
            .metadata()
            .then(({ width, height }) =>
              width && height ? { width, height } : null,
            )
            .catch(() => null);
    if (size && size.width * size.height > maxPixels) {
      throw new ImageError(tooLarge);
    }
    const source = path.join(dir, `source.${extensionOf[sniffed]}`);
    const decoded = path.join(dir, 'decoded.png');
    await writeFile(source, bytes, { flag: 'wx' });
    await deps.os.decode(source, decoded, 'png', deps.signal);
    pixels = await readFile(decoded);
  }
  const meta = await sharp(pixels, readOptions(true)).metadata();
  const read = fromSharp[meta.format ?? ''];
  // What sharp reads must be what the bytes said, or an image the
  // operating system decoded.
  if (!read || (read !== sniffed && pixels === bytes)) {
    throw new ImageError('This file isn’t an image Offlane can read.');
  }
  const pages = meta.pages ?? 1;
  const frameHeight = meta.pageHeight ?? meta.height ?? 0;
  const turned = (meta.orientation ?? 1) >= 5;
  const width = (turned ? frameHeight : meta.width) ?? 0;
  const height = (turned ? meta.width : frameHeight) ?? 0;
  if (!width || !height) throw new ImageError(damaged);
  return {
    pixels,
    ...(note && { note }),
    timing: { delay: meta.delay, loop: meta.loop },
    facts: {
      format: sniffed,
      width,
      height,
      pages,
      // A picture whose alpha is opaque throughout has no transparency to
      // lose.
      hasAlpha:
        Boolean(meta.hasAlpha) &&
        (pages > 1 ||
          !(await sharp(pixels, readOptions(false)).stats()).isOpaque),
      hasExif: Boolean(meta.exif?.length),
    },
  };
}

/** An animation's frame delays (ms) and how many times it plays. */
type Timing = { delay?: number[]; loop?: number };

/** A PNG's chunk of `type`, as where its data starts and its length. */
function pngChunk(png: Buffer, type: string) {
  for (let at = 8; at + 12 <= png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === type) {
      return at + 12 + length <= png.length ? { at, length } : null;
    }
    at += 12 + length;
  }
  return null;
}

/**
 * The picture, turned upright, with only the EXIF `drop` leaves: written
 * once as a lossless PNG with all its EXIF, which then has the parts taken
 * out in place, so the encode that follows reads the rest from it. With
 * EXIF that can't be read safely, none is kept, and the note says so.
 */
async function redacted(
  pixels: Buffer,
  drop: Parameters<typeof redactExif>[1],
): Promise<{ png: Buffer; note?: string }> {
  const png = await sharp(pixels, readOptions(false))
    .timeout({ seconds: timeoutSeconds })
    .autoOrient()
    .keepExif()
    .keepIccProfile()
    .png({ compressionLevel: 1 })
    .toBuffer();
  const chunk = pngChunk(png, 'eXIf');
  if (!chunk) return { png };
  const data = png.subarray(chunk.at + 8, chunk.at + 8 + chunk.length);
  const kept = redactExif(data, drop);
  if (!kept) {
    // Without it altogether.
    const bare = await sharp(png)
      .keepIccProfile()
      .png({ compressionLevel: 1 })
      .toBuffer();
    return {
      png: bare,
      note: 'The other details couldn’t be read safely, so they were removed too.',
    };
  }
  data.set(kept);
  // Its checksum covers the type and the data.
  png.writeUInt32BE(
    crc32(png.subarray(chunk.at + 4, chunk.at + 8 + chunk.length)),
    chunk.at + 8 + chunk.length,
  );
  return { png };
}

/** Sets the encoder for `encoding` on a pipeline (not HEIC). */
function encodeWith(pipeline: Sharp, encoding: Encoding): Sharp {
  switch (encoding.format) {
    case 'jpeg':
      return pipeline.jpeg(encoding.options);
    case 'png':
      return pipeline.png(encoding.options);
    case 'webp':
      return pipeline.webp(encoding.options);
    case 'avif':
      return pipeline.avif(encoding.options);
    case 'gif':
      return pipeline.gif(encoding.options);
    case 'tiff':
      return pipeline.tiff(encoding.options);
    case 'heic':
      // HEIC goes to the operating system by way of a lossless PNG.
      return pipeline.png({ compressionLevel: 1 });
  }
}

/** Runs one picture's work, as `job` says. Throws a sentence a person can
 *  read; never a stack or a path. */
export async function processImage(
  job: ImageJob,
  deps: WorkDeps,
): Promise<ImageResult> {
  try {
    return await work(job, deps);
  } catch (error) {
    throw new ImageError(plainError(error, deps.signal));
  }
}

async function work(job: ImageJob, given: WorkDeps): Promise<ImageResult> {
  const { dir, op } = job;
  // LibRaw as main said for this job, unless the caller gave its own.
  const deps: WorkDeps = { ...given, raw: given.raw ?? job.raw ?? null };
  if (!path.isAbsolute(dir) || !(await stat(dir)).isDirectory()) {
    throw new ImageError('There’s nowhere to save it.');
  }
  deps.progress?.(0);
  const bytes = await readInput(job.input);
  checkCancelled(deps.signal);
  if (op.kind === 'cutout-source' || op.kind === 'cutout') {
    return cutoutWork(bytes, path.basename(job.input), dir, op, deps);
  }
  if (op.kind === 'markup' || op.kind === 'backdrop') {
    const decoded = await decode(bytes, path.basename(job.input), dir, deps);
    checkCancelled(deps.signal);
    deps.progress?.(25);
    // A backdrop alone is Mark Up with nothing marked, at the size the
    // picture is.
    const { width, height } = decoded.facts;
    const work =
      op.kind === 'markup'
        ? op.work
        : { width, height, marks: [], crop: null, backdrop: op.backdrop };
    return markupWork(work, decoded, dir, {
      ...deps,
      open: (pixels) =>
        sharp(pixels, readOptions(false)).timeout({ seconds: timeoutSeconds }),
      encode: encodeWith,
    });
  }
  const decoded = await decode(bytes, path.basename(job.input), dir, deps);
  const { pixels, facts, timing } = decoded;
  checkCancelled(deps.signal);
  deps.progress?.(25);
  // Nothing is in front of nothing: a picture with no transparency is
  // read as it is.
  if (op.kind === 'flatten' && !facts.hasAlpha) {
    deps.progress?.(100);
    return { file: null, ext: 'png' };
  }
  const plan = planImage(op, facts);
  const note = (extra: string[] = []) => {
    const notes = [...(plan.notes ?? []), ...extra];
    return notes.length ? { note: notes.join(' ') } : {};
  };

  if (plan.copy) {
    const ext = extensionOf[facts.format];
    const file = path.join(dir, `image.${ext}`);
    await writeFile(file, bytes, { flag: 'wx' });
    deps.progress?.(100);
    return { file, ext, ...note() };
  }

  // How a RAW file was made, after what the plan says, before the rest.
  const extra: string[] = decoded.note ? [decoded.note] : [];
  let source = pixels;
  if (typeof plan.keep === 'object') {
    const made = await redacted(pixels, plan.keep.redact);
    source = made.png;
    if (made.note) extra.push(made.note);
  }
  checkCancelled(deps.signal);
  const pipeline = async () => {
    let image: Sharp;
    if (source !== pixels) {
      // The redacted PNG is upright already, and a still picture.
      image = sharp(source, readOptions(false));
    } else if (plan.animated && plan.turn) {
      // libvips turns an animation as one tall strip of its frames, which
      // can't be turned a quarter and would come out in reverse order a
      // half: each frame is turned on its own, then they are put back.
      // Decoded once, as the strip, and each frame cut from it.
      const strip = await sharp(pixels, readOptions(true))
        .timeout({ seconds: timeoutSeconds })
        .raw()
        .toBuffer({ resolveWithObject: true });
      const { width, height, channels } = strip.info;
      const frameHeight = Math.floor(height / facts.pages);
      const frames: Buffer[] = [];
      for (let page = 0; page < facts.pages; page++) {
        checkCancelled(deps.signal);
        let frame = sharp(strip.data, { raw: { width, height, channels } })
          .extract({
            left: 0,
            top: page * frameHeight,
            width,
            height: frameHeight,
          })
          .rotate(sharpTurn(plan.turn, plan.flip));
        if (plan.flip) frame = frame.flop();
        frames.push(await frame.png({ compressionLevel: 0 }).toBuffer());
      }
      image = sharp(frames, {
        limitInputPixels: maxPixels,
        join: { animated: true },
      });
    } else {
      image = sharp(pixels, readOptions(plan.animated)).autoOrient();
      if (plan.turn) image = image.rotate(sharpTurn(plan.turn, plan.flip));
      if (plan.flip) image = image.flop();
    }
    image = image.timeout({ seconds: timeoutSeconds });
    if (plan.width) {
      image = image.resize({ width: plan.width, withoutEnlargement: true });
    }
    if (plan.flatten) image = image.flatten({ background: '#ffffff' });
    // sharp writes 8 bits a channel unless told otherwise.
    if (plan.deep) image = image.toColourspace('rgb16');
    if (plan.keep === 'all') image = image.keepMetadata();
    else if (plan.keep === 'none') image = image.keepIccProfile();
    else image = image.keepExif().keepIccProfile();
    return image;
  };
  // An animation keeps its timing, wherever it is written.
  const timed = (encoding: Encoding): Encoding =>
    plan.animated && (encoding.format === 'gif' || encoding.format === 'webp')
      ? ({
          ...encoding,
          options: {
            ...encoding.options,
            ...(timing.delay && { delay: timing.delay }),
            ...(timing.loop !== undefined && { loop: timing.loop }),
          },
        } as Encoding)
      : encoding;

  const ext = extensionOf[plan.out];
  const made: { file: string; size: number }[] = [];
  for (const [index, encoding] of plan.encodings.entries()) {
    const file = path.join(dir, `image-${index}.${ext}`);
    if (encoding.format === 'heic') {
      const between = path.join(dir, `encode-${index}.png`);
      await encodeWith(await pipeline(), encoding).toFile(between);
      checkCancelled(deps.signal);
      await deps.os.encodeHeic(between, file, encoding.quality, deps.signal);
    } else {
      await encodeWith(await pipeline(), timed(encoding)).toFile(file);
    }
    made.push({ file, size: (await stat(file)).size });
    checkCancelled(deps.signal);
    deps.progress?.(25 + (70 * (index + 1)) / plan.encodings.length);
  }
  const best = made.reduce((a, b) => (b.size < a.size ? b : a));
  if (plan.mustShrink && !worthKeeping(bytes.length, best.size)) {
    return {
      file: null,
      ext,
      ...note([ALREADY_SMALL, ...extra]),
    };
  }
  deps.progress?.(100);
  return { file: best.file, ext, ...note(extra) };
}

/**
 * Remove Background's part of the work (see CutoutOp): the picture made
 * into a PNG the Mac's engine reads, or the subject the engine cut out put
 * over its background and saved. The subject comes as a transparent
 * picture from another process, so it is read and checked as any input.
 */
async function cutoutWork(
  bytes: Buffer,
  name: string,
  dir: string,
  op: CutoutOp,
  deps: WorkDeps,
): Promise<ImageResult> {
  const { pixels, note } = await decode(bytes, name, dir, deps);
  checkCancelled(deps.signal);
  deps.progress?.(25);

  if (op.kind === 'cutout-source') {
    // Upright, its first frame only, and its colours as they were.
    let image = sharp(pixels, readOptions(false))
      .timeout({ seconds: timeoutSeconds })
      .autoOrient()
      .keepIccProfile();
    if (op.longest) {
      image = image.resize({
        width: op.longest,
        height: op.longest,
        fit: 'inside',
        withoutEnlargement: true,
      });
    }
    const file = path.join(dir, 'picture.png');
    await image.png({ compressionLevel: 1 }).toFile(file);
    deps.progress?.(100);
    return { file, ext: 'png', ...(note && { note }) };
  }

  const meta = await sharp(pixels, readOptions(false)).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (!width || !height) throw new ImageError(damaged);
  let box = { left: 0, top: 0, width, height };
  if (op.crop) {
    // Its alpha alone, a byte a pixel, is enough to find the subject by.
    const alpha = await sharp(pixels, readOptions(false))
      .timeout({ seconds: timeoutSeconds })
      .ensureAlpha()
      .extractChannel(3)
      .raw()
      .toBuffer({ resolveWithObject: true });
    const found = subjectBox(
      alpha.data,
      alpha.info.width,
      alpha.info.height,
      alpha.info.channels,
    );
    if (!found) throw new ImageError('No subject was found to cut out.');
    box = found;
  }
  checkCancelled(deps.signal);
  let after = sharp(pixels, readOptions(false))
    .timeout({ seconds: timeoutSeconds })
    .ensureAlpha()
    .extract(box)
    .keepIccProfile();
  if (op.background) {
    const [r, g, b] = op.background;
    after = after.flatten({ background: { r, g, b } });
  }

  if (!op.before) {
    const ext = CUTOUT_EXTENSIONS[op.format];
    const file = path.join(dir, `cutout.${ext}`);
    await encodeWith(after, faithful(op.format)).toFile(file);
    deps.progress?.(100);
    return { file, ext };
  }

  // The preview: the picture as it is on the left, as it will be on the
  // right, the same part of each, so the page can lay one over the other.
  const before = await decode(
    await readInput(op.before),
    path.basename(op.before),
    dir,
    deps,
  );
  checkCancelled(deps.signal);
  const [left, right] = await Promise.all([
    sharp(before.pixels, readOptions(false))
      .timeout({ seconds: timeoutSeconds })
      .autoOrient()
      // The engine's picture is the size of the one it was given; should
      // it not be, the two are still drawn the same size.
      .resize({ width, height, fit: 'fill' })
      .extract(box)
      .png({ compressionLevel: 1 })
      .toBuffer(),
    after.png({ compressionLevel: 1 }).toBuffer(),
  ]);
  const file = path.join(dir, 'pair.png');
  await sharp({
    create: {
      width: box.width * 2,
      height: box.height,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
    limitInputPixels: maxPixels,
  })
    .composite([
      { input: left, left: 0, top: 0 },
      { input: right, left: box.width, top: 0 },
    ])
    .png({ compressionLevel: 1 })
    .toFile(file);
  deps.progress?.(100);
  return { file, ext: 'png' };
}

/** A sentence for what went wrong, from sharp's, the system's or our own
 *  message: never a path, a stack or libvips's own words. */
export function plainError(error: unknown, signal?: AbortSignal): string {
  if (signal?.aborted) return 'Cancelled';
  if (error instanceof ImageError) return error.message;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOSPC') return 'There isn’t enough free space to save it.';
  if (code === 'EACCES' || code === 'EPERM') {
    return 'Offlane isn’t allowed to read or save there.';
  }
  if (code === 'ENOENT') return 'Can’t read this file. It may have been moved.';
  const message = error instanceof Error ? error.message : String(error);
  if (/pixel limit/i.test(message)) return tooLarge;
  if (/unsupported image format/i.test(message)) {
    return 'This file isn’t an image Offlane can read.';
  }
  if (/timeout/i.test(message)) return 'This image took too long to work on.';
  if (/no space left|disk full/i.test(message)) {
    return 'There isn’t enough free space to save it.';
  }
  // libvips couldn't write what it made: most often a full disk.
  if (/unable to write|write (error|failed)|VipsTarget/i.test(message)) {
    return 'The picture couldn’t be saved. The disk may be full.';
  }
  return damaged;
}
