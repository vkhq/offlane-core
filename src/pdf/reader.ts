// The PDF reader: one worker process, kept running, that answers what the
// PDF screens ask about open documents (their pages, pictures, text). It is
// the interactive side; saving runs in jobs of its own (pool.ts).
//
// Asks are sent one at a time, the most wanted first: what is on screen,
// then what is near it, then the rest, each in the order asked. One no
// longer wanted is dropped while it waits, or the worker is told to stop it.
//
// The worker may crash on a hostile file, or grow, as the engine leaks.
// After a crash the ask it was on fails alone, and the rest go to a new
// worker; documents are opened again there, from what the first open said,
// before anything else is asked of them. Crashing more than three times in
// a minute stops it, with words to say so, until the minute has passed.
//
// Once it says it is using more than 900 MB, its successor is started at
// once, beside it, and takes over as soon as it is ready and nothing is
// under way: so a scroll goes on without waiting for a new worker to load
// the engine. If the successor can't start, the worker is replaced once
// nothing is waiting, as a new one then has to start anyway.
//
// No ask may keep the worker for more than ten seconds: one that does, as a
// page whose drawing unpacks to gigabytes would, is stopped with the worker.
// A file that did that once would do it again, and a screen asks about the
// same page again and again, so what brought the worker down is kept: the
// page, or the kind of ask, of that document. Asked about again, it fails at
// once instead, until the document is closed or opened again. A crash counts
// half as much as running out of time, as one can come from the engine's
// own leaks rather than the file. Running out of time isn't crashing, and
// never stops the reader.
//
// No Electron import: the app passes in how a worker is started, and tests
// a fake.
import type { PdfId } from '../../shared/pdf/types';
import {
  CANCELLED,
  PAGE_NOT_DRAWN,
  PdfError,
  type Priority,
  type ReaderAnswers,
  type ReaderAsk,
  checkAsk,
  checkFromReader,
  checkStarted,
} from './messages';
import { type WorkerHandle, appFork, stopOnQuit } from './pool';

/** A timer, as `setTimer` gives it. */
type Timer = unknown;

export type ReaderDeps = {
  /** Starts the reader's worker. */
  fork: () => WorkerHandle;
  /** Past this, in bytes, the worker is replaced when nothing is waiting. */
  memoryLimit?: number;
  /** Past this, it is replaced at once, waiting or not. */
  memoryHardLimit?: number;
  /** How long one ask may take before the worker is stopped, in ms. */
  askTimeoutMs?: number;
  /** The shortest time between starting one successor and the next. */
  successorEveryMs?: number;
  /** How many restarts are allowed in `crashWindowMs`. */
  crashLimit?: number;
  crashWindowMs?: number;
  /** For tests with a fake clock. */
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
};

export type AskOptions = {
  priority?: Priority;
  /** Cancels the ask when it aborts. */
  signal?: AbortSignal;
  /** How long it may take, for a job reading in the background, which
   *  can wait more than a screen; never past LONGEST_ASK_MS. A screen's
   *  asks keep ASK_TIMEOUT_MS. */
  timeoutMs?: number;
};

/** The longest any one ask may take, whoever asks. */
export const LONGEST_ASK_MS = 60_000;

type Pending = {
  id: string;
  ask: ReaderAsk;
  priority: Priority;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  /** Takes its listener off the ask's signal. */
  release: () => void;
  /** Sent only to open a document again in a new worker: no one waits for
   *  its answer. */
  quiet: boolean;
  /** For one sent quietly, the ask it opens the document for. */
  for: Pending | null;
  /** No longer wanted: its answer, when it comes, is dropped. */
  dropped: boolean;
  /** How long it may take, if not the reader's own limit. */
  timeoutMs?: number;
  /** Its promise has been settled. */
  done: boolean;
};

export const MEMORY_LIMIT = 900 * 1024 * 1024;
export const MEMORY_HARD_LIMIT = 1_500 * 1024 * 1024;
/** The longest one ask may take before the worker is stopped, in ms. */
export const ASK_TIMEOUT_MS = 10_000;
/** Ten seconds: a document that alone takes the reader past its limit
 *  would otherwise have a new worker started for it again and again. */
export const SUCCESSOR_EVERY_MS = 10_000;

/** How much bringing the worker down weighs against what was asked, and
 *  how much it takes for that to be refused from then on. */
const CRASH_WEIGHT = 1;
const TIMEOUT_WEIGHT = 2;
const REFUSED_AT = 2;

export const READ_CRASHED =
  'This PDF couldn’t be read. It may be damaged, or too large for this Mac’s memory.';
const confused = 'Something went wrong while reading this PDF.';
export const READ_TOO_LONG = 'This PDF took too long to read.';
const stopped =
  'Offlane’s PDF reader stopped working. Close some PDFs, then try again in a minute.';
const refused = 'Offlane can’t read this PDF.';

/** The part of a document an ask is about, as far as bringing the worker
 *  down goes: its page, for an ask about one page, or else the kind of
 *  ask. */
function spotOf(ask: ReaderAsk): string {
  switch (ask.do) {
    case 'picture':
    case 'text':
    case 'links':
    case 'ink':
      return `page ${ask.page}`;
    default:
      return ask.do;
  }
}

/** Asks that are never refused for what went before: opening and closing
 *  a document, and trying a password, start or end it. */
const neverRefused = (ask: ReaderAsk) =>
  ask.do === 'open' || ask.do === 'unlock' || ask.do === 'close';

/** What brought the worker down in one document: how much, by spot, and
 *  the words it failed with. */
type Harm = Map<string, { weight: number; message: string }>;

export class PdfReader {
  /** Asks waiting, one list for each priority. */
  private waiting: Pending[][] = [[], [], []];
  /** The ask the worker is on. */
  private current: Pending | null = null;
  private worker: WorkerHandle | null = null;
  private deadline: Timer | null = null;
  /** Documents the worker has been told how to open. */
  private known = new Set<PdfId>();
  /** How each open document was opened, to open it again in a new worker. */
  private openers = new Map<PdfId, ReaderAsk>();
  /** When the worker last crashed, oldest first. */
  private crashes: number[] = [];
  /** What brought the worker down, by document. */
  private harm = new Map<PdfId, Harm>();
  /** Said it is using more than it should. */
  private grown = false;
  /** The worker that takes over from a grown one, started early so it is
   *  ready when it does; whether it has said so; and whether starting one
   *  failed, so the grown worker is simply replaced instead. */
  private successor: WorkerHandle | null = null;
  private successorReady = false;
  private successorFailed = false;
  /** When the last successor was started. */
  private successorAt = -Infinity;
  private ended = false;
  private nextId = 1;

  constructor(private deps: ReaderDeps) {}

  private now() {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private setTimer(run: () => void, ms: number): Timer {
    return this.deps.setTimer
      ? this.deps.setTimer(run, ms)
      : setTimeout(run, ms);
  }

  private clearTimer(timer: Timer | null) {
    if (timer === null) return;
    if (this.deps.clearTimer) this.deps.clearTimer(timer);
    else clearTimeout(timer as ReturnType<typeof setTimeout>);
  }

  /** Whether a worker is running, for tests. */
  get running() {
    return this.worker !== null;
  }

  /** Whether a successor is waiting to take over, for tests. */
  get waitingSuccessor() {
    return this.successor !== null;
  }

  /** Whether it has crashed too often lately to start again yet. */
  get down() {
    const window = this.deps.crashWindowMs ?? 60_000;
    const since = this.now() - window;
    this.crashes = this.crashes.filter((at) => at > since);
    return this.crashes.length > (this.deps.crashLimit ?? 3);
  }

  /** Asks the reader; the answer, checked against what was asked. */
  ask<A extends ReaderAsk>(
    ask: A,
    options: AskOptions = {},
  ): Promise<ReaderAnswers[A['do']]> {
    return this.request(ask, options).answer;
  }

  /** As `ask`, with the ask's id, which `cancel` takes. */
  request<A extends ReaderAsk>(
    raw: A,
    { priority = 0, signal, timeoutMs }: AskOptions = {},
  ): { id: string; answer: Promise<ReaderAnswers[A['do']]> } {
    const id = `ask-${this.nextId++}`;
    const answer = new Promise<ReaderAnswers[A['do']]>((resolve, reject) => {
      // Checked here as the worker will check it, so it never sees one it
      // would turn away.
      const ask = checkAsk(raw);
      if (!ask || ![0, 1, 2].includes(priority)) {
        reject(new PdfError(refused));
        return;
      }
      if (this.ended || signal?.aborted) {
        reject(new PdfError(CANCELLED));
        return;
      }
      // Opened afresh, a document starts with a clean slate; anything else
      // that brought the worker down before fails without being sent.
      if (ask.do === 'open') this.harm.delete(ask.doc);
      const refusal = this.refusal(ask);
      if (refusal !== null) {
        reject(new PdfError(refusal));
        return;
      }
      if (this.down) {
        reject(new PdfError(stopped));
        return;
      }
      const cancel = () => this.cancel(id);
      const pending: Pending = {
        id,
        ask,
        priority,
        resolve: resolve as (value: unknown) => void,
        reject,
        release: () => signal?.removeEventListener('abort', cancel),
        quiet: false,
        for: null,
        dropped: false,
        done: false,
        ...(timeoutMs !== undefined &&
          Number.isFinite(timeoutMs) &&
          timeoutMs > 0 && {
            timeoutMs: Math.min(timeoutMs, LONGEST_ASK_MS),
          }),
      };
      signal?.addEventListener('abort', cancel, { once: true });
      if (ask.do === 'close') {
        this.close(pending);
        return;
      }
      this.waiting[priority].push(pending);
      this.pump();
    });
    return { id, answer };
  }

  /** Stops an ask: dropped if it is waiting, or the worker is told to stop
   *  working on it. Either way it fails with "Cancelled". */
  cancel(id: string) {
    for (const list of this.waiting) {
      const at = list.findIndex((pending) => pending.id === id);
      if (at !== -1) {
        const [pending] = list.splice(at, 1);
        this.settle(pending, new PdfError(CANCELLED));
        return;
      }
    }
    const { current } = this;
    if (current?.id === id && !current.dropped) {
      current.dropped = true;
      this.worker?.postMessage({ type: 'cancel', id });
      this.settle(current, new PdfError(CANCELLED));
    }
  }

  /** Ends the worker, and every ask with "Cancelled": the app is quitting. */
  stop() {
    this.ended = true;
    this.failAll(new PdfError(CANCELLED));
    this.replace();
    this.dropSuccessor();
    this.openers.clear();
    this.harm.clear();
  }

  /** The words an ask fails with without being sent, as it or its
   *  document brought the worker down before; null if it may be sent. */
  private refusal(ask: ReaderAsk): string | null {
    if (neverRefused(ask)) return null;
    const found = this.harm.get(ask.doc)?.get(spotOf(ask));
    if (!found || found.weight < REFUSED_AT) return null;
    // A picture that can't be drawn is said as a page that can't be shown,
    // so the screen doesn't ask for it again.
    return ask.do === 'picture' ? PAGE_NOT_DRAWN : found.message;
  }

  /** Keeps that `ask` brought the worker down, with `message`. */
  private harmed(ask: ReaderAsk, weight: number, message: string) {
    // Kept only for a document still open: one closed while its ask hung
    // has nothing more to refuse.
    if (neverRefused(ask) || !this.openers.has(ask.doc)) return;
    let harm = this.harm.get(ask.doc);
    if (!harm) {
      harm = new Map();
      this.harm.set(ask.doc, harm);
    }
    const spot = spotOf(ask);
    const before = harm.get(spot)?.weight ?? 0;
    harm.set(spot, { weight: before + weight, message });
  }

  /** Forgets a document. Its waiting asks are dropped, and the worker
   *  closes it if it was told of it. */
  private close(pending: Pending) {
    const { doc } = pending.ask;
    this.openers.delete(doc);
    this.harm.delete(doc);
    for (const list of this.waiting) {
      for (const other of list.filter((one) => one.ask.doc === doc)) {
        list.splice(list.indexOf(other), 1);
        this.settle(other, new PdfError(CANCELLED));
      }
    }
    if (!this.known.has(doc)) {
      this.settle(pending, null);
      return;
    }
    this.known.delete(doc);
    this.waiting[0].unshift(pending);
    this.pump();
  }

  /** The next ask to send, or null. A document not yet open in this worker
   *  is opened first, from what it was opened with before. */
  private next(): Pending | null {
    const list = this.waiting.find((one) => one.length > 0);
    if (!list) return null;
    const pending = list[0];
    const { ask } = pending;
    const opener = this.openers.get(ask.doc);
    if (
      ask.do !== 'open' &&
      ask.do !== 'unlock' &&
      ask.do !== 'close' &&
      opener &&
      !this.known.has(ask.doc)
    ) {
      return {
        id: `ask-${this.nextId++}`,
        ask: opener,
        priority: pending.priority,
        resolve: () => {},
        reject: () => {},
        release: () => {},
        quiet: true,
        for: pending,
        dropped: false,
        done: false,
      };
    }
    list.shift();
    return pending;
  }

  private pump() {
    if (this.current || this.ended) return;
    if (this.grown) {
      if (this.successorReady) {
        // Between asks, the successor takes over. Until it is ready the
        // grown worker goes on answering, so nothing waits for the engine
        // to load.
        this.replace();
      } else if (
        !this.successor &&
        this.waiting.every((list) => list.length === 0)
      ) {
        // No successor is coming; the next ask starts a new one.
        this.replace();
        return;
      }
    }
    if (this.down) {
      this.dropSuccessor();
      this.failAll(new PdfError(stopped));
      return;
    }
    const pending = this.next();
    if (!pending) return;
    if (!this.worker) {
      try {
        this.start();
      } catch {
        this.fail(pending, confused);
        this.pump();
        return;
      }
    }
    this.current = pending;
    // Known from now: if the open fails, what is asked next says so.
    if (pending.ask.do === 'open' || pending.ask.do === 'unlock') {
      this.known.add(pending.ask.doc);
    }
    this.deadline = this.setTimer(
      () => this.crash(READ_TOO_LONG),
      pending.timeoutMs ?? this.deps.askTimeoutMs ?? ASK_TIMEOUT_MS,
    );
    this.worker?.postMessage({
      type: 'ask',
      id: pending.id,
      ask: pending.ask,
    });
  }

  private start() {
    // A successor already started takes over; it may still be loading, and
    // hears what is asked once it has.
    const worker = this.successor ?? this.deps.fork();
    this.successor = null;
    this.successorReady = false;
    this.successorFailed = false;
    this.worker = worker;
    this.known.clear();
    this.grown = false;
    worker.on('message', (raw) => {
      // A worker already let go of has nothing more to say.
      if (this.worker !== worker) return;
      const started = checkStarted(raw);
      if (started?.type === 'ready') return;
      if (started?.type === 'unavailable') {
        return this.crash(started.message, true);
      }
      const { current } = this;
      if (!current) return this.crash(confused);
      const message = checkFromReader(raw, current.id, current.ask);
      if (!message) return this.crash(confused);
      this.clearTimer(this.deadline);
      this.deadline = null;
      this.current = null;
      if (message.memory > (this.deps.memoryLimit ?? MEMORY_LIMIT)) {
        this.grown = true;
        this.startSuccessor();
      }
      if (message.type === 'answer') {
        this.remember(current.ask, message.value);
        this.settle(current, message.value);
      } else {
        this.settle(current, new PdfError(message.message));
      }
      if (message.memory > (this.deps.memoryHardLimit ?? MEMORY_HARD_LIMIT)) {
        this.replace();
      }
      this.pump();
    });
    worker.on('exit', () => {
      if (this.worker !== worker) return;
      this.crash(READ_CRASHED);
    });
  }

  /** Starts the worker that will take over from a grown one, unless one
   *  is already started or couldn't be, or one was started a moment ago:
   *  then the grown one is replaced once nothing waits, as before there
   *  were successors. A successor only says it is ready until it takes
   *  over; anything else, or its end, means it can't be used. */
  private startSuccessor() {
    if (this.successor || this.successorFailed || this.ended) return;
    const now = this.now();
    if (
      now - this.successorAt <
      (this.deps.successorEveryMs ?? SUCCESSOR_EVERY_MS)
    )
      return;
    this.successorAt = now;
    let successor: WorkerHandle;
    try {
      successor = this.deps.fork();
    } catch {
      this.successorFailed = true;
      return;
    }
    this.successor = successor;
    // One that doesn't load in the time an ask may take never will.
    this.setTimer(() => {
      if (this.successor !== successor || this.successorReady) return;
      this.dropSuccessor(true);
      this.pump();
    }, this.deps.askTimeoutMs ?? 60_000);
    successor.on('message', (raw) => {
      if (this.successor !== successor) return;
      if (checkStarted(raw)?.type === 'ready') {
        this.successorReady = true;
        this.pump();
        return;
      }
      this.dropSuccessor(true);
      this.pump();
    });
    successor.on('exit', () => {
      if (this.successor !== successor) return;
      this.dropSuccessor(true);
      this.pump();
    });
  }

  /** Ends a successor that hasn't taken over; `failed` if it couldn't be
   *  used, so no other is started for this worker. */
  private dropSuccessor(failed = false) {
    const { successor } = this;
    this.successor = null;
    this.successorReady = false;
    if (failed) this.successorFailed = true;
    try {
      successor?.kill();
    } catch {
      // Already gone.
    }
  }

  /** Keeps how a document was opened, once it has been. */
  private remember(ask: ReaderAsk, value: unknown) {
    if (ask.do !== 'open' && ask.do !== 'unlock') return;
    const state = (value as ReaderAnswers['open']).state;
    // A wrong password leaves the document as it was opened before.
    if (state === 'ready' || (state === 'locked' && ask.do === 'open')) {
      this.openers.set(ask.doc, ask);
    } else if (state === 'failed') {
      this.openers.delete(ask.doc);
    }
  }

  /** The worker can't be trusted any more: it is stopped, the ask it was on
   *  fails with `message`, and the rest wait for a new one. Its engine not
   *  loading fails them all, as a new one would do the same. */
  private crash(message: string, all = false) {
    const { current } = this;
    this.current = null;
    // Running out of time isn't counted as crashing: each costs its ten
    // seconds and is never asked again, while counting it would let a few
    // pages of one PDF stop the reader for every PDF.
    if (message !== READ_TOO_LONG) this.crashes.push(this.now());
    // Only what the worker was on is to blame, and only for a crash or for
    // running out of time. Opening a document again after a crash already
    // worked once, so the crash that stops it says nothing of the file; nor
    // does an answer the worker garbled.
    const weight =
      message === READ_TOO_LONG
        ? TIMEOUT_WEIGHT
        : message === READ_CRASHED
          ? CRASH_WEIGHT
          : 0;
    if (current && !current.quiet && !all && weight > 0) {
      this.harmed(current.ask, weight, message);
    }
    this.replace();
    if (current) this.fail(current, message);
    if (all) this.failAll(new PdfError(message));
    this.pump();
  }

  /** Fails an ask that went wrong. One sent quietly fails the ask it was
   *  sent for, which is still waiting: opening its document again is what
   *  went wrong, so asking again would only do the same. */
  private fail(pending: Pending, message: string) {
    const owner = pending.quiet ? pending.for : pending;
    if (!owner) return;
    for (const list of this.waiting) {
      const at = list.indexOf(owner);
      if (at !== -1) list.splice(at, 1);
    }
    this.settle(owner, new PdfError(message));
  }

  /** Stops the worker and forgets what it knew. A successor, if one was
   *  started, takes over at the next ask. */
  private replace() {
    const { worker } = this;
    this.worker = null;
    this.known.clear();
    this.grown = false;
    this.clearTimer(this.deadline);
    this.deadline = null;
    const { current } = this;
    this.current = null;
    if (current) this.fail(current, READ_CRASHED);
    try {
      worker?.kill();
    } catch {
      // Already gone.
    }
  }

  private failAll(error: Error) {
    for (const list of this.waiting) {
      for (const pending of list.splice(0)) this.settle(pending, error);
    }
    if (this.current) {
      const { current } = this;
      this.current = null;
      this.clearTimer(this.deadline);
      this.deadline = null;
      this.settle(current, error);
    }
  }

  /** Answers an ask, once: one cancelled was told so when it was, and
   *  what comes later is dropped. */
  private settle(pending: Pending, outcome: unknown) {
    if (pending.quiet || pending.done) return;
    pending.done = true;
    pending.release();
    if (outcome instanceof Error) pending.reject(outcome);
    else pending.resolve(outcome);
  }
}

let reader: PdfReader | null = null;

/** Puts in another reader (tests: one over a fake worker); null goes back
 *  to the app's own. */
export function setPdfReader(next: PdfReader | null) {
  reader = next;
}

/** The reader PDF screens use: one set in tests, or else, in the app, a
 *  worker process started on first use and ended with the core. */
export function pdfReader(): PdfReader {
  if (reader) return reader;
  const fork = appFork('reader');
  if (!fork) throw new PdfError('PDF tools only run in the app.');
  const made = new PdfReader({ fork });
  stopOnQuit(() => made.stop());
  reader = made;
  return made;
}
