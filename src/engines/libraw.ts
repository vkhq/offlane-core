// SPDX-License-Identifier: GPL-3.0-or-later
//
// The camera RAW reader: offlane-raw, our own small program over LibRaw,
// which comes with the Media toolkit on Apple silicon. It reads a RAW
// file's details (`identify`), takes out the JPEG the camera saved in it,
// byte for byte (`preview`), and, for a file macOS can't open, renders the
// picture to a 16-bit TIFF (`render`, see images/raw/render.ts).
//
// The program is run with argument lists only, never a shell, each path
// absolute (so none can be read as an option), with a time limit, and is
// sent SIGTERM to stop, which it answers by tidying up and leaving no file.
// What it prints is the file's own words: checked whole (answers.ts), and
// never passed on to the person. What it writes is checked too.
//
// No Electron import: tests give a fake program and a fake runner.
import { constants } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import path from 'node:path';

import { cameraName } from '../../shared/images/camera';
import { run as runProgram } from '../engine/runner';
import {
  MAX_ANSWER,
  parseIdentify,
  parsePreview,
  parseRender,
} from '../images/raw/answers';
import type { RawFacts, RawPreview } from '../images/raw/types';

/** Why the reader couldn't do what it was asked, by kind. */
export type RawErrorCode =
  | 'unsupported'
  | 'damaged'
  | 'too-big'
  | 'cancelled'
  | 'no-preview'
  | 'failed';

/** The reader couldn't read the file, in words a person can read. */
export class RawError extends Error {
  constructor(
    readonly code: RawErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RawError';
  }
}

/** The program's exit codes, as it documents them. */
const EXIT: Record<number, RawErrorCode> = {
  1: 'failed',
  2: 'unsupported',
  3: 'damaged',
  4: 'too-big',
  5: 'cancelled',
  6: 'no-preview',
};

/** How long `identify` may take: it only opens the file. */
const IDENTIFY_MS = 30_000;
/** How long `preview` may take: it copies one picture out. */
const PREVIEW_MS = 60_000;
/** How long `render` may take: as long as the program's own limit on its
 *  time, with room to tidy up. */
const RENDER_MS = 330_000;

/** Kinds of file LibRaw knows the camera of but can't decode yet, by its
 *  own name for how it would, said after the camera's name. */
const KNOWN_KINDS: [RegExp, string][] = [[/nikon_he/i, 'high-efficiency RAW']];

/**
 * The words for `code`, naming the camera where `facts` say which: "LibRaw
 * can’t read this Nikon Z 8 file (high-efficiency RAW) yet."
 */
export function rawWords(code: RawErrorCode, facts?: RawFacts | null): string {
  switch (code) {
    case 'unsupported': {
      const camera = facts ? cameraName(facts.make, facts.model) : null;
      const kind = KNOWN_KINDS.find(([pattern]) =>
        pattern.test(facts?.decoder ?? ''),
      )?.[1];
      return camera
        ? `LibRaw can’t read this ${camera} file${kind ? ` (${kind})` : ''} yet.`
        : 'LibRaw can’t read this camera’s RAW files yet.';
    }
    case 'damaged':
      return 'This file is damaged, or isn’t a camera RAW file.';
    case 'too-big':
      return 'This RAW file is too large to open.';
    case 'cancelled':
      return 'Cancelled';
    case 'no-preview':
      return 'This RAW file has no preview picture in it.';
    default:
      return 'The camera RAW reader couldn’t read this file.';
  }
}

export type RawReaderDeps = {
  /** The program's path; null while it isn't installed. */
  program: () => string | null;
  run?: typeof runProgram;
};

/** A path the program may be given: absolute and plain, so it can never
 *  be read as an option or reach somewhere other than it says. */
function checkPath(file: string) {
  if (
    !path.isAbsolute(file) ||
    path.normalize(file) !== file ||
    file.includes('\0')
  ) {
    throw new RawError('failed', 'Can’t read that file.');
  }
}

/** The bytes every JPEG starts with. */
const JPEG_START = [0xff, 0xd8];

export class RawReader {
  private readonly run: typeof runProgram;

  constructor(private readonly deps: RawReaderDeps) {
    this.run = deps.run ?? runProgram;
  }

  /** Whether the reader is installed. */
  available(): boolean {
    return this.deps.program() !== null;
  }

  /** Runs one command and gives what it printed, or throws in words. */
  private async command(
    args: string[],
    { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs: number },
  ): Promise<string> {
    const program = this.deps.program();
    if (!program) {
      throw new RawError('failed', 'The camera RAW reader isn’t installed.');
    }
    if (signal?.aborted) throw new RawError('cancelled', 'Cancelled');
    const lines: string[] = [];
    let length = 0;
    let overflow = false;
    const result = await this.run(program, args, {
      onStdout: (line) => {
        length += line.length + 1;
        if (length > MAX_ANSWER) overflow = true;
        else lines.push(line);
      },
      // Its progress lines and its one line of why are its own words:
      // neither is passed on.
      signal,
      timeoutMs,
      stopSignal: 'SIGTERM',
    }).catch(() => null);
    if (signal?.aborted) throw new RawError('cancelled', 'Cancelled');
    if (!result) {
      throw new RawError('failed', 'The camera RAW reader couldn’t start.');
    }
    if (result.timedOut) {
      throw new RawError('failed', 'The camera RAW reader took too long.');
    }
    if (result.code !== 0) {
      const code = (result.code !== null && EXIT[result.code]) || 'failed';
      throw new RawError(code, rawWords(code));
    }
    if (overflow) throw new RawError('failed', rawWords('failed'));
    return lines.join('\n');
  }

  /** What the file `file` is, as the reader sees it. */
  async identify(file: string, signal?: AbortSignal): Promise<RawFacts> {
    checkPath(file);
    const facts = parseIdentify(
      await this.command(['identify', file], {
        signal,
        timeoutMs: IDENTIFY_MS,
      }),
    );
    if (!facts) throw new RawError('failed', rawWords('failed'));
    return facts;
  }

  /**
   * Writes the largest JPEG the camera saved in `file` to `out`, a new
   * file, and says what it is. Its bytes are checked against what the
   * program said, and that they are a JPEG; anything short of that is
   * deleted and refused.
   */
  async preview(
    file: string,
    out: string,
    signal?: AbortSignal,
  ): Promise<RawPreview> {
    checkPath(file);
    checkPath(out);
    try {
      const said = parsePreview(
        await this.command(['preview', file, out], {
          signal,
          timeoutMs: PREVIEW_MS,
        }),
      );
      if (!said || !(await isJpegOf(out, said.bytes))) {
        throw new RawError('failed', rawWords('failed'));
      }
      return said;
    } catch (error) {
      // Whatever it left, if anything: the folder is the caller's own.
      await rm(out, { force: true }).catch(() => {});
      throw error;
    }
  }

  /**
   * Renders `file` to `out`, a new file: a 16-bit sRGB TIFF, upright and
   * cropped to the camera's frame, without LibRaw's own brightening. What
   * it says of the picture is given, if it says; the TIFF itself is for
   * the caller to check (tiff16.ts). Anything left behind by a failure is
   * deleted.
   */
  async render(
    file: string,
    out: string,
    signal?: AbortSignal,
  ): Promise<{ width: number; height: number } | null> {
    checkPath(file);
    checkPath(out);
    try {
      const said = parseRender(
        await this.command(['render', file, out], {
          signal,
          timeoutMs: RENDER_MS,
        }),
      );
      if (said === undefined) throw new RawError('failed', rawWords('failed'));
      return said;
    } catch (error) {
      await rm(out, { force: true }).catch(() => {});
      throw error;
    }
  }
}

/** Whether `file` is a plain file of `bytes` bytes that starts as a JPEG
 *  does. Opened without following a link. */
async function isJpegOf(file: string, bytes: number): Promise<boolean> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return false;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== bytes || bytes < 4) return false;
    const start = Buffer.alloc(2);
    await handle.read(start, 0, 2, 0);
    return JPEG_START.every((byte, at) => start[at] === byte);
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Where the installed reader is, as compose.ts sets it once the toolkits
 *  are known; none until then. */
let findProgram: () => string | null = () => null;

/** Tells the readers made by `installedRawReader` where the program is. */
export function setRawProgram(find: () => string | null): void {
  findProgram = find;
}

/** The reader as installed now: the Media toolkit's offlane-raw, looked up
 *  again on every run, so installing or removing it applies at once. */
export const installedRawReader = (run?: typeof runProgram) =>
  new RawReader({ program: () => findProgram(), run });

/** The reader where it can be had, a Mac with Apple silicon, installed or
 *  not; null on any other, where nothing should say it would help. */
export const offeredRawReader = () =>
  process.platform === 'darwin' && process.arch === 'arm64'
    ? installedRawReader()
    : null;
