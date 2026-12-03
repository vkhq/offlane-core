// SPDX-License-Identifier: GPL-3.0-or-later
//
// Text recognition on Tesseract, the downloaded engine: what Extract Text
// and the searchable PDF run when it is chosen, answering as macOS's engine
// does (each picture's lines, with boxes), so neither tool knows which ran.
//
// Each run gets a folder of its own in the system's temporary folder: the
// language files it reads, linked from where they are installed once each
// has been checked against its hash, and each picture as a PNG, the only
// kind the Tesseract we build reads (others are copied as PNG by the image
// worker first, so a picture that crashes libvips takes only the worker).
// Tesseract is then run once a picture, in a process of its own, with
// argument lists only, and the folder is deleted at the end, whatever
// happened. Its own words go to the error's log, never to the person.
//
// No Electron import: tests pass a fake `tesseract` and fake parts.
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type {
  HelperCommand,
  HelperRequests,
  HelperResults,
  RecognizedLine,
} from '../../shared/helper/protocol';
import {
  languageParts,
  linesFromTsv,
  runLanguages,
  tessdataPart,
  tesseractArgs,
  tesseractChoices,
  tesseractFailure,
  tesseractTag,
} from '../../shared/text/tesseract';
import { run as runProgram } from '../engine/runner';
import {
  HelperError,
  type HelperRun,
  type HelperRunOptions,
} from '../helper/run';
import { imageRunner } from '../images/pool';
import type { PublishedPart } from '../toolkits/parts';
import { publishedParts } from '../toolkits/publishedParts';
import { EngineError } from './index';
import type { InstalledEngines } from './installed';

/** The program part, and its program inside it. */
const PROGRAM = 'tesseract';
const PROGRAM_FILE = 'bin/tesseract';

/** How long Tesseract may take over one picture: a full page read with
 *  several languages' better files takes a while on an older Mac. */
const PICTURE_TIMEOUT_MS = 5 * 60_000;

/** The most Tesseract may print for one picture: far more than a page of
 *  the smallest print gives (about 60 bytes a word). */
const MAX_TSV_BYTES = 32 * 1024 * 1024;

/** The bytes every PNG starts with. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export type TesseractDeps = {
  /** The installed parts and their checked files: the app's own. */
  parts: Pick<InstalledEngines, 'installed' | 'file'>;
  /** Every published part; tests give their own. */
  catalog?: readonly PublishedPart[];
  /** Copies the picture `input` as a PNG into the empty folder `dir`, and
   *  gives its path: the image worker, unless tests give their own. */
  toPng?: (input: string, dir: string, signal: AbortSignal) => Promise<string>;
  /** Runs a program; tests may watch it. */
  run?: typeof runProgram;
  /** Where each run's folder is made: the system's temporary folder. */
  tmp?: string;
  /** How long one picture may take, in ms. */
  timeoutMs?: number;
};

/** The image worker's copy of `input` as a PNG, made in `dir`. */
async function workerPng(
  input: string,
  dir: string,
  signal: AbortSignal,
): Promise<string> {
  const result = await imageRunner().run(
    {
      input: path.resolve(input),
      dir: path.resolve(dir),
      op: { kind: 'convert', format: 'png' },
    },
    { signal },
  );
  if (!result.file) throw new Error('The image worker made no picture.');
  return result.file;
}

/** Whether `file` is a PNG, from its first bytes. Opened without waiting,
 *  so a pipe named like a picture is never waited on; anything that isn't
 *  a plain file isn't one. */
async function isPng(file: string): Promise<boolean> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) return false;
      const start = Buffer.alloc(PNG_SIGNATURE.length);
      const { bytesRead } = await handle.read(start, 0, start.length, 0);
      return (
        bytesRead === start.length &&
        PNG_SIGNATURE.every((byte, at) => start[at] === byte)
      );
    } finally {
      await handle.close().catch(() => {});
    }
  } catch {
    return false;
  }
}

const cancelled = () => new HelperError('cancelled', 'Cancelled.');

export class Tesseract {
  private readonly catalog: readonly PublishedPart[];

  constructor(private readonly deps: TesseractDeps) {
    this.catalog = (deps.catalog ?? publishedParts).filter(
      (part) => part.program === PROGRAM && tessdataPart(part.id) !== null,
    );
  }

  /** Which installed part each language is read with, by code; null while
   *  Tesseract itself isn't installed. Read from disk each time, so a part
   *  added or removed counts at once. */
  private languageFiles(): Map<string, string> | null {
    if (!this.deps.parts.installed(PROGRAM)) return null;
    return languageParts(
      this.catalog
        .filter((part) => this.deps.parts.installed(part.id))
        .map((part) => part.id),
    );
  }

  /** The languages Tesseract reads now, as the app's codes, for its
   *  Language option: those downloaded; null while it isn't. */
  languages(): string[] | null {
    const files = this.languageFiles();
    return files ? tesseractChoices(files.keys()) : null;
  }

  /** The requests Tesseract answers, as the helper would: text
   *  recognition only. */
  readonly run: HelperRun = <C extends HelperCommand>(
    command: C,
    request: HelperRequests[C],
    options?: HelperRunOptions,
  ): Promise<HelperResults[C]> => {
    if (command !== 'recognize-text') {
      return Promise.reject(new EngineError('Tesseract can’t do that.'));
    }
    return this.recognize(
      request as HelperRequests['recognize-text'],
      options,
    ) as Promise<HelperResults[C]>;
  };

  /**
   * Reads the text in each of `request.images`, in their order, in the
   * languages asked for (or, for 'auto', English and every other language
   * downloaded). Fails as the helper would, by code, so a tool's words for
   * it are the same on either engine.
   */
  async recognize(
    request: HelperRequests['recognize-text'],
    options: HelperRunOptions = {},
  ): Promise<HelperResults['recognize-text']> {
    const { signal, onProgress } = options;
    const program = await this.deps.parts.file(PROGRAM, PROGRAM_FILE);
    if (!program) {
      throw new EngineError(
        'Tesseract isn’t downloaded any more. Choose another engine under Engine.',
      );
    }
    const languages = this.languageFiles() ?? new Map<string, string>();
    const codes = runLanguages(request.languages, new Set(languages.keys()));
    if (!codes) {
      throw new HelperError(
        'language-missing',
        'A language asked for has no file downloaded.',
      );
    }
    const folder = await mkdtemp(
      path.join(this.deps.tmp ?? os.tmpdir(), 'offlane-tesseract-'),
    );
    try {
      const tessdata = path.join(folder, 'tessdata');
      await mkdir(tessdata);
      for (const code of codes) {
        const id = languages.get(code) ?? '';
        const file = await this.deps.parts.file(id, `${code}.traineddata`);
        if (!file && !this.deps.parts.installed(id)) {
          throw new HelperError(
            'language-missing',
            `The file for ${code} was removed.`,
          );
        }
        if (!file) {
          // Damaged or changed since: the person's to fix, not the
          // language's, so said in words rather than by code.
          throw new EngineError(
            'A Tesseract language file isn’t on this Mac as it was downloaded. Download it again in Settings › Engines.',
          );
        }
        await symlink(file, path.join(tessdata, `${code}.traineddata`));
      }
      const language = codes.length === 1 ? tesseractTag(codes[0]) : null;
      const pages: HelperResults['recognize-text']['pages'] = [];
      onProgress?.(0);
      for (const [index, image] of request.images.entries()) {
        if (signal?.aborted) throw cancelled();
        const place = path.join(folder, `picture-${index}`);
        const png = await this.png(image, place, signal);
        try {
          const lines = await this.read(program, png, tessdata, codes, signal);
          pages.push({ lines, language });
        } finally {
          // Each copy goes once read, so a long scan doesn't fill the disk.
          await rm(place, { recursive: true, force: true }).catch(() => {});
          await rm(`${place}.png`, { force: true }).catch(() => {});
        }
        onProgress?.((index + 1) / request.images.length);
      }
      return { pages };
    } finally {
      await rm(folder, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * The picture `image` as a PNG of the run's own: linked under a plain
   * name if it is one (so its own name, whatever it holds, is never given
   * to Tesseract), else copied as one by the image worker into `place`.
   */
  private async png(
    image: string,
    place: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    if (!path.isAbsolute(image)) {
      throw new HelperError('unreadable', 'A path must be absolute.');
    }
    if (await isPng(image)) {
      const linked = `${place}.png`;
      await symlink(image, linked);
      return linked;
    }
    await mkdir(place);
    const own = new AbortController();
    const stop = () => own.abort();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      const made = await (this.deps.toPng ?? workerPng)(
        image,
        place,
        own.signal,
      );
      // Only a file in the folder it was given counts.
      if (path.dirname(path.resolve(made)) !== place) {
        throw new Error('The PNG was made somewhere else.');
      }
      return path.resolve(made);
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      throw new HelperError(
        'unreadable',
        `The picture couldn’t be copied as a PNG: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }

  /** The lines Tesseract reads in the PNG `png`, in a process of its own. */
  private async read(
    program: string,
    png: string,
    tessdata: string,
    codes: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<RecognizedLine[]> {
    if (signal?.aborted) throw cancelled();
    const own = new AbortController();
    const stop = () => own.abort();
    signal?.addEventListener('abort', stop, { once: true });
    const rows: string[] = [];
    let bytes = 0;
    let tooMuch = false;
    try {
      const result = await (this.deps.run ?? runProgram)(
        program,
        tesseractArgs(png, tessdata, codes),
        {
          signal: own.signal,
          timeoutMs: this.deps.timeoutMs ?? PICTURE_TIMEOUT_MS,
          cwd: path.dirname(tessdata),
          onStdout: (line) => {
            if (tooMuch) return;
            bytes += line.length + 1;
            if (bytes > MAX_TSV_BYTES) {
              tooMuch = true;
              own.abort();
              return;
            }
            rows.push(line);
          },
        },
      ).catch((error: unknown) => {
        // It couldn't be started at all.
        throw new HelperError(
          'failed',
          `Tesseract couldn’t be started: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      if (signal?.aborted) throw cancelled();
      if (tooMuch) {
        throw new HelperError('too-long', 'Tesseract found too much text.');
      }
      const said = result.stderrTail.slice(-5).join('\n');
      if (result.timedOut) {
        throw new HelperError('failed', 'Tesseract took too long.', said);
      }
      if (result.code !== 0) {
        throw new HelperError(
          tesseractFailure(result.stderrTail),
          `Tesseract ended with ${result.code}.`,
          said,
        );
      }
      return linesFromTsv(rows.join('\n'));
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }
}
