// SPDX-License-Identifier: GPL-3.0-or-later
// The downloaded language model, Qwen3.5 4B, run through llama.cpp: what
// Summarize's handler asks of the model engine ("generate", "count-tokens"),
// answered as macOS's engine answers it, so the handler is the same for
// both. Each request starts a program of its own and ends it once
// answered, as the Mac helper's do: a crash or a hang costs that one
// request. One runs at a time, as the model takes about 4 GB.
//
// The programs and the model are asked of the installed engines, which
// check each file against the hash it was installed with; a handler never
// knows where they are. The prompt goes to the program in a file of its
// own, readable by this user only, deleted once the program has ended: a
// document's words are never on a command line, where other programs
// could read them.
//
// No Electron import: tests run fake programs.
import { type ChildProcess, spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { checkHelperRequest } from '../../shared/helper/checks';
import type {
  HelperCommand,
  HelperRequests,
  HelperResults,
} from '../../shared/helper/protocol';
import {
  LLAMA_MOST_OUTPUT,
  chatPrompt,
  completionArgs,
  countedTokens,
  llamaTimeoutMs,
  promptFileText,
  promptTooLong,
  tokenizeArgs,
  tokenizeTimeoutMs,
  writtenText,
} from '../../shared/llama';
import { HelperError, type HelperRunOptions } from '../helper/run';
import { EngineError } from './index';
import { stopChild } from '../signal';

/** Where a model's files are among the installed parts. */
export type LlamaModel = {
  /** As the Engine option names it: "Qwen3.5 4B". */
  name: string;
  /** The part holding llama.cpp's programs. */
  program: string;
  /** The part holding the model, and its file. */
  model: { part: string; file: string };
};

/** Summarize's downloaded engine. */
export const QWEN: LlamaModel = {
  name: 'Qwen3.5 4B',
  program: 'llama-cpp',
  model: { part: 'qwen3.5-4b', file: 'Qwen3.5-4B-Q4_K_M.gguf' },
};

const COMPLETION = 'bin/llama-completion';
const TOKENIZE = 'bin/llama-tokenize';

export type LlamaDeps = {
  /** An installed part's file, once checked against its hash; null if the
   *  part isn't installed or the file isn't as installed. */
  file: (part: string, relative: string) => Promise<string | null>;
  /** How a program is started: as it is, or in tests by Node, as a fake. */
  launch?: (file: string) => { file: string; args: string[] };
  /** Where each request's folder for its prompt is made; the system's
   *  temporary folder by default. */
  tmp?: string;
  /** Added to a program's small environment (tests choose a fake's
   *  answers this way). */
  env?: Record<string, string>;
  /** How long a request may take, in place of its own time (tests). */
  timeoutMs?: number;
  /** How long a program has to end after SIGTERM before it is killed. */
  graceMs?: number;
};

/** Characters of stderr kept for errors. */
const STDERR_KEPT = 4096;

/** The variables a program is given: enough for macOS to find a temporary
 *  folder, and nothing else of main's. */
const PASSED_ON = ['HOME', 'TMPDIR', 'USER', 'LANG'];

/** How each request's folder for its text starts, in the temporary
 *  folder: what is cleared at startup, should the app have ended before
 *  deleting one. */
const FOLDER_PREFIX = 'offlane-llama-';

const cancelled = () => new HelperError('cancelled', 'Cancelled.');

/** One program's run: what it printed, or why it stopped. */
type Ran = { stdout: string; stderr: string };

export class LlamaEngine {
  /** The request running or last to wait its turn: each starts once the
   *  one before has ended, however it ended. */
  private line: Promise<unknown> = Promise.resolve();
  private readonly children = new Set<ChildProcess>();
  /** The folders holding a request's text, until each is deleted. */
  private readonly folders = new Set<string>();

  constructor(
    private readonly model: LlamaModel,
    private readonly deps: LlamaDeps,
  ) {}

  /**
   * Answers one of the model engine's requests, as the helper would:
   * "generate" writes an answer, "count-tokens" counts with the model's
   * own tokenizer. Anything else is refused. Errors are the helper's, by
   * code, so the handler says the same for either engine.
   */
  run = <C extends HelperCommand>(
    command: C,
    raw: HelperRequests[C],
    options: HelperRunOptions = {},
  ): Promise<HelperResults[C]> => {
    if (command !== 'generate' && command !== 'count-tokens') {
      return Promise.reject(
        new EngineError(`${this.model.name} can’t do that here.`),
      );
    }
    const request = checkHelperRequest(command, raw);
    if (!request) {
      return Promise.reject(
        new HelperError(
          'failed',
          `A ${command} request didn’t pass its check.`,
        ),
      );
    }
    const { signal } = options;
    if (signal?.aborted) return Promise.reject(cancelled());
    const work = (): Promise<HelperResults[HelperCommand]> =>
      command === 'generate'
        ? this.generate(request as HelperRequests['generate'], options)
        : this.count(request as HelperRequests['count-tokens'], options);
    // The next request waits for this one to end, never for it to succeed;
    // one cancelled while waiting gives up its turn when the turn comes.
    const before = this.line;
    let release: () => void = () => {};
    const ended = new Promise<void>((resolve) => (release = resolve));
    this.line = before.then(() => ended);
    return new Promise<HelperResults[C]>((resolve, reject) => {
      // Said at once, not when the request before it has ended.
      const onAbort = () => reject(cancelled());
      signal?.addEventListener('abort', onAbort, { once: true });
      void before.then(() => {
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) {
          release();
          reject(cancelled());
          return;
        }
        work()
          .then((value) => resolve(value as HelperResults[C]), reject)
          .finally(release);
      });
    });
  };

  /** Ends every program running now, as the app quits; their requests
   *  fail. */
  stop() {
    for (const child of this.children) stopChild(child, 'SIGKILL');
    // Deleted now, as the app may be gone before their requests end: a
    // document's words are never left in the temporary folder.
    for (const dir of this.folders) {
      rmSync(dir, { recursive: true, force: true });
    }
    this.folders.clear();
  }

  /** Deletes what requests left in the temporary folder when the app
   *  ended before they could, by crashing or being killed. Call once at
   *  startup, before any request. */
  async clearLeftovers() {
    const root = this.root();
    const entries = await readdir(root).catch(() => []);
    for (const entry of entries) {
      if (entry.startsWith(FOLDER_PREFIX)) {
        await rm(path.join(root, entry), { recursive: true, force: true });
      }
    }
  }

  private root() {
    return this.deps.tmp ?? tmpdir();
  }

  /** The program's and model's files, checked, or why they can't be used. */
  private async files(program: string) {
    const [file, model] = await Promise.all([
      this.deps.file(this.model.program, program),
      this.deps.file(this.model.model.part, this.model.model.file),
    ]);
    if (!file || !model) {
      throw new EngineError(
        `${this.model.name} isn’t on this Mac as it was downloaded. Download it again in Settings › Engines.`,
      );
    }
    return { file, model };
  }

  private async generate(
    request: HelperRequests['generate'],
    options: HelperRunOptions,
  ): Promise<HelperResults['generate']> {
    const { file, model } = await this.files(COMPLETION);
    const prompt = chatPrompt(request.instructions, request.prompt);
    options.onProgress?.(null);
    const ran = await this.withFile(
      promptFileText(prompt),
      options,
      (promptFile) =>
        this.start(
          file,
          completionArgs({
            model,
            promptFile,
            maxTokens: request.maxTokens,
            temperature: request.temperature,
          }),
          llamaTimeoutMs(prompt.length, request.maxTokens),
          options,
        ),
    );
    return { text: writtenText(ran.stdout) };
  }

  private async count(
    request: HelperRequests['count-tokens'],
    options: HelperRunOptions,
  ): Promise<HelperResults['count-tokens']> {
    if (request.text === '') return { tokens: 0 };
    const { file, model } = await this.files(TOKENIZE);
    const ran = await this.withFile(request.text, options, (textFile) =>
      this.start(
        file,
        tokenizeArgs({ model, textFile }),
        tokenizeTimeoutMs(request.text.length),
        options,
      ),
    );
    const tokens = countedTokens(ran.stdout);
    if (tokens === null) {
      throw new HelperError(
        'failed',
        'The tokenizer didn’t say how many tokens there were.',
        ran.stderr,
      );
    }
    return { tokens };
  }

  /** Runs `use` with `text` in a file of its own, in a folder only this
   *  user can read (as every folder mkdtemp makes), deleted afterwards
   *  whatever happened. */
  private async withFile<T>(
    text: string,
    options: HelperRunOptions,
    use: (file: string) => Promise<T>,
  ): Promise<T> {
    const dir = await mkdtemp(path.join(this.root(), FOLDER_PREFIX));
    this.folders.add(dir);
    try {
      const file = path.join(dir, 'text.txt');
      await writeFile(file, text, { mode: 0o600, flag: 'wx' });
      if (options.signal?.aborted) throw cancelled();
      return await use(file);
    } finally {
      await rm(dir, { recursive: true, force: true });
      this.folders.delete(dir);
    }
  }

  /** Runs one program to its end: what it printed, or a HelperError. The
   *  promise settles only once the program has ended, so its files can be
   *  deleted then. */
  private start(
    program: string,
    args: string[],
    timeoutMs: number,
    { signal }: HelperRunOptions,
  ): Promise<Ran> {
    const launched = this.deps.launch?.(program) ?? { file: program, args: [] };
    const env: Record<string, string> = {};
    for (const name of PASSED_ON) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    Object.assign(env, this.deps.env);
    return new Promise<Ran>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(launched.file, [...launched.args, ...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env,
        });
      } catch (error) {
        reject(
          new HelperError(
            'failed',
            `${this.model.name} couldn’t be started: ${String(error)}`,
          ),
        );
        return;
      }
      this.children.add(child);
      const out: Buffer[] = [];
      let outBytes = 0;
      let stderr = '';
      let sawTooLong = false;
      // Why it was stopped, if it was: said once it has ended.
      let stopped: HelperError | null = null;
      let killer: ReturnType<typeof setTimeout> | null = null;
      const stop = (why: HelperError) => {
        if (stopped) return;
        stopped = why;
        stopChild(child, 'SIGTERM');
        killer = setTimeout(
          () => stopChild(child, 'SIGKILL'),
          this.deps.graceMs ?? 3000,
        );
      };
      const onAbort = () => stop(cancelled());
      signal?.addEventListener('abort', onAbort, { once: true });
      // A signal already aborted never fires again.
      if (signal?.aborted) onAbort();
      const timer = setTimeout(
        () =>
          stop(new HelperError('failed', `${this.model.name} took too long.`)),
        this.deps.timeoutMs ?? timeoutMs,
      );

      child.stdout?.on('data', (chunk: Buffer) => {
        outBytes += chunk.length;
        if (outBytes > LLAMA_MOST_OUTPUT) {
          stop(new HelperError('failed', `${this.model.name} said too much.`));
          return;
        }
        out.push(chunk);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        // Looked for across the join, so words split between two chunks
        // are still found.
        const joined = stderr + chunk.toString('utf8');
        if (!sawTooLong && promptTooLong(joined)) sawTooLong = true;
        stderr = joined.slice(-STDERR_KEPT);
      });

      let ended = false;
      const end = (code: number | null, error?: Error) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        if (killer) clearTimeout(killer);
        signal?.removeEventListener('abort', onAbort);
        this.children.delete(child);
        if (stopped) return reject(stopped);
        if (error) {
          return reject(
            new HelperError(
              'failed',
              `${this.model.name} couldn’t be started: ${error.message}`,
              stderr,
            ),
          );
        }
        if (code === 0) {
          return resolve({
            stdout: Buffer.concat(out).toString('utf8'),
            stderr,
          });
        }
        if (sawTooLong) {
          return reject(
            new HelperError('too-long', 'The prompt is too long.', stderr),
          );
        }
        reject(
          new HelperError(
            'failed',
            `${this.model.name} stopped unexpectedly (${code ?? 'killed'}).`,
            stderr,
          ),
        );
      };
      child.on('error', (error) => end(null, error));
      child.on('close', (code) => end(code));
    });
  }
}
