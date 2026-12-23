// Runs the Mac helper (`offlane-helper`), which gives main macOS's own text
// recognition, subject lifting, speech, translation and language model.
// Each request starts a helper of its own and ends it once answered, so a
// crash, a leak or a hang costs that one request and nothing else.
//
// The request goes in as one JSON line on stdin; the answers come back as
// JSON lines on stdout, each checked against its command before anything is
// done with it. A line that is too long, isn't JSON or doesn't fit the
// command ends the helper, as does a request that takes too long or is
// cancelled. What the helper writes to stderr is kept, briefly, for errors;
// it never goes to the console. At most two helpers run at once; the rest
// wait their turn.
//
// No Electron import: the app passes in where the helper is, and tests a
// fake (tests/fakes/helper.mjs).
import { type ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';

import { appProcesses } from '../appProcesses';
import {
  checkHelperRequest,
  parseHelperLine,
} from '../../shared/helper/checks';
import {
  type HelperCommand,
  type HelperErrorCode,
  type HelperRequests,
  type HelperResults,
  type HelperSegment,
  type HelperWord,
  MAX_ANSWER_BYTES,
  MAX_LINE_BYTES,
  type TimeoutHints,
  helperTimeoutMs,
} from '../../shared/helper/protocol';
import { stopChild } from '../signal';

/** Why a request to the helper didn't give a result. `message` is for logs
 *  and debug info; what the person is told comes from `code`. */
export class HelperError extends Error {
  constructor(
    readonly code: HelperErrorCode,
    message: string,
    /** The end of what the helper wrote to stderr, if anything. */
    readonly stderr = '',
  ) {
    super(message);
    this.name = 'HelperError';
  }
}

/** How the helper is started: its file, and anything before the command
 *  (a test's fake is run by Node, so Node is the file and the script the
 *  first argument). */
export type HelperProgram = { file: string; args?: string[] };

export type HelperDeps = {
  /** Where the helper is, or null where there is none. */
  program: () => HelperProgram | null;
  /** Added to the helper's small environment (tests choose a fake's
   *  answers this way). */
  env?: Record<string, string>;
  /** How many helpers run at once. */
  size?: number;
  /** How long a request may take, in place of the protocol's own times
   *  (tests). */
  timeoutMs?: number;
  /** As `timeoutMs`, for a request whose command hasn't been answered yet
   *  (tests); `timeoutMs` if not given. */
  coldTimeoutMs?: number;
  /** How long a helper has to end after SIGTERM before it is killed. */
  graceMs?: number;
};

export type HelperRunOptions = {
  signal?: AbortSignal;
  /** How far along, from 0 to 1, or null when the helper can't tell (such
   *  as while a model gets ready). */
  onProgress?: (fraction: number | null) => void;
  /** Each line of a transcript, as it is made. */
  onSegment?: (segment: HelperSegment) => void;
  /** Words with their times, where the request asked for them: those of
   *  each line as it is made, or all of them once the engine is done. */
  onWords?: (words: HelperWord[]) => void;
} & TimeoutHints;

/** Runs requests on the helper; the runner, or in tests anything that does
 *  the same. */
export type HelperRun = <C extends HelperCommand>(
  command: C,
  request: HelperRequests[C],
  options?: HelperRunOptions,
) => Promise<HelperResults[C]>;

/** Characters of stderr kept. */
const STDERR_KEPT = 4096;

/** The variables the helper is given: enough for macOS's frameworks to find
 *  the person's settings and a temporary folder, and nothing else of
 *  main's. */
export const PASSED_ON = [
  'HOME',
  'TMPDIR',
  'USER',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
];

const notHere = 'The Mac helper isn’t available here.';
const refused = 'The request to the Mac helper was turned away.';
const confused = 'The Mac helper said something unexpected.';
const tooMuch = 'The Mac helper said too much.';
const crashed = 'The Mac helper stopped unexpectedly.';
/** Said of a request that ran out of time, whatever the helper had written
 *  by then. */
export const HELPER_TOO_LONG = 'The Mac helper took too long.';
const cancelled = 'Cancelled.';

type Task = {
  command: HelperCommand;
  request: HelperRequests[HelperCommand];
  options: HelperRunOptions;
  resolve: (value: HelperResults[HelperCommand]) => void;
  reject: (error: HelperError) => void;
  /** Takes the listener off the request's signal. */
  release: () => void;
  child: ChildProcess | null;
  settled: boolean;
  /** The failure the helper answered with, while the rest of what it wrote
   *  to stderr is read. */
  failure: HelperError | null;
  timer: ReturnType<typeof setTimeout> | null;
  stderr: string;
};

/** Splits bytes into lines, refusing any longer than the protocol allows
 *  and more than `most` in all (a watch, which goes on for as long as it
 *  is wanted, has no total). A newline byte is never part of a longer
 *  UTF-8 character, so splitting on it before decoding is safe. */
export function lineReader(
  onLine: (line: string) => void,
  onTooLong: () => void,
  most = MAX_ANSWER_BYTES,
): { push: (chunk: Buffer) => void; end: () => void } {
  let carry: Buffer[] = [];
  let carried = 0;
  let total = 0;
  let stopped = false;
  const stop = () => {
    stopped = true;
    carry = [];
    onTooLong();
  };
  return {
    push(chunk) {
      if (stopped) return;
      total += chunk.length;
      if (total > most) return stop();
      let from = 0;
      let nl: number;
      while ((nl = chunk.indexOf(0x0a, from)) !== -1) {
        const piece = chunk.subarray(from, nl);
        if (carried + piece.length > MAX_LINE_BYTES) return stop();
        const line = Buffer.concat([...carry, piece]).toString('utf8');
        carry = [];
        carried = 0;
        from = nl + 1;
        if (line.trim().length > 0) onLine(line);
        // A line may have ended the request.
        if (stopped) return;
      }
      const rest = chunk.subarray(from);
      if (carried + rest.length > MAX_LINE_BYTES) return stop();
      if (rest.length > 0) {
        carry.push(Buffer.from(rest));
        carried += rest.length;
      }
    },
    end() {
      if (stopped || carried === 0) return;
      const line = Buffer.concat(carry).toString('utf8');
      carry = [];
      carried = 0;
      if (line.trim().length > 0) onLine(line);
    },
  };
}

/** A listener of the caller's, which must not stop the runner if it
 *  throws. */
function tell<T>(listener: ((value: T) => void) | undefined, value: T) {
  try {
    listener?.(value);
  } catch {
    // The caller's own mistake; the request carries on.
  }
}

export class HelperRunner {
  private waiting: Task[] = [];
  /** Requests holding a place: from their helper's start until it has
   *  ended, so no more than `size` helpers are ever alive at once. */
  private running = new Set<Task>();
  /** The commands the helper has answered since the runner was made: a
   *  command not among them may first wait for macOS to get ready, so it
   *  is given longer. */
  private answered = new Set<HelperCommand>();

  constructor(private deps: HelperDeps) {}

  private get size() {
    return Math.max(1, this.deps.size ?? 2);
  }

  /** How many helpers are alive, for tests. */
  get processes() {
    return [...this.running].filter((task) => task.child).length;
  }

  /** How many requests wait for a place, for tests. */
  get queued() {
    return this.waiting.length;
  }

  run: HelperRun = (command, rawRequest, options = {}) =>
    new Promise((resolve, reject) => {
      // Checked here, so a request the helper would turn away never starts
      // one, and only what the protocol names is sent.
      const request = checkHelperRequest(command, rawRequest);
      if (!request) {
        reject(new HelperError('failed', refused));
        return;
      }
      const { signal } = options;
      if (signal?.aborted) {
        reject(new HelperError('cancelled', cancelled));
        return;
      }
      const cancel = () => this.cancel(task);
      const task: Task = {
        command,
        request,
        options,
        resolve: resolve as Task['resolve'],
        reject,
        release: () => signal?.removeEventListener('abort', cancel),
        child: null,
        settled: false,
        failure: null,
        timer: null,
        stderr: '',
      };
      signal?.addEventListener('abort', cancel, { once: true });
      this.waiting.push(task);
      this.pump();
    });

  /** Ends every request with "Cancelled" and every helper: the app is
   *  quitting. */
  stop() {
    for (const task of this.waiting.splice(0)) {
      this.settle(task, new HelperError('cancelled', cancelled));
    }
    for (const task of Array.from(this.running)) {
      this.finish(task, new HelperError('cancelled', cancelled));
    }
  }

  private pump() {
    while (this.running.size < this.size && this.waiting.length > 0) {
      const task = this.waiting.shift()!;
      this.running.add(task);
      this.start(task);
    }
  }

  /** Gives up a request's place, once its helper has ended. */
  private leave(task: Task) {
    task.child = null;
    if (this.running.delete(task)) this.pump();
  }

  private start(task: Task) {
    const program = this.deps.program();
    if (!program) {
      this.finish(task, new HelperError('unsupported-os', notHere));
      this.leave(task);
      return;
    }
    const env: Record<string, string> = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    };
    for (const name of PASSED_ON) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    Object.assign(env, this.deps.env);

    let child: ChildProcess;
    try {
      child = spawn(program.file, [...(program.args ?? []), task.command], {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      this.finish(task, new HelperError('unsupported-os', notHere));
      this.leave(task);
      return;
    }
    task.child = child;

    // The helper couldn't be started: it isn't there, or can't be run.
    // Once started, an error is only ever about signalling it, which
    // `close` covers.
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (child.pid !== undefined) return;
      const missing = ['ENOENT', 'EACCES', 'ENOEXEC', 'ENOTDIR'];
      this.finish(
        task,
        missing.includes(error.code ?? '')
          ? new HelperError('unsupported-os', notHere)
          : new HelperError('failed', crashed),
      );
      this.leave(task);
    });

    const lines = lineReader(
      (line) => this.heard(task, line),
      () =>
        this.finish(task, task.failure ?? new HelperError('failed', tooMuch)),
    );
    child.stdout?.on('data', (chunk: Buffer) => lines.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => {
      task.stderr = (task.stderr + chunk.toString('utf8')).slice(-STDERR_KEPT);
    });
    // "close", not "exit": it waits until stdout is read to the end, so a
    // result written just before the helper ended is never lost.
    child.once('close', () => {
      lines.end();
      this.finish(task, task.failure ?? new HelperError('failed', crashed));
      this.leave(task);
    });

    // A helper that ends before reading its request breaks the pipe; that
    // is told by `close`, not here.
    child.stdin?.on('error', () => {});
    child.stdin?.end(`${JSON.stringify(task.request)}\n`);

    // Whether this command is cold is the runner's to say, never the
    // caller's.
    const cold = !this.answered.has(task.command);
    const timeout =
      (cold ? this.deps.coldTimeoutMs : undefined) ??
      this.deps.timeoutMs ??
      helperTimeoutMs(task.command, task.request, {
        inputSeconds: task.options.inputSeconds,
        cold,
      });
    task.timer = setTimeout(
      () => this.finish(task, new HelperError('failed', HELPER_TOO_LONG)),
      timeout,
    );
  }

  /** One line from the helper. */
  private heard(task: Task, text: string) {
    if (task.settled || task.failure) return;
    const line = parseHelperLine(task.command, task.request, text);
    if (!line) return this.finish(task, new HelperError('failed', confused));
    switch (line.type) {
      case 'progress':
        return tell(task.options.onProgress, line.fraction);
      case 'segment':
        tell(task.options.onSegment, {
          start: line.start,
          end: line.end,
          text: line.text,
        });
        if (line.words) tell(task.options.onWords, line.words);
        return;
      case 'result':
        this.answered.add(task.command);
        return this.finish(task, line.value as HelperResults[HelperCommand]);
      case 'error':
        return this.fail(task, new HelperError(line.code, line.message));
    }
  }

  /** Ends a request with the failure its helper answered with, once what
   *  the helper wrote to stderr before it has been read: that says why, and
   *  comes through another pipe, which may be read after the answer. It is
   *  there by the time the answer is, so one more look at the pipes is
   *  enough: the first turn may end the look under way, the second comes
   *  after a whole one. */
  private fail(task: Task, error: HelperError) {
    task.failure = error;
    setImmediate(() => setImmediate(() => this.finish(task, error)));
  }

  /** A request's end: answered, and its helper told to stop. The place is
   *  kept until the helper has gone. */
  private finish(
    task: Task,
    outcome: HelperResults[HelperCommand] | HelperError,
  ) {
    if (task.settled) return;
    const { child } = task;
    if (child && child.exitCode === null && child.signalCode === null) {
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
      }, this.deps.graceMs ?? 2000);
      force.unref();
      child.once('close', () => clearTimeout(force));
    }
    if (outcome instanceof HelperError && !outcome.stderr && task.stderr) {
      outcome = new HelperError(outcome.code, outcome.message, task.stderr);
    }
    this.settle(task, outcome);
  }

  private cancel(task: Task) {
    const waiting = this.waiting.indexOf(task);
    if (waiting !== -1) {
      this.waiting.splice(waiting, 1);
      this.settle(task, new HelperError('cancelled', cancelled));
      return;
    }
    this.finish(task, new HelperError('cancelled', cancelled));
  }

  private settle(
    task: Task,
    outcome: HelperResults[HelperCommand] | HelperError,
  ) {
    if (task.settled) return;
    task.settled = true;
    if (task.timer) clearTimeout(task.timer);
    task.timer = null;
    task.release();
    if (outcome instanceof HelperError) task.reject(outcome);
    else task.resolve(outcome);
  }
}

/** The helper's file name. */
export const HELPER_FILE = 'offlane-helper';

/** Where the helper is: inside the app's Resources once packaged, where it
 *  is signed with the app; while developing, in `native/` beside the core's
 *  own code (the built core's folder, or src/ running from source), never
 *  in the app's. */
export function helperBinaryPath(where: {
  packaged: boolean;
  resourcesPath: string;
  coreDir: string;
}): string {
  return where.packaged
    ? path.join(where.resourcesPath, HELPER_FILE)
    : path.join(where.coreDir, 'native', HELPER_FILE);
}

/** The helper in the app, or null outside it (see ../appProcesses.ts). */
export function appHelperProgram(): HelperProgram | null {
  const app = appProcesses();
  return app ? { file: app.helper } : null;
}

let runner: { run: HelperRun } | null = null;

/** Puts in another runner (tests: one on the fake helper); null goes back
 *  to the app's own. */
export function setHelperRunner(next: { run: HelperRun } | null) {
  runner = next;
}

function helperRunner(): { run: HelperRun } {
  if (runner) return runner;
  const made = new HelperRunner({ program: appHelperProgram });
  appProcesses()?.onShutdown(() => made.stop());
  runner = made;
  return made;
}

/**
 * Asks the helper to do `command`. Resolves with its checked result, or
 * rejects with a `HelperError`: `unsupported-os` where there is no helper,
 * `cancelled` when `signal` is aborted, and `failed` for a helper that
 * crashed, hung or said something it shouldn't.
 */
export const runHelper: HelperRun = (command, request, options) =>
  helperRunner().run(command, request, options);
