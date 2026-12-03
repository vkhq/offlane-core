// SPDX-License-Identifier: GPL-3.0-or-later
//
// BiRefNet Lite, the downloaded engine Remove Background can run on in
// place of macOS's own subject lifting. It answers the same request as the
// Mac helper's `lift-subject`, with the same result, so the tool's handler
// doesn't know which engine cut its picture out.
//
// The work: sharp stretches the picture to the model's square and writes
// its colours, normalised as the model's preprocessor file says, as a file
// of floats; the downloaded `ort-run` runs the model on it in a process of
// its own and writes the model's answer the same way; that answer becomes
// a mask, which sharp scales back to the picture's size and uses as the
// picture's alpha. Nothing of ONNX Runtime is loaded into the app, so a
// crash or a hang in it costs that one picture.
//
// The program and the model are asked of the installed parts by name and
// checked against the hashes they were installed with before use; neither
// path ever leaves main. One picture runs at a time: each run uses every
// core and over a gigabyte of memory, so two at once would only be slower.
//
// No Electron import: tests drive it with a fake `ort-run`.
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import sharp, { type Metadata } from 'sharp';

import {
  type ModelInput,
  inputShape,
  maskFromOutput,
  maskHasSubject,
  outputFits,
  planarInput,
  readPreprocessor,
} from '../../shared/images/birefnet';
import { subjectBox } from '../../shared/images/cutout';
import { checkHelperRequest } from '../../shared/helper/checks';
import type {
  HelperCommand,
  HelperRequests,
  HelperResults,
} from '../../shared/helper/protocol';
import type { HelperRun, HelperRunOptions } from '../helper/run';
import { maxPixels } from '../images/plan';
import { EngineError } from './index';
import { stopChild } from '../signal';

/** The parts BiRefNet Lite is made of, and the files of theirs it uses,
 *  as the releases publish them. */
export const BIREFNET = {
  program: 'onnxruntime',
  runner: 'bin/ort-run',
  model: 'birefnet-lite',
  weights: 'birefnet-lite.onnx',
  preprocessor: 'birefnet-lite-preprocessor_config.json',
} as const;

export type SubjectEngineDeps = {
  /** The absolute path of one of an installed part's files, once checked
   *  against its hash; null if it isn't installed or has changed. */
  file: (part: string, relative: string) => Promise<string | null>;
  /** Whether every file of an installed part is as installed: the
   *  program's library is loaded by it, never named here. */
  verify: (part: string) => Promise<boolean>;
  /** Added to the program's small environment (tests choose a fake's
   *  answers this way). */
  env?: Record<string, string>;
  /** How long one picture may take, in ms. */
  timeoutMs?: number;
  /** How long the program has to end after SIGTERM before it is killed. */
  graceMs?: number;
};

/** About 25 s on Apple silicon's CPU for one picture; a slow or busy Mac
 *  gets ample room before the run is stopped. */
const TIMEOUT_MS = 5 * 60_000;

/** Bytes of the program's output and of its preprocessor file read. */
const MOST_PRINTED = 64 * 1024;
const STDERR_KEPT = 4096;

/** sharp's limit on any one step, in seconds. */
const SHARP_SECONDS = 120;

const notDownloaded =
  'BiRefNet Lite isn’t downloaded, or its files have changed. Download it again in Settings › Engines.';
const notUnderstood =
  'BiRefNet Lite’s files aren’t the ones expected. Download it again in Settings › Engines.';
const failed = 'BiRefNet Lite couldn’t cut out the subject of this picture.';
const tooLong = 'BiRefNet Lite took too long to cut out this picture.';
const unreadable = 'BiRefNet Lite couldn’t read this picture.';
const cancelled = 'Cancelled';

/** Why the model's run gave no answer: its words are the person's; what
 *  the program wrote to stderr is kept with it for debugging, never shown
 *  or written to the console, as it may name the person's folders. */
export class ModelError extends EngineError {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
    this.name = 'ModelError';
  }
}

/** The variables the program is given: none of main's but these. */
const PASSED_ON = ['HOME', 'TMPDIR'];

/** Reads `file`, refusing one longer than `most` bytes. */
async function readSmall(file: string, most: number): Promise<Buffer | null> {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile() || info.size > most) return null;
  return readFile(file).catch(() => null);
}

/** sharp's options for every read here: the image worker's pixel limit,
 *  and a damaged file refused. */
const reading = { limitInputPixels: maxPixels, failOn: 'truncated' } as const;

/**
 * Runs `ort-run` once: the model on `input`, its answer to `output`.
 * Resolves with what it printed; rejects with the person's words if it
 * fails, takes too long or is cancelled.
 */
function runModel(
  program: string,
  args: string[],
  deps: SubjectEngineDeps,
  signal: AbortSignal | undefined,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const env: Record<string, string> = { PATH: '/usr/bin:/bin' };
    for (const name of PASSED_ON) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    Object.assign(env, deps.env);

    let child: ChildProcess;
    try {
      child = spawn(program, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      reject(new EngineError(notDownloaded));
      return;
    }
    let printed = '';
    let stderr = '';
    let settled = false;
    const finish = (outcome: string | EngineError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (child.exitCode === null && child.signalCode === null) {
        try {
          stopChild(child, 'SIGTERM');
        } catch {
          // Already gone.
        }
        // One that won't stop when asked is made to.
        const force = setTimeout(() => {
          try {
            stopChild(child, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }, deps.graceMs ?? 2000);
        force.unref();
        child.once('close', () => clearTimeout(force));
      }
      if (typeof outcome === 'string') resolve(outcome);
      else reject(new ModelError(outcome.message, stderr));
    };
    const onAbort = () => finish(new EngineError(cancelled));
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(
      () => finish(new EngineError(tooLong)),
      deps.timeoutMs ?? TIMEOUT_MS,
    );

    child.stdout?.on('data', (chunk: Buffer) => {
      printed += chunk.toString('utf8');
      if (printed.length > MOST_PRINTED) finish(new EngineError(failed));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_KEPT);
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      // Once started, an error is only ever about signalling it.
      if (child.pid !== undefined) return;
      const missing = ['ENOENT', 'EACCES', 'ENOEXEC', 'ENOTDIR'];
      finish(
        new EngineError(
          missing.includes(error.code ?? '') ? notDownloaded : failed,
        ),
      );
    });
    // "close", not "exit": it waits until what it printed is read.
    child.once('close', (code) => {
      finish(code === 0 ? printed : new EngineError(failed));
    });
    // Should the abort have come before the listener was added.
    if (signal?.aborted) onAbort();
  });
}

/** The picture's size, and its colours stretched to the model's square as
 *  the model reads them. */
async function modelInput(
  image: string,
  input: ModelInput,
): Promise<{ width: number; height: number; floats: Uint8Array }> {
  let meta: Metadata;
  try {
    meta = await sharp(image, reading).metadata();
  } catch {
    throw new EngineError(unreadable);
  }
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (!width || !height) throw new EngineError(unreadable);
  // A see-through picture is seen over white, as a person would see it;
  // its own transparency is kept in what is written (see cutOut).
  const { data, info } = await sharp(image, reading)
    .timeout({ seconds: SHARP_SECONDS })
    .flatten({ background: '#ffffff' })
    .toColourspace('srgb')
    .resize({
      width: input.width,
      height: input.height,
      fit: 'fill',
      kernel: 'linear',
    })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const floats = planarInput(data, info.channels, input);
  if (!floats) throw new EngineError(unreadable);
  return { width, height, floats };
}

/**
 * The picture at `image` with `mask` (the model's square, a byte a pixel)
 * scaled to its size and taken as its alpha, where the picture was opaque:
 * what it already had see-through stays so. Cut down to the subject if
 * `crop`. A PNG, with its size.
 */
async function cutOut(
  image: string,
  mask: Uint8Array,
  input: ModelInput,
  size: { width: number; height: number },
  crop: boolean,
): Promise<{ png: Buffer; width: number; height: number }> {
  const { width, height } = size;
  const scaled = await sharp(mask, {
    raw: { width: input.width, height: input.height, channels: 1 },
  })
    .resize({ width, height, fit: 'fill', kernel: 'linear' })
    .png({ compressionLevel: 1 })
    .toBuffer();
  // Black, with the mask as its alpha: laid "dest-in" over the picture,
  // it keeps each pixel's colour and multiplies its alpha by the mask's.
  const stencil = await sharp({
    create: { width, height, channels: 3, background: '#000000' },
    limitInputPixels: maxPixels,
  })
    .joinChannel(scaled)
    .png({ compressionLevel: 1 })
    .toBuffer();
  let png = await sharp(image, reading)
    .timeout({ seconds: SHARP_SECONDS })
    .ensureAlpha()
    .composite([{ input: stencil, blend: 'dest-in' }])
    .png({ compressionLevel: 1 })
    .toBuffer();
  if (!crop) return { png, width, height };

  const alpha = await sharp(png, reading)
    .extractChannel(3)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const box = subjectBox(
    alpha.data,
    alpha.info.width,
    alpha.info.height,
    alpha.info.channels,
  );
  if (!box) return { png, width, height };
  png = await sharp(png, reading)
    .extract(box)
    .png({ compressionLevel: 1 })
    .toBuffer();
  return { png, width: box.width, height: box.height };
}

/** `turn`, or "Cancelled" as soon as `signal` is aborted, so a picture
 *  waiting for another's run to end is cancelled at once. */
function whileWaiting<T>(turn: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return turn;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new EngineError(cancelled));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    turn.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

/**
 * BiRefNet Lite as an engine: `lift-subject` as the Mac helper answers it,
 * with one mask of everything in front (counted as one subject, or none).
 * Nothing is written when nothing is found. Any other command is refused.
 */
export class SubjectEngine {
  /** The run before this one, so one runs at a time. */
  private line: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: SubjectEngineDeps) {}

  run: HelperRun = <C extends HelperCommand>(
    command: C,
    request: HelperRequests[C],
    options: HelperRunOptions = {},
  ): Promise<HelperResults[C]> => {
    if (command !== 'lift-subject') {
      return Promise.reject(
        new EngineError('BiRefNet Lite can’t do that here.'),
      );
    }
    const turn = this.line.then(() =>
      this.lift(request as HelperRequests['lift-subject'], options),
    );
    // The next waits for this one however it ends; it starts nothing if
    // it was cancelled meanwhile.
    this.line = turn.catch(() => {});
    return whileWaiting(turn, options.signal) as Promise<HelperResults[C]>;
  };

  private async lift(
    raw: HelperRequests['lift-subject'],
    options: HelperRunOptions,
  ): Promise<HelperResults['lift-subject']> {
    const { signal, onProgress } = options;
    // Checked as the helper's runner checks it: absolute paths, and never
    // written over the picture it reads.
    const request = checkHelperRequest('lift-subject', raw);
    if (!request) {
      throw new EngineError('The request to BiRefNet Lite was turned away.');
    }
    const stopIfCancelled = () => {
      if (signal?.aborted) throw new EngineError(cancelled);
    };
    stopIfCancelled();

    const [runner, weights, preprocessor, complete] = await Promise.all([
      this.deps.file(BIREFNET.program, BIREFNET.runner),
      this.deps.file(BIREFNET.model, BIREFNET.weights),
      this.deps.file(BIREFNET.model, BIREFNET.preprocessor),
      this.deps.verify(BIREFNET.program),
    ]);
    if (!runner || !weights || !preprocessor || !complete) {
      throw new EngineError(notDownloaded);
    }
    let input: ModelInput | null = null;
    try {
      const text = await readSmall(preprocessor, MOST_PRINTED);
      input = text ? readPreprocessor(JSON.parse(text.toString('utf8'))) : null;
    } catch {
      input = null;
    }
    if (!input) throw new EngineError(notUnderstood);
    stopIfCancelled();

    const picture = await modelInput(request.image, input);
    stopIfCancelled();
    onProgress?.(0.1);

    // The floats go in a folder of their own beside the result, removed
    // however the run ends.
    const work = await mkdtemp(path.join(path.dirname(request.out), '.model-'));
    try {
      const given = path.join(work, 'input.f32');
      const answer = path.join(work, 'output.f32');
      await writeFile(given, picture.floats, { flag: 'wx' });
      // How long the model takes can't be told as it runs.
      onProgress?.(null);
      const printed = await runModel(
        runner,
        [weights, given, inputShape(input), answer],
        this.deps,
        signal,
      );
      stopIfCancelled();
      if (!outputFits(printed, input)) throw new EngineError(notUnderstood);
      const pixels = input.width * input.height;
      const bytes = await readSmall(answer, pixels * 4);
      const mask = bytes ? maskFromOutput(bytes, pixels) : null;
      if (!mask) throw new EngineError(failed);
      onProgress?.(0.9);
      if (!maskHasSubject(mask)) {
        return { width: picture.width, height: picture.height, subjects: 0 };
      }
      const made = await cutOut(
        request.image,
        mask,
        input,
        picture,
        request.crop,
      );
      stopIfCancelled();
      // Never over a file already there, nor through a link put in its
      // place.
      await writeFile(request.out, made.png, { flag: 'wx' });
      onProgress?.(1);
      return { width: made.width, height: made.height, subjects: 1 };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}
