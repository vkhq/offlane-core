// SPDX-License-Identifier: GPL-3.0-or-later
//
// Whisper, the downloaded engine for speech: whisper.cpp's `whisper-cli`
// with the model chosen, run in a process of its own for each request and
// ended after it, as the Mac helper is. It answers the same two requests
// macOS's speech engine does, the same way, so Transcribe and Burn In
// Subtitles need nothing of their own for it: whether a language can be
// heard, and the lines heard in a sound, each as it is heard.
//
// The program and the model are asked of the installed parts by name, and
// only once checked against the hash they were installed with; nothing
// else is run. The program is given a small environment of its own and a
// folder of its own for its JSON, removed when it ends, however it ends.
// Everything it prints is untrusted: lines are read with shared/whisper.ts
// and anything else is passed over. One runs at a time, as each holds its
// whole model in memory; the rest wait their turn.
//
// No Electron import: tests run a fake `whisper-cli`.
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { engineDefinition } from '../../shared/engines';
import {
  type HelperCommand,
  type HelperRequests,
  type HelperResults,
  LONGEST_TIMEOUT_MS,
} from '../../shared/helper/protocol';
import type { Segment } from '../../shared/text/subtitles';
import {
  MAX_SEGMENTS,
  MAX_WHISPER_FULL_JSON,
  MAX_WHISPER_JSON,
  MAX_WHISPER_LINE,
  WHISPER_ALIGNMENT,
  readWhisperJson,
  readWhisperLine,
  readWhisperWords,
  whisperArgs,
  whisperCode,
} from '../../shared/whisper';
import { vocabularyPrompt } from '../../shared/launcher/speakText';
import type { PublishedPart } from '../toolkits/parts';
import { publishedParts } from '../toolkits/publishedParts';
import type { HelperRun, HelperRunOptions } from '../helper/run';
import { EngineError } from './index';
import { stopChild } from '../signal';

export type WhisperDeps = {
  /** An installed part's file, once checked against its hash; null when
   *  it isn't installed, or isn't as it was installed. */
  file: (part: string, relative: string) => Promise<string | null>;
  /** Every published part, for the names of the program and models;
   *  tests give their own. */
  catalog?: readonly PublishedPart[];
  /** Where each run's own folder is made. */
  tmpdir?: () => string;
  /** How long a run may take, in place of its own reckoning (tests). */
  timeoutMs?: number;
  /** How long it has to end after SIGTERM before it is killed. */
  graceMs?: number;
};

/** Characters of stderr kept for logs. */
const STDERR_KEPT = 4096;

/** The variables `whisper-cli` is given: enough for macOS to find a
 *  temporary folder and its graphics, and nothing else of main's. */
const PASSED_ON = ['HOME', 'TMPDIR', 'USER', 'LANG'];

/**
 * How long hearing `seconds` of sound may take before it is stopped:
 * loading the model, then up to three times the sound's length (the
 * largest model on a busy Mac's processor), and as long as anything may
 * when its length isn't known.
 */
export function whisperTimeoutMs(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return LONGEST_TIMEOUT_MS;
  }
  return Math.min(LONGEST_TIMEOUT_MS, Math.ceil(120_000 + 3000 * seconds));
}

/** Splits text into lines as it comes, on a line break or a carriage
 *  return; a line longer than can be read is passed over whole. */
function lineSplitter(onLine: (line: string) => void) {
  let carry = '';
  let skipping = false;
  return {
    push(chunk: string) {
      const pieces = (carry + chunk).split(/\r\n|\r|\n/);
      carry = pieces.pop() ?? '';
      for (const piece of pieces) {
        if (!skipping) onLine(piece);
        skipping = false;
      }
      if (carry.length > MAX_WHISPER_LINE) {
        carry = '';
        skipping = true;
      }
    },
    end() {
      if (!skipping && carry) onLine(carry);
      carry = '';
    },
  };
}

/** A listener of the caller's, which must not stop the run if it throws. */
function tell<T>(listener: ((value: T) => void) | undefined, value: T) {
  try {
    listener?.(value);
  } catch {
    // The caller's own mistake; the run carries on.
  }
}

export class Whisper {
  /** Runs waiting for the one before them to end. */
  private turn: Promise<void> = Promise.resolve();
  private readonly catalog: readonly PublishedPart[];

  constructor(private readonly deps: WhisperDeps) {
    this.catalog = deps.catalog ?? publishedParts;
  }

  /** The requests engine `engineId` (one of the Whisper models) answers,
   *  as the helper would; null for an engine that isn't Whisper. */
  runner(engineId: string): HelperRun | null {
    const engine = engineDefinition('speech', engineId);
    const [program, model] = engine?.parts ?? [];
    if (!engine?.languages || program !== 'whisper-cpp' || !model) {
      return null;
    }
    const languages = engine.languages;
    const name = engine.name;
    const run = async <C extends HelperCommand>(
      command: C,
      request: HelperRequests[C],
      options: HelperRunOptions = {},
    ): Promise<HelperResults[C]> => {
      if (command === 'speech-language') {
        const { language } = request as HelperRequests['speech-language'];
        // Every language a model hears comes in it: none is downloaded on
        // its own.
        const status =
          typeof language === 'string' && whisperCode(language, languages)
            ? 'installed'
            : 'unsupported';
        return { status } as HelperResults[C];
      }
      if (command === 'transcribe') {
        return (await this.transcribe(
          { name, program, model, languages },
          request as HelperRequests['transcribe'],
          options,
        )) as HelperResults[C];
      }
      throw new EngineError(`${name} can’t do that here.`);
    };
    return run;
  }

  /** An installed file of part `id`: its program called `program`, or
   *  else, for a model, its first file. */
  private async partFile(id: string, program?: string) {
    const part = this.catalog.find((one) => one.id === id);
    const relative = program ? part?.programs?.[program] : part?.contents[0];
    return relative ? this.deps.file(id, relative) : null;
  }

  /** Waits for the run before to end, or for `signal`; gives back what
   *  ends this one's turn. */
  private async waitTurn(signal: AbortSignal | undefined) {
    let release = () => {};
    const mine = new Promise<void>((resolve) => (release = resolve));
    const before = this.turn;
    this.turn = before.then(() => mine);
    let stopWaiting = () => {};
    const aborted = new Promise<void>((resolve) => {
      stopWaiting = resolve;
      if (signal?.aborted) resolve();
      signal?.addEventListener('abort', stopWaiting, { once: true });
    });
    await Promise.race([before, aborted]);
    signal?.removeEventListener('abort', stopWaiting);
    if (signal?.aborted) {
      // Its place passes on once the one before has gone, so no two ever
      // run at once.
      before.then(release, release);
      throw new EngineError('Cancelled.');
    }
    return release;
  }

  private async transcribe(
    engine: {
      name: string;
      program: string;
      model: string;
      languages: readonly string[];
    },
    request: HelperRequests['transcribe'],
    options: HelperRunOptions,
  ): Promise<HelperResults['transcribe']> {
    const { name } = engine;
    const language =
      typeof request.language === 'string'
        ? whisperCode(request.language, engine.languages)
        : null;
    if (!language) {
      throw new EngineError(`${name} can’t hear that language.`);
    }
    if (typeof request.audio !== 'string' || !path.isAbsolute(request.audio)) {
      throw new EngineError(`${name} couldn’t read the sound.`);
    }
    const release = await this.waitTurn(options.signal);
    let folder: string | null = null;
    try {
      // Asked for only now: a file changed since it was checked is checked
      // again, and the run before may have been a long one.
      const program = await this.partFile(engine.program, 'whisper-cli');
      const model = await this.partFile(engine.model);
      if (!program || !model) {
        throw new EngineError(
          `${name} isn’t downloaded, or its files have changed. Download it again in Settings › Engines.`,
        );
      }
      // Checking a model's hash the first time takes a while.
      if (options.signal?.aborted) throw new EngineError('Cancelled.');
      folder = await fs.mkdtemp(
        path.join(this.deps.tmpdir?.() ?? tmpdir(), 'offlane-whisper-'),
      );
      const out = path.join(folder, 'heard');
      const words = request.words === true;
      const streamed = await this.spawnWhisper(
        name,
        program,
        whisperArgs({
          model,
          audio: request.audio,
          language,
          out,
          prompt: vocabularyPrompt(request.vocabulary ?? []),
          ...(words && { words: WHISPER_ALIGNMENT[engine.model] ?? '' }),
        }),
        folder,
        options,
      );
      const bytes = await this.readJson(`${out}.json`, words);
      const json = bytes ? readWhisperJson(bytes.toString('utf8')) : null;
      if (words && bytes) {
        // Read as single bytes, as a letter may be split over two pieces.
        const heard = readWhisperWords(
          bytes.toString('latin1'),
          language === 'auto' ? (json?.language ?? '') : language,
        );
        if (heard && heard.words.length > 0) tell(options.onWords, heard.words);
      }
      if (!json && streamed.length === 0) {
        throw new EngineError(
          `${name} couldn’t transcribe this file. Try again, or choose another engine under Engine.`,
        );
      }
      // Its lines as printed went to the card as they came; where none
      // could be read so, those of its file are the transcript.
      if (streamed.length === 0) {
        for (const segment of json?.segments ?? []) {
          tell(options.onSegment, segment);
        }
      }
      const segments = streamed.length > 0 ? streamed : (json?.segments ?? []);
      tell(options.onProgress, 1);
      return {
        language:
          json?.language ??
          (language === 'auto' ? '' : (request.language as string)),
        seconds:
          options.inputSeconds ??
          segments.reduce((most, one) => Math.max(most, one.end), 0),
      };
    } finally {
      if (folder) await fs.rm(folder, { recursive: true, force: true });
      release();
    }
  }

  /** The bytes of the JSON `whisper-cli` wrote, read if it is there and
   *  not too big: larger when it is the full one, with every word. */
  private async readJson(file: string, full: boolean) {
    const stat = await fs.stat(file).catch(() => null);
    const most = full ? MAX_WHISPER_FULL_JSON : MAX_WHISPER_JSON;
    if (!stat?.isFile() || stat.size > most) return null;
    return fs.readFile(file).catch(() => null);
  }

  /**
   * Runs `whisper-cli` to its end; gives back the lines it printed as it
   * heard them, each passed on as it came. Refused, in words, when it
   * couldn't start, stopped with an error, took too long or was
   * cancelled; it is killed in each case.
   */
  private spawnWhisper(
    name: string,
    program: string,
    args: string[],
    cwd: string,
    options: HelperRunOptions,
  ): Promise<Segment[]> {
    const { signal } = options;
    const env: Record<string, string> = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    };
    for (const one of PASSED_ON) {
      const value = process.env[one];
      if (value !== undefined) env[one] = value;
    }
    return new Promise((resolve, reject) => {
      const segments: Segment[] = [];
      let stderr = '';
      let settled = false;
      let child: ChildProcess;
      // While the model loads, how far along isn't known.
      tell(options.onProgress, null);

      const stop = () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        try {
          stopChild(child, 'SIGTERM');
        } catch {
          // Already gone.
        }
        const force = setTimeout(() => {
          try {
            stopChild(child, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }, this.deps.graceMs ?? 2000);
        force.unref();
        child.once('close', () => clearTimeout(force));
      };
      const fail = (words: string, started = true) => {
        if (settled) return;
        settled = true;
        cleanUp();
        // What it wrote to stderr goes with the error, never the console.
        const error = new EngineError(words, stderr);
        if (!started) {
          reject(error);
          return;
        }
        stop();
        // Gone before the promise is let go, so its folder can be removed
        // and the next run can start.
        if (child.exitCode !== null || child.signalCode !== null) {
          reject(error);
        } else {
          child.once('close', () => reject(error));
        }
      };
      const onAbort = () => fail('Cancelled.');
      const timer = setTimeout(
        () => fail(`${name} took too long. Try a shorter file.`),
        this.deps.timeoutMs ?? whisperTimeoutMs(options.inputSeconds),
      );
      const cleanUp = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };

      try {
        child = spawn(program, args, {
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        settled = true;
        cleanUp();
        reject(new EngineError(`${name} couldn’t start on this Mac.`));
        return;
      }
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });

      const heard = (line: string) => {
        if (settled) return;
        const read = readWhisperLine(line);
        if (read?.type === 'segment' && segments.length < MAX_SEGMENTS) {
          segments.push(read.segment);
          tell(options.onSegment, read.segment);
        } else if (read?.type === 'progress') {
          tell(options.onProgress, read.fraction);
        }
      };
      const out = lineSplitter(heard);
      const err = lineSplitter((line) => {
        // Only its progress is read from here; the rest is for logs.
        if (readWhisperLine(line)?.type === 'progress') heard(line);
      });
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => out.push(chunk));
      child.stderr?.on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-STDERR_KEPT);
        err.push(chunk);
      });
      child.once('error', (error: NodeJS.ErrnoException) => {
        if (child.pid !== undefined) return;
        fail(
          error.code === 'ENOENT'
            ? `${name} isn’t downloaded. Download it again in Settings › Engines.`
            : `${name} couldn’t start on this Mac.`,
          false,
        );
      });
      // "close", not "exit": its output has been read to the end.
      child.once('close', (code) => {
        out.end();
        err.end();
        if (settled) return;
        if (code !== 0) {
          fail(
            `${name} couldn’t transcribe this file. Try again, or choose another engine under Engine.`,
          );
          return;
        }
        settled = true;
        cleanUp();
        resolve(segments);
      });
    });
  }
}
