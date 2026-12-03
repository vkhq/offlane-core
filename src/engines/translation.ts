// SPDX-License-Identifier: GPL-3.0-or-later
//
// Translate's downloaded engine: Mozilla's translation engine, as
// WebAssembly, in a worker process of its own (translationWorkerMain.ts),
// with one model per direction. It answers the same requests macOS's
// engine does (`translate` and `translation-language`), so Translate needs
// no change to run on it:
// - Two languages with no model between them go through English, when
//   both of those directions are downloaded.
// - "Detect Language" is told by a small detector of our own
//   (shared/text/detectLanguage.ts), among the languages Mozilla's models
//   translate.
// - A direction that isn't downloaded is "language-missing", as a pair
//   macOS hasn't added is; one no model can make is
//   "language-unsupported". Nothing is downloaded from here.
//
// The worker is the one owner of the engine and its models. It is started
// on the first request, kept while requests come (loading a model takes a
// moment), and stopped once it has been idle a while, when a request is
// cancelled or takes too long, and when the app quits. Requests go to it
// one at a time.
//
// No Electron import: the app passes in how the worker is started, and
// tests run its work in their own process.
import type {
  HelperCommand,
  HelperRequests,
  HelperResults,
} from '../../shared/helper/protocol';
import { detectLanguage } from '../../shared/text/detectLanguage';
import {
  type Direction,
  directionPart,
  languagesOf,
  routeOf,
  routeStatus,
} from '../../shared/text/translationRoutes';
import {
  HelperError,
  type HelperRun,
  type HelperRunOptions,
} from '../helper/run';
import { inside } from '../toolkits/installer';
import type {
  FileRef,
  ModelFiles,
  TranslateRequest,
  WorkerAnswer,
} from './translationWorker';

/** The engine program's part, and its files inside it. */
export const ENGINE_PART = 'translation-engine';
const ENGINE_JS = 'bergamot-translator.js';
const ENGINE_WASM = 'bergamot-translator.wasm';

/** A started worker, as Electron's UtilityProcess is. */
export type TranslationWorkerHandle = {
  postMessage: (message: unknown) => void;
  kill: () => boolean | void;
  on: ((event: 'message', listener: (message: unknown) => void) => unknown) &
    ((event: 'exit', listener: (code: number) => void) => unknown);
};

/** A part as installed: where its files are, and their hashes. */
type InstalledFiles = { dir: string; files: Record<string, string> };

export type MozillaTranslationDeps = {
  /** Every direction published, downloaded or not. */
  published: readonly Direction[];
  /** Part `id` as installed, or null. */
  installed: (id: string) => InstalledFiles | null;
  /** Starts a worker. */
  start: () => TranslationWorkerHandle;
  /** How long the worker is kept with nothing to do, in ms. */
  idleMs?: number;
  /** How long a request of `chars` characters may take, in ms. */
  timeoutMs?: (chars: number) => number;
};

/** A request waiting for, or with, the worker. */
type Pending = {
  request: TranslateRequest;
  chars: number;
  resolve: (texts: string[]) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  deadline?: NodeJS.Timeout;
};

const IDLE_MS = 60_000;

/** Loading the engine and two models is most of a short request; a long
 *  one is a few seconds a thousand characters, even on an older Mac. */
const timeoutFor = (chars: number) => 120_000 + chars * 20;

const crashed = 'The translation engine stopped unexpectedly.';

export class MozillaTranslation {
  private worker: TranslationWorkerHandle | null = null;
  private readonly waiting: Pending[] = [];
  private current: Pending | null = null;
  private idle: NodeJS.Timeout | null = null;
  private nextId = 1;

  constructor(private readonly deps: MozillaTranslationDeps) {}

  /** The directions downloaded now. */
  directions(): Direction[] {
    return this.deps.published.filter(
      (direction) => this.deps.installed(directionPart(direction)) !== null,
    );
  }

  /** What Translate's From and To offer on this engine: the languages the
   *  directions downloaded translate between, with English in between. */
  languages(): string[] {
    return languagesOf(this.directions());
  }

  /** Answers a request as macOS's engine would. */
  readonly run: HelperRun = <C extends HelperCommand>(
    command: C,
    input: HelperRequests[C],
    options?: HelperRunOptions,
  ): Promise<HelperResults[C]> => {
    switch (command) {
      case 'translation-language': {
        const { from, to } = input as HelperRequests['translation-language'];
        // Downloads are made only from the sheet the person confirms.
        return Promise.resolve({
          status: this.status(from, to),
        } as HelperResults[C]);
      }
      case 'translate':
        return this.translate(
          input as HelperRequests['translate'],
          options?.signal,
        ) as Promise<HelperResults[C]>;
      default:
        return Promise.reject(
          new HelperError('failed', 'Mozilla’s engine only translates.'),
        );
    }
  };

  private status(from: string, to: string) {
    const installed = new Set(this.directions());
    const published = new Set(this.deps.published);
    return routeStatus(
      from,
      to,
      (one) => installed.has(one),
      (one) => published.has(one),
    );
  }

  private async translate(
    { from: given, to, texts }: HelperRequests['translate'],
    signal?: AbortSignal,
  ): Promise<HelperResults['translate']> {
    if (signal?.aborted) throw new HelperError('cancelled', 'Cancelled.');
    let from = given;
    if (!from) {
      from = detectLanguage(texts.join('\n'), languagesOf(this.deps.published));
      if (!from) {
        throw new HelperError(
          'language-unsupported',
          'The document’s language couldn’t be told.',
        );
      }
      // Already in the language asked for: the tool says so.
      if (from.split('-')[0] === to.split('-')[0]) {
        return { from, texts };
      }
    }
    const installed = new Set(this.directions());
    const route = routeOf(from, to, (one) => installed.has(one));
    if (!route) {
      const status = this.status(from, to);
      throw new HelperError(
        status === 'unsupported' ? 'language-unsupported' : 'language-missing',
        `No models from ${from} to ${to} are downloaded.`,
      );
    }
    if (texts.every((text) => text.trim() === '')) return { from, texts };

    const engine = this.deps.installed(ENGINE_PART);
    const js = engine && fileRef(engine, ENGINE_JS);
    const wasm = engine && fileRef(engine, ENGINE_WASM);
    const steps = route.map((direction) => {
      const part = this.deps.installed(directionPart(direction));
      return { direction, files: part && modelFiles(part) };
    });
    if (!js || !wasm || steps.some((step) => !step.files)) {
      throw new HelperError(
        'model-not-ready',
        'The translation engine or a model isn’t complete.',
      );
    }
    const request: TranslateRequest = {
      type: 'translate',
      id: this.nextId++,
      engine: { js, wasm },
      steps: steps.map((step) => ({
        direction: step.direction,
        files: step.files!,
      })),
      texts,
    };
    const translated = await this.send(request, signal);
    return { from, texts: translated };
  }

  /** Sends `request` once the worker is free; settles with its answer. */
  private send(request: TranslateRequest, signal?: AbortSignal) {
    return new Promise<string[]>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new HelperError('cancelled', 'Cancelled.'));
        return;
      }
      const pending: Pending = {
        request,
        chars: request.texts.reduce((sum, text) => sum + text.length, 0),
        resolve,
        reject,
        signal,
      };
      if (signal) {
        pending.onAbort = () => this.cancel(pending);
        signal.addEventListener('abort', pending.onAbort, { once: true });
      }
      this.waiting.push(pending);
      this.pump();
    });
  }

  private pump() {
    if (this.current || this.waiting.length === 0) return;
    if (this.idle) {
      clearTimeout(this.idle);
      this.idle = null;
    }
    const pending = this.waiting.shift()!;
    this.current = pending;
    const worker = this.ensureWorker();
    pending.deadline = setTimeout(
      () => {
        this.stopWorker();
        this.settle(
          pending,
          new HelperError('failed', 'The translation took too long.'),
        );
      },
      (this.deps.timeoutMs ?? timeoutFor)(pending.chars),
    );
    try {
      worker.postMessage(pending.request);
    } catch {
      this.stopWorker();
      this.settle(pending, new HelperError('failed', crashed));
    }
  }

  private ensureWorker(): TranslationWorkerHandle {
    if (this.worker) return this.worker;
    const worker = this.deps.start();
    this.worker = worker;
    worker.on('message', (raw) => {
      if (this.worker !== worker) return;
      this.answer(raw);
    });
    worker.on('exit', () => {
      if (this.worker !== worker) return;
      this.worker = null;
      if (this.current) {
        this.settle(this.current, new HelperError('failed', crashed));
      }
    });
    return worker;
  }

  private answer(raw: unknown) {
    const pending = this.current;
    if (!pending) return;
    const answer = checkAnswer(raw, pending.request);
    if (!answer) {
      // A worker that says something else can't be trusted with more.
      this.stopWorker();
      this.settle(
        pending,
        new HelperError(
          'failed',
          'The translation engine said something unexpected.',
        ),
      );
      return;
    }
    if (answer.type === 'done') this.settle(pending, answer.texts);
    else {
      this.settle(
        pending,
        new HelperError(
          answer.code === 'unreadable' ? 'unreadable' : 'failed',
          answer.message,
        ),
      );
    }
  }

  /** Ends `pending` with `outcome`, and moves on to the next. */
  private settle(pending: Pending, outcome: string[] | Error) {
    release(pending);
    const at = this.waiting.indexOf(pending);
    if (at !== -1) this.waiting.splice(at, 1);
    else if (this.current === pending) this.current = null;
    else return;
    if (outcome instanceof Error) pending.reject(outcome);
    else pending.resolve(outcome);
    this.pump();
    if (!this.current && this.waiting.length === 0 && this.worker) {
      if (this.idle) clearTimeout(this.idle);
      this.idle = setTimeout(
        () => this.stopIfIdle(),
        this.deps.idleMs ?? IDLE_MS,
      );
      this.idle.unref?.();
    }
  }

  /** A request let go of: one waiting is dropped; the one under way stops
   *  its worker, as the engine can't be stopped half way. */
  private cancel(pending: Pending) {
    if (this.current === pending) this.stopWorker();
    this.settle(pending, new HelperError('cancelled', 'Cancelled.'));
  }

  private stopWorker() {
    const worker = this.worker;
    this.worker = null;
    try {
      worker?.kill();
    } catch {
      // Already gone.
    }
  }

  /** Stops the worker if it has nothing to do, letting go of the models
   *  it holds: after a while idle, and when a download is removed. */
  stopIfIdle() {
    if (this.current || this.waiting.length > 0) return;
    if (this.idle) {
      clearTimeout(this.idle);
      this.idle = null;
    }
    this.stopWorker();
  }

  /** Stops everything: the app is quitting. */
  stop() {
    // Those waiting first, all at once, so none is sent as another ends.
    for (const pending of this.waiting.splice(0)) {
      release(pending);
      pending.reject(new HelperError('cancelled', 'Cancelled.'));
    }
    if (this.current) {
      this.stopWorker();
      this.settle(this.current, new HelperError('cancelled', 'Cancelled.'));
    }
    this.stopIfIdle();
  }
}

/** Lets go of what waits on `pending`: its time limit and its signal. */
function release(pending: Pending) {
  if (pending.deadline) clearTimeout(pending.deadline);
  if (pending.onAbort) {
    pending.signal?.removeEventListener('abort', pending.onAbort);
  }
}

/** The file `relative` of an installed part, with its hash; null if the
 *  part has no such file, or it would be outside the part. */
function fileRef(part: InstalledFiles, relative: string): FileRef | null {
  const sha256 = part.files[relative];
  if (!sha256) return null;
  try {
    return { path: inside(part.dir, relative), sha256 };
  } catch {
    return null;
  }
}

/** A direction's model files, by what their names say they are; null if
 *  one is missing. */
export function modelFiles(part: InstalledFiles): ModelFiles | null {
  const names = Object.keys(part.files);
  const named = (prefix: string) =>
    names.find((name) => name.startsWith(prefix));
  const model = named('model.');
  const lex = named('lex.');
  // One vocabulary for both languages, or one each, the source's first.
  const vocabs = named('vocab.')
    ? [named('vocab.')]
    : [named('srcvocab.'), named('trgvocab.')];
  if (!model || !lex || vocabs.some((one) => !one)) return null;
  const refs = [model, lex, ...(vocabs as string[])].map((name) =>
    fileRef(part, name),
  );
  if (refs.some((ref) => !ref)) return null;
  const [modelRef, lexRef, ...vocabRefs] = refs as FileRef[];
  return { model: modelRef, lex: lexRef, vocabs: vocabRefs };
}

/** The most characters one translated text may come back with: far more
 *  than any translation of a text sent, never without end. */
const MAX_ANSWER_CHARS = 200_000;

/** `raw` as the worker's answer to `request`, or null if it isn't one. */
function checkAnswer(
  raw: unknown,
  request: TranslateRequest,
): WorkerAnswer | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const answer = raw as WorkerAnswer;
  if (answer.id !== request.id) return null;
  if (answer.type === 'failed') {
    return (answer.code === 'unreadable' || answer.code === 'failed') &&
      typeof answer.message === 'string'
      ? answer
      : null;
  }
  if (
    answer.type !== 'done' ||
    !Array.isArray(answer.texts) ||
    answer.texts.length !== request.texts.length ||
    !answer.texts.every(
      (text) => typeof text === 'string' && text.length <= MAX_ANSWER_CHARS,
    )
  ) {
    return null;
  }
  return answer;
}
