// What is known of the files the launcher holds: their size, for video
// and audio their length, picture size and streams, read with the toolkit's
// ffprobe, and for a PDF its pages or that it is locked, read by the PDF
// reader. Looked at after the page is told what is held, never holding it
// up: at most two at a time, each stopped after two seconds or when the
// files are let go. Without the toolkit, only the size of video and audio
// is known. Of a PDF, whether it is a scan with no text is learnt as well.
//
// A camera RAW file is read by the camera RAW reader, where the Media
// toolkit has it: its camera, lens, exposure, full size and date taken,
// and the chip's picture from the JPEG the camera saved in it. Without the
// reader, it is looked at as any other picture.
//
// No Electron import, so unit tests can load it.
import { spawn as spawnChild } from 'node:child_process';
import { constants } from 'node:fs';
import {
  mkdtemp,
  open as openFile,
  readFile,
  rm,
  stat as statFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { FileKind } from '../../shared/fileKinds';
import {
  cameraName,
  exposureText,
  shownText,
} from '../../shared/images/camera';
import { isRawName } from '../../shared/images/raw';
import type { RawReader } from '../engines/libraw';
import { exifFromFacts, jpegWithExif } from '../images/raw/previewJpeg';
import type { RawFacts } from '../images/raw/types';
import {
  factsDetails,
  type HeldFacts,
  isTransportStream,
  kindOf,
  needsLook,
  selectionLabel,
  STREAM_HEAD,
} from '../../shared/launcher/held';
import { stopChild } from '../signal';

/** How long one program may take. */
export const LOOK_MS = 2000;
/** How many may run at once. */
export const LOOKS_AT_ONCE = 2;
/** Of several files, the facts of this many are read; the rest are only
 *  counted and sized. */
export const LOOKED_AT = 20;

/** The most a program may write: a probe's JSON, or a small picture. */
const MAX_OUTPUT = 1024 * 1024;

/** Runs a program with an argv array (never a shell), and gives what it
 *  wrote; null if it failed, was too slow, wrote too much or was stopped. */
export type RunProgram = (
  program: string,
  args: string[],
  signal: AbortSignal,
) => Promise<Buffer | null>;

/** Runs one program: killed after LOOK_MS, or as `signal` aborts. */
export const runProgram: RunProgram = (program, args, signal) =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve(null);
    const child = spawnChild(program, args, {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const out: Buffer[] = [];
    let length = 0;
    let failed = false;
    const stop = () => {
      failed = true;
      stopChild(child, 'SIGKILL');
    };
    const timer = setTimeout(stop, LOOK_MS);
    signal.addEventListener('abort', stop);
    child.stdout.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > MAX_OUTPUT) return stop();
      out.push(chunk);
    });
    const end = (code: number | null) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve(!failed && code === 0 ? Buffer.concat(out) : null);
    };
    child.on('error', () => end(null));
    child.on('close', end);
  });

/** Lets only so many through at once; the rest wait their turn. */
export class Slots {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly size = LOOKS_AT_ONCE) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= this.size) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.running += 1;
    try {
      return await fn();
    } finally {
      this.running -= 1;
      this.waiting.shift()?.();
    }
  }
}

/** ffprobe's arguments: the length, and each stream's kind, codec, size,
 *  rotation and whether it is cover art. */
export const probeArgs = (file: string) => [
  '-v',
  'error',
  '-show_entries',
  'format=duration:stream=codec_type,codec_name,width,height:stream_side_data=rotation:stream_disposition=attached_pic',
  '-of',
  'json',
  // As a file, whatever its name looks like (one starting with "-", or
  // with a protocol's name and a colon).
  `file:${file}`,
];

type ProbedStream = {
  codec_type?: unknown;
  codec_name?: unknown;
  width?: unknown;
  height?: unknown;
  disposition?: { attached_pic?: unknown };
  side_data_list?: { rotation?: unknown }[];
};

const positive = (value: unknown) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
};

/** What ffprobe said of a file, as HeldFacts' fields; nothing for what
 *  isn't JSON or doesn't say. Cover art isn't the picture. */
export function parseProbe(
  output: string,
): Pick<
  HeldFacts,
  'duration' | 'width' | 'height' | 'videoCodec' | 'audioTracks'
> {
  let probed: { format?: { duration?: unknown }; streams?: unknown };
  try {
    probed = JSON.parse(output) as typeof probed;
  } catch {
    return {};
  }
  if (!probed || typeof probed !== 'object') return {};
  const streams = (Array.isArray(probed.streams) ? probed.streams : []).filter(
    (stream): stream is ProbedStream => !!stream && typeof stream === 'object',
  );
  const video = streams.find(
    (stream) =>
      stream.codec_type === 'video' && !stream.disposition?.attached_pic,
  );
  const audio = streams.filter((stream) => stream.codec_type === 'audio');
  const facts: ReturnType<typeof parseProbe> = {};
  const duration = positive(probed.format?.duration);
  if (duration) facts.duration = duration;
  const width = positive(video?.width);
  const height = positive(video?.height);
  if (video && width && height) {
    const tag = Math.round(Number(video.side_data_list?.[0]?.rotation ?? 0));
    const turned = Math.abs(tag) % 180 === 90;
    facts.width = Math.round(turned ? height : width);
    facts.height = Math.round(turned ? width : height);
  }
  if (video && typeof video.codec_name === 'string') {
    facts.videoCodec = video.codec_name.slice(0, 32);
  }
  // Said even when none, once the file's streams are known: a video with
  // no sound has nothing to extract.
  if (Array.isArray(probed.streams)) facts.audioTracks = audio.length;
  return facts;
}

/** macOS's image tool, which reads a picture's size from its header. */
const SIPS = '/usr/bin/sips';

export const sipsArgs = (file: string) => [
  '-g',
  'pixelWidth',
  '-g',
  'pixelHeight',
  file,
];

/** A picture's size as sips gives it ("  pixelWidth: 1920"); nothing if it
 *  doesn't say both. */
export function parseSips(output: string): { width?: number; height?: number } {
  // The last of each: sips first prints the file's path, and a name can
  // hold a line that looks like one of them.
  const last = (key: string) =>
    positive(
      [...output.matchAll(new RegExp(`^\\s*${key}:\\s*(\\d+)\\s*$`, 'gm'))].at(
        -1,
      )?.[1],
    );
  const width = last('pixelWidth');
  const height = last('pixelHeight');
  return width && height ? { width, height } : {};
}

/** ffmpeg's arguments for one small frame of a video, a moment in, as
 *  JPEG on its output. */
export const frameArgs = (file: string) => [
  '-v',
  'error',
  '-ss',
  '1',
  '-i',
  `file:${file}`,
  '-frames:v',
  '1',
  '-vf',
  'scale=64:64:force_original_aspect_ratio=increase',
  '-f',
  'image2pipe',
  '-c:v',
  'mjpeg',
  'pipe:1',
];

/** What the PDF reader found of a PDF: its pages, and whether it is a
 *  scan where that was told; or that it is locked. */
export type PdfFound = { pages: number; scanned?: boolean } | { locked: true };

/** Opens a PDF only to say what it found; null when it can't be read. */
export type ReadPdf = (
  file: string,
  signal: AbortSignal,
) => Promise<PdfFound | null>;

export interface FactsDeps {
  /** The toolkit's programs, or null when it isn't installed. */
  ffmpeg: () => { ffmpeg: string; ffprobe: string } | null;
  /** How a PDF is looked at; without it, only a PDF's size is known. */
  pdf?: ReadPdf;
  /** The camera RAW reader; without it, or while it isn't installed, a
   *  RAW file is looked at as any other picture. */
  raw?: RawReader;
  run?: RunProgram;
  stat?: (file: string) => Promise<{ size: number; mtimeMs: number }>;
}

/** What the camera RAW reader says of a RAW file, as HeldFacts' fields. */
export function rawHeldFacts(
  found: RawFacts,
): Pick<
  HeldFacts,
  'camera' | 'lens' | 'exposure' | 'taken' | 'width' | 'height'
> {
  return {
    // Said even when the file doesn't name it, so the RAW file's own line
    // is shown, not a plain picture's.
    camera: cameraName(found.make, found.model) ?? '',
    ...(shownText(found.lens) && { lens: shownText(found.lens)! }),
    ...(exposureText(found) && { exposure: exposureText(found)! }),
    ...(found.takenAt && { taken: found.takenAt }),
    ...(found.width &&
      found.height && {
        width: found.width,
        height: found.height,
      }),
  };
}

/** The largest camera preview read to draw a chip's picture from. */
const MAX_PREVIEW_BYTES = 64 * 1024 * 1024;

/** No details but the orientation, for a picture only drawn. */
const NOTHING_KNOWN: RawFacts = {
  make: null,
  model: null,
  lens: null,
  iso: null,
  shutter: null,
  aperture: null,
  focalLength: null,
  takenAt: null,
  gps: null,
  width: null,
  height: null,
  orientation: null,
  previews: [],
  decodable: null,
  decoder: null,
};

/** One file to look at, as it is held. */
export interface LookedFile {
  path: string;
  kind: FileKind;
  folder?: true;
}

/**
 * Reads what is known of held files. What is read is kept, by path, size
 * and when it last changed, until the files are let go (`clear`).
 */
export class Facts {
  private readonly slots = new Slots();
  private readonly known = new Map<string, HeldFacts>();
  /** Chip pictures drawn from a RAW file's preview, by the same key. */
  private readonly pictures = new Map<string, string | null>();
  private readonly run: RunProgram;
  private readonly stat: NonNullable<FactsDeps['stat']>;

  constructor(private readonly deps: FactsDeps) {
    this.run = deps.run ?? runProgram;
    this.stat = deps.stat ?? statFile;
  }

  /** One file's facts: its size at least, if it can be read at all. */
  async of(file: LookedFile, signal: AbortSignal): Promise<HeldFacts> {
    const name = path.basename(file.path);
    const base: HeldFacts = {
      name,
      ext: path.extname(name).slice(1).toLowerCase(),
      kind: file.kind,
      count: 1,
    };
    const info = await this.stat(file.path).catch(() => null);
    if (!info) return base;
    // Installing the reader, or removing it, changes what is known.
    const raw = this.rawReader(file);
    const key = `${file.kind}\0${file.path}\0${info.size}\0${info.mtimeMs}\0${raw ? 'raw' : ''}`;
    const kept = this.known.get(key);
    if (kept) return kept;
    let facts: HeldFacts = { ...base, size: info.size };
    const read = raw ? await this.lookInRaw(raw, file.path, signal) : null;
    if (read) {
      facts = { ...facts, ...read };
    } else if (file.kind === 'image') {
      // Read by macOS's own tool, apart from main: decoding a large picture
      // here would hold up everything else.
      const output = await this.slots.run(() =>
        this.run(SIPS, sipsArgs(file.path), signal),
      );
      if (output) facts = { ...facts, ...parseSips(output.toString('utf8')) };
    } else if (file.kind === 'video' || file.kind === 'audio') {
      const tools = this.deps.ffmpeg();
      const output = tools
        ? await this.slots.run(() =>
            this.run(tools.ffprobe, probeArgs(file.path), signal),
          )
        : null;
      if (output) facts = { ...facts, ...parseProbe(output.toString('utf8')) };
    } else if (file.kind === 'pdf' && this.deps.pdf && !file.folder) {
      facts = { ...facts, ...(await this.lookInPdf(file.path, signal)) };
    }
    // Stopped part way, it is read again next time.
    if (!signal.aborted) this.known.set(key, facts);
    return facts;
  }

  /** The camera RAW reader, for a held RAW file while it is installed. */
  private rawReader(file: LookedFile): RawReader | null {
    const raw = this.deps.raw;
    return raw &&
      file.kind === 'image' &&
      !file.folder &&
      isRawName(path.basename(file.path)) &&
      raw.available()
      ? raw
      : null;
  }

  /** A RAW file's details from the reader; null if it can't say within
   *  LOOK_MS, or fails, so it is looked at as any picture. */
  private async lookInRaw(
    raw: RawReader,
    file: string,
    signal: AbortSignal,
  ): Promise<ReturnType<typeof rawHeldFacts> | null> {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(LOOK_MS)]);
    const found = await this.slots
      .run(async () =>
        stop.aborted ? null : raw.identify(path.resolve(file), stop),
      )
      .catch(() => null);
    return found && !stop.aborted ? rawHeldFacts(found) : null;
  }

  /**
   * A RAW file's picture for the chip, from the JPEG the camera saved in
   * it, the right way up, drawn by `draw` (Quick Look) and kept by path,
   * size and when it changed; null without the reader, or if there is no
   * such JPEG, so it is drawn as any picture.
   */
  async rawPicture(
    file: string,
    signal: AbortSignal,
    draw: (jpeg: string) => Promise<string | null>,
  ): Promise<string | null> {
    const raw = this.rawReader({ path: file, kind: 'image' });
    const info = raw ? await this.stat(file).catch(() => null) : null;
    if (!raw || !info) return null;
    const key = `${file}\0${info.size}\0${info.mtimeMs}`;
    const kept = this.pictures.get(key);
    if (kept !== undefined) return kept;
    const stop = AbortSignal.any([signal, AbortSignal.timeout(LOOK_MS)]);
    let dir: string | null = null;
    try {
      dir = await mkdtemp(path.join(tmpdir(), 'offlane-raw-'));
      const work = dir;
      const drawn = await this.slots.run(async () => {
        if (stop.aborted) return null;
        const taken = path.join(work, 'preview.jpg');
        const preview = await raw.preview(path.resolve(file), taken, stop);
        if (preview.bytes > MAX_PREVIEW_BYTES) return null;
        const handle = await openFile(
          taken,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        const bytes = await readFile(handle).finally(() => handle.close());
        const upright = jpegWithExif(
          bytes,
          exifFromFacts(NOTHING_KNOWN, preview.orientation),
          preview,
        );
        if (!upright) return null;
        const out = path.join(work, 'upright.jpg');
        await writeFile(out, upright, { flag: 'wx' });
        return stop.aborted ? null : draw(out);
      });
      // One stopped or out of time is tried again next time.
      if (!stop.aborted) this.pictures.set(key, drawn);
      return drawn;
    } catch {
      return null;
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** A PDF's pages, and whether it is a scan where the reader told; or
   *  that it is locked. Nothing if the reader can't say within LOOK_MS, or
   *  fails. */
  private async lookInPdf(
    file: string,
    signal: AbortSignal,
  ): Promise<Pick<HeldFacts, 'pages' | 'locked' | 'scanned'>> {
    const read = this.deps.pdf;
    if (!read) return {};
    // As long as a program may take, and no longer than the files are held.
    const stop = AbortSignal.any([signal, AbortSignal.timeout(LOOK_MS)]);
    const found = await this.slots
      .run(async () => (stop.aborted ? null : read(file, stop)))
      .catch(() => null);
    if (!found || stop.aborted) return {};
    if ('locked' in found) return { locked: true };
    if (!Number.isSafeInteger(found.pages) || found.pages <= 0) return {};
    return {
      pages: found.pages,
      locked: false,
      ...(typeof found.scanned === 'boolean' && { scanned: found.scanned }),
    };
  }

  /** A small frame of a video, as a data: URL; null without the toolkit,
   *  or for a file ffmpeg can't read in time. */
  async frame(file: string, signal: AbortSignal): Promise<string | null> {
    const tools = this.deps.ffmpeg();
    if (!tools) return null;
    const jpeg = await this.slots.run(() =>
      this.run(tools.ffmpeg, frameArgs(file), signal),
    );
    return jpeg?.length
      ? `data:image/jpeg;base64,${jpeg.toString('base64')}`
      : null;
  }

  /** What is held was let go: nothing read is kept. */
  clear(): void {
    this.known.clear();
    this.pictures.clear();
  }
}

/** Of many ".ts" files, this many are looked inside; the rest are taken as
 *  plain files. */
const LOOKED_INSIDE = 50;

/** The start of a file; what can't be read in time is taken as empty. */
async function readHead(file: string): Promise<Uint8Array> {
  const handle = await openFile(file, 'r');
  try {
    const head = Buffer.alloc(STREAM_HEAD);
    const { bytesRead } = await handle.read(head, 0, STREAM_HEAD, 0);
    return head.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Each file's kind, looking inside a ".ts", as video is told apart from
 * TypeScript only so. One that can't be read within two seconds (it may be
 * on a server, or still in iCloud) is a plain file.
 */
export async function lookedKinds(
  paths: readonly string[],
  read: (file: string) => Promise<Uint8Array> = readHead,
): Promise<FileKind[]> {
  const slots = new Slots();
  const late = AbortSignal.timeout(LOOK_MS);
  let looked = 0;
  return Promise.all(
    paths.map(async (file) => {
      const name = path.basename(file);
      if (!needsLook(name) || ++looked > LOOKED_INSIDE) return kindOf(name);
      const stream = await Promise.race([
        slots.run(async () =>
          late.aborted ? false : isTransportStream(await read(file)),
        ),
        new Promise<boolean>((resolve) =>
          late.addEventListener('abort', () => resolve(false)),
        ),
      ]).catch(() => false);
      return kindOf(name, stream);
    }),
  );
}

/** What is said of held files as it is learnt: the footer's line, the
 *  facts for later, and a picture for the chip. */
export interface Described {
  details?: string;
  facts?: HeldFacts[];
  thumbnail?: string;
}

/**
 * Looks at held files and tells what it finds as it finds it, until
 * `signal` aborts: one file's facts; of several, the count and total size
 * first, then the facts of the first few. Then the first file's picture: an
 * image's (`picture`), or a video's frame.
 */
export async function describeHeld(
  files: readonly LookedFile[],
  {
    facts,
    signal,
    tell,
    picture,
  }: {
    facts: Facts;
    signal: AbortSignal;
    tell: (found: Described) => void;
    picture?: (file: string) => Promise<string | null>;
  },
): Promise<void> {
  const [first] = files;
  if (!first) return;
  const say = (found: Described) => {
    if (!signal.aborted) tell(found);
  };
  if (files.length === 1) {
    const one = await facts.of(first, signal);
    // A folder's own size says nothing of what is in it.
    say({ details: first.folder ? '' : factsDetails(one), facts: [one] });
  } else {
    const sizes = await Promise.all(
      files.map((file) => facts.of({ ...file, kind: 'file' }, signal)),
    );
    const total = sizes.reduce((sum, { size }) => sum + (size ?? 0), 0);
    const names = files.map((file) => path.basename(file.path));
    say({
      details: factsDetails({
        name: selectionLabel(
          names,
          files.map(({ kind }) => kind),
        ),
        ext: '',
        kind: 'file',
        count: files.length,
        size: total,
      }),
    });
    const looked: HeldFacts[] = [];
    for (const file of files.slice(0, LOOKED_AT)) {
      if (signal.aborted) return;
      looked.push(await facts.of(file, signal));
    }
    say({ facts: looked });
  }
  if (signal.aborted) return;
  // A RAW file's from the camera's own preview where the reader can, as
  // Quick Look doesn't know every camera; else as any picture.
  const thumbnail =
    first.kind === 'image'
      ? ((picture &&
          (await facts.rawPicture(first.path, signal, (jpeg) =>
            picture(jpeg).catch(() => null),
          ))) ??
        (await picture?.(first.path).catch(() => null)))
      : first.kind === 'video'
        ? await facts.frame(first.path, signal)
        : null;
  if (thumbnail) say({ thumbnail });
}
