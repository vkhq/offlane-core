// SPDX-License-Identifier: GPL-3.0-or-later
// A connection to the core for programs written in TypeScript: the desktop
// app, the bridge AI apps start, and tests. It checks that what answers at
// the socket is the core before telling it anything, says `hello` to each
// connection's challenge, and keeps the connection going for as long as the
// program wants it: when the core restarts (a new version, a crash) the
// client tries again, soon at first and then less often, says `hello` once
// more and follows again what it followed. A call under way when the core
// went fails at once with words a person can read, rather than waiting for
// an answer that will never come. The wire is the only contract: nothing
// here is needed to talk to the core, and nothing here knows which program
// it runs in. No Electron import.

import { connect as dial, type Socket } from 'node:net';

import type { Scope } from '../../shared/core/scopes';
import {
  EVENT_METHOD,
  isTopic,
  SUBSCRIBE_METHOD,
  type Topic,
  topicRules,
  UNSUBSCRIBE_METHOD,
} from '../../shared/core/topics';
import {
  announcesBinary,
  type CoreError,
  ErrorCode,
  type Message,
  type Response,
  WireError,
} from '../../shared/core/wire';
import { PICTURE_TOO_LARGE } from '../../shared/pdf/signatures';
import {
  encodeMessage,
  type Incoming,
  MessageReader,
} from '../transport/frames';
import {
  type BuildKind,
  type Challenge,
  PROTOCOL,
  type Welcome,
} from '../transport/handshake';
import { Backoff, type BackoffLimits } from './reconnect';

export type { Challenge, Welcome } from '../transport/handshake';
export { backoffDelay, RECONNECT_MAX_MS, RECONNECT_MIN_MS } from './reconnect';

/** The notification the core sends first on every connection. */
const CHALLENGE_METHOD = 'challenge';

/** The notification that asks the core to stop a call under way. */
const CANCEL_METHOD = 'cancel';

/** How long the check passed in has to say whether the core is the core. */
export const VERIFY_SERVER_MS = 2_000;

/**
 * How long a connection has, from being made to being let in. The core
 * gives a client 5 seconds to say `hello`; this is longer, so that the core,
 * not the client, is the one to decide a slow `hello` was too slow.
 */
export const HANDSHAKE_WITHIN_MS = 10_000;

/** What a client says in `hello`. Its fields are the wire's own. */
export type ClientHello = {
  /** The lowest and highest wire versions this client speaks. Defaults to
   *  the versions this package speaks. */
  protocol?: readonly [number, number];
  /** Which kind of client this is: `app`, `mcp`, `cli`. */
  client: string;
  /** The client's own version. */
  version: string;
  build: BuildKind;
  /** An access key, for kinds that need one. Never logged. */
  key?: string;
  /** The answer to the core's challenge, as hex, for Offlane's own app. */
  proof?: string;
  /** The development secret beside the socket, as hex. */
  dev?: string;
  host?: { team?: string; id?: string; name: string };
};

/**
 * What to say in `hello`. A function is asked again for every connection,
 * with that connection's challenge, so a proof is made for the challenge it
 * answers, and a development secret the core made afresh when it restarted
 * is read afresh too.
 */
export type HelloSource =
  | ClientHello
  | ((challenge: Challenge) => ClientHello | Promise<ClientHello>);

/**
 * Checks that the program at the other end of a fresh socket is the core,
 * before anything is sent on it, so a program that took the socket's place
 * never hears a key. On a Mac this reads the server's code signature; false,
 * a throw or no answer in time means it isn't the core.
 */
export type VerifyServer = (socket: Socket) => boolean | Promise<boolean>;

export type ConnectOptions = {
  verifyServer: VerifyServer;
  /** The shortest and longest wait between tries after losing the core. */
  backoff?: Partial<BackoffLimits>;
  /** False to give up as soon as the core is lost, rather than try again. */
  reconnect?: boolean;
  verifyWithinMs?: number;
  handshakeWithinMs?: number;
  /** For the client's log. Never told a key, a proof or a secret. */
  log?: (line: string) => void;
  /** For tests: where the waits' randomness comes from. */
  random?: () => number;
};

/**
 * Where the client is: talking to the core, trying to reach it again, or
 * finished (closed by its program, or turned away by the core).
 */
export type ClientState = 'connected' | 'reconnecting' | 'gone';

/** Why a connection couldn't be made, or was given up. */
export type ConnectFault =
  /** Nothing answered at the socket. */
  | 'unreachable'
  /** What answered failed the check that it is the core. */
  | 'not-core'
  /** The core turned this client away: its key, version or build. */
  | 'refused'
  /** The core is too busy for this client now: too many connections. */
  | 'busy'
  /** What answered didn't follow the wire's rules. */
  | 'broken'
  /** No answer in time. */
  | 'timeout'
  /** The program closed the client. */
  | 'closed';

const CONNECT_WORDS: Readonly<Record<ConnectFault, string>> = {
  unreachable: "Offlane's background process isn't running.",
  'not-core':
    "Something other than Offlane's background process answered, so Offlane didn't connect to it.",
  refused: "Offlane's background process turned this client away.",
  busy: "Offlane's background process is busy. Try again in a moment.",
  broken:
    "Offlane's background process answered in a way this client doesn't understand.",
  timeout: "Offlane's background process didn't answer in time.",
  closed: 'This connection to Offlane was closed.',
};

/** A connection that couldn't be made or kept. */
export class CoreConnectError extends Error {
  readonly fault: ConnectFault;
  /** What the core said, when it was the core that turned the client away. */
  readonly error?: CoreError;

  constructor(fault: ConnectFault, error?: CoreError) {
    super(error?.message ?? CONNECT_WORDS[fault]);
    this.name = 'CoreConnectError';
    this.fault = fault;
    if (error) this.error = error;
  }
}

/**
 * Why a call failed:
 * - `core`: the core answered with an error.
 * - `restarted`: the core went while the call was under way.
 * - `unavailable`: the client is reaching the core again; nothing was sent.
 * - `closed`: the program closed the client.
 * - `cancelled`: the call's signal fired.
 * - `invalid`: the call couldn't be written, so was never sent.
 */
export type CallFailure =
  | 'core'
  | 'restarted'
  | 'unavailable'
  | 'closed'
  | 'cancelled'
  | 'invalid';

const CALL_WORDS: Readonly<Record<Exclude<CallFailure, 'core'>, CoreError>> = {
  restarted: {
    code: ErrorCode.failed,
    message: "Offlane's background process restarted. Try again.",
  },
  unavailable: {
    code: ErrorCode.failed,
    message:
      "Offlane's background process isn't reachable right now. Try again in a moment.",
  },
  closed: {
    code: ErrorCode.failed,
    message: 'This connection to Offlane was closed.',
  },
  cancelled: { code: ErrorCode.failed, message: 'Cancelled.' },
  invalid: {
    code: ErrorCode.invalid,
    message: "This request couldn't be sent to Offlane's background process.",
  },
};

/**
 * What is said of a call too large for one message, for a method that says
 * so in words of its own. It is never sent: the core closes a connection
 * that a longer message comes on, and could only say less.
 */
const TOO_LARGE_WORDS: ReadonlyMap<string, string> = new Map([
  ['signatures.add', PICTURE_TOO_LARGE],
]);

/** Why a call couldn't be written, as the error its caller is given. */
function unwritten(method: string, error: WireError): CoreCallError {
  const message =
    error.fault === 'too-large' ? TOO_LARGE_WORDS.get(method) : undefined;
  return new CoreCallError(
    'invalid',
    message ? { code: ErrorCode.invalid, message } : undefined,
  );
}

/** A call that didn't succeed, with the core's error when it gave one, or
 *  other words than the usual ones for why. */
export class CoreCallError extends Error {
  readonly reason: CallFailure;
  readonly code: number;
  readonly data?: CoreError['data'];

  constructor(reason: CallFailure, error?: CoreError) {
    const said =
      error ??
      (reason === 'core'
        ? { code: ErrorCode.failed, message: 'Something went wrong.' }
        : CALL_WORDS[reason]);
    super(said.message);
    this.name = 'CoreCallError';
    this.reason = reason;
    this.code = said.code;
    if (said.data) this.data = said.data;
  }

  /** The error as the wire carries it, to hand on unchanged. */
  toCoreError(): CoreError {
    return this.data
      ? { code: this.code, message: this.message, data: this.data }
      : { code: this.code, message: this.message };
  }
}

export type CallOptions = {
  /** Cancels the call: the core is asked to stop it, and it fails at once. */
  signal?: AbortSignal;
  /** The call's answer carries bytes: give them with the result. */
  binary?: boolean;
};

/** An answer with the bytes that followed it, or null if none did. */
export type BinaryAnswer<R> = { result: R; bytes: Buffer | null };

/** One event the core told this client of. */
export type CoreEvent = { topic: string; data: unknown };

type Listeners = {
  event: (event: CoreEvent) => void;
  state: (state: ClientState, error?: CoreConnectError) => void;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const HEX_NONCE = /^[0-9a-f]{64}$/;

/** The challenge's params, or null when they aren't one. */
function readChallenge(params: unknown): Challenge | null {
  if (!isRecord(params)) return null;
  const { nonce, connection } = params;
  if (typeof nonce !== 'string' || !HEX_NONCE.test(nonce)) return null;
  if (
    typeof connection !== 'string' ||
    connection.length === 0 ||
    connection.length > 128
  ) {
    return null;
  }
  return { nonce, connection };
}

/**
 * The answer to `hello`, or null when it isn't one this client can use: it
 * must name a version the client asked for and the connection it was
 * challenged on.
 */
function readWelcome(
  result: unknown,
  challenge: Challenge,
  asked: readonly [number, number],
): Welcome | null {
  if (!isRecord(result)) return null;
  const { protocol, core, principal, scopes, connection } = result;
  if (
    typeof protocol !== 'number' ||
    !Number.isSafeInteger(protocol) ||
    protocol < asked[0] ||
    protocol > asked[1]
  ) {
    return null;
  }
  if (typeof core !== 'string' || connection !== challenge.connection) {
    return null;
  }
  if (
    !isRecord(principal) ||
    typeof principal.kind !== 'string' ||
    typeof principal.name !== 'string'
  ) {
    return null;
  }
  if (!Array.isArray(scopes) || !scopes.every((s) => typeof s === 'string')) {
    return null;
  }
  return result as Welcome;
}

/** A promise that settles at most once, from outside. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** What a link tells its client once it is let in. */
type LinkHandler = {
  incoming(incoming: Incoming): void;
  /** The socket closed, for whatever reason. */
  closed(): void;
};

/** One socket to the core, from the moment it is let in. */
type Link = {
  readonly welcome: Welcome;
  readonly open: boolean;
  send(message: Message): void;
  close(): void;
};

/**
 * Makes one connection: dials, checks the server, answers its challenge with
 * `hello`, and waits to be let in. Nothing is written to the socket until
 * the server has passed its check, and nothing it sends is read before then.
 */
function openLink(
  file: string,
  source: HelloSource,
  options: ConnectOptions,
  handler: LinkHandler,
  helloId: number,
): Promise<Link> {
  const verifyMs = options.verifyWithinMs ?? VERIFY_SERVER_MS;
  const handshakeMs = options.handshakeWithinMs ?? HANDSHAKE_WITHIN_MS;
  const result = deferred<Link>();
  const socket = dial(file);
  let phase:
    | 'dialling'
    | 'verifying'
    | 'challenge'
    | 'hello'
    | 'ready'
    | 'done' = 'dialling';
  let challenge: Challenge | null = null;
  let welcome: Welcome | null = null;
  let asked: readonly [number, number] = [PROTOCOL.lowest, PROTOCOL.highest];

  const fail = (fault: ConnectFault, error?: CoreError) => {
    if (phase === 'ready' || phase === 'done') return;
    phase = 'done';
    clearTimeout(timer);
    socket.destroy();
    result.reject(new CoreConnectError(fault, error));
  };

  const timer = setTimeout(() => fail('timeout'), handshakeMs);

  socket.on('error', () => {
    // The 'close' that follows says what became of the connection.
  });
  socket.once('close', () => {
    if (phase === 'ready') {
      phase = 'done';
      handler.closed();
      return;
    }
    fail(phase === 'dialling' ? 'unreachable' : 'broken');
  });

  const link: Link = {
    get welcome() {
      if (!welcome) throw new Error('This connection was not let in.');
      return welcome;
    },
    get open() {
      return phase === 'ready' && !socket.destroyed;
    },
    send(message) {
      if (phase !== 'ready' || socket.destroyed) {
        throw new CoreCallError('restarted');
      }
      socket.write(encodeMessage(message));
    },
    close() {
      socket.destroy();
    },
  };

  const sayHello = async (said: Challenge) => {
    const hello = typeof source === 'function' ? await source(said) : source;
    if (phase !== 'challenge') return;
    const protocol = hello.protocol ?? [PROTOCOL.lowest, PROTOCOL.highest];
    asked = protocol;
    phase = 'hello';
    socket.write(
      encodeMessage({
        jsonrpc: '2.0',
        id: helloId,
        method: 'hello',
        params: { ...hello, protocol: [protocol[0], protocol[1]] },
      }),
    );
  };

  /** Everything the server sends before this connection is let in. */
  const greet = (incoming: Incoming) => {
    if (phase === 'challenge') {
      const said =
        incoming.type === 'notification' &&
        incoming.message.method === CHALLENGE_METHOD
          ? readChallenge(incoming.message.params)
          : null;
      if (!said) return fail('broken');
      challenge = said;
      // The hello is made without a key ever reaching a log: a failure to
      // make it is told only as a broken handshake.
      sayHello(said).catch(() => fail('broken'));
      return;
    }
    if (
      phase !== 'hello' ||
      incoming.type !== 'response' ||
      incoming.message.id !== helloId ||
      challenge === null
    ) {
      return fail('broken');
    }
    const answer = incoming.message;
    if ('error' in answer) {
      const code = answer.error.code;
      return fail(
        code === ErrorCode.unauthenticated
          ? 'refused'
          : code === ErrorCode.rateLimited
            ? 'busy'
            : 'broken',
        answer.error,
      );
    }
    welcome = readWelcome(answer.result, challenge, asked);
    if (!welcome) return fail('broken');
    phase = 'ready';
    clearTimeout(timer);
    result.resolve(link);
  };

  const read = () => {
    const reader = new MessageReader('client');
    socket.on('data', (chunk: Buffer) => {
      let incoming: Incoming[];
      try {
        incoming = reader.push(chunk);
      } catch {
        // After a bad frame nothing that follows can be read in step.
        if (phase === 'ready') socket.destroy();
        else fail('broken');
        return;
      }
      for (const message of incoming) {
        if (socket.destroyed || phase === 'done') return;
        if (phase === 'ready') handler.incoming(message);
        else greet(message);
      }
    });
  };

  socket.once('connect', () => {
    if (phase !== 'dialling') return;
    phase = 'verifying';
    let verdict: Promise<boolean>;
    try {
      verdict = Promise.resolve(options.verifyServer(socket));
    } catch {
      verdict = Promise.resolve(false);
    }
    let verifyTimer: NodeJS.Timeout | undefined;
    Promise.race([
      verdict.catch(() => false),
      new Promise<boolean>((done) => {
        verifyTimer = setTimeout(() => done(false), verifyMs);
      }),
    ])
      .then((isCore) => {
        clearTimeout(verifyTimer);
        if (phase !== 'verifying') return;
        if (isCore !== true) return fail('not-core');
        phase = 'challenge';
        read();
      })
      .catch(() => fail('broken'));
  });

  return result.promise;
}

type Pending = {
  binary: boolean;
  resolve: (value: unknown) => void;
  reject: (error: CoreCallError) => void;
  /** The answer, kept while the bytes it announced are on their way. */
  answer?: { result: unknown };
  /** Stops listening to the call's signal. */
  done: () => void;
};

/**
 * A client of the core. Made by `connect`; see the file's opening words for
 * what it keeps doing until `close`.
 */
export class CoreClient {
  readonly #file: string;
  readonly #hello: HelloSource;
  readonly #options: ConnectOptions;
  readonly #backoff: Backoff;
  readonly #pending = new Map<number, Pending>();
  /** The topics this client follows, restored on every new connection. */
  readonly #wanted = new Set<Topic>();
  readonly #listeners: { [K in keyof Listeners]: Set<Listeners[K]> } = {
    event: new Set(),
    state: new Set(),
  };
  #state: ClientState = 'reconnecting';
  #link: Link | null = null;
  #welcome: Welcome | null = null;
  #nextId = 1;
  #retry: NodeJS.Timeout | null = null;
  #started = false;

  /** Use `connect`. */
  constructor(file: string, hello: HelloSource, options: ConnectOptions) {
    this.#file = file;
    this.#hello = hello;
    this.#options = options;
    this.#backoff = new Backoff(options.backoff, options.random);
  }

  /** Where the client is now. */
  get state(): ClientState {
    return this.#state;
  }

  /** The core's answer to the latest `hello`: its version, who this client
   *  is to it and what it may do. Changes on every reconnection. */
  get welcome(): Welcome | null {
    return this.#welcome;
  }

  /** The scopes the core gave this connection. */
  get scopes(): readonly Scope[] {
    return this.#welcome?.scopes ?? [];
  }

  /** The topics followed now, and on every reconnection. */
  get topics(): Topic[] {
    return [...this.#wanted];
  }

  /**
   * Listens for events the core sends, or for the client's state. After a
   * reconnection the client is `connected` again, and anything followed may
   * have changed while it was away, so a listener should ask afresh then, as
   * it should on the `lagged` event. Gives a function that stops listening.
   */
  on<K extends keyof Listeners>(name: K, listener: Listeners[K]): () => void {
    const set = this.#listeners[name] as Set<Listeners[K]>;
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  /**
   * Calls a method. Fails with a CoreCallError: the core's own error, or
   * at once when the core goes while the call is under way, or when it
   * isn't connected.
   */
  call<R = unknown>(
    method: string,
    params: unknown,
    options: CallOptions & { binary: true },
  ): Promise<BinaryAnswer<R>>;
  call<R = unknown>(
    method: string,
    params?: unknown,
    options?: CallOptions,
  ): Promise<R>;
  call(
    method: string,
    params?: unknown,
    options: CallOptions = {},
  ): Promise<unknown> {
    if (this.#state === 'gone') {
      return Promise.reject(new CoreCallError('closed'));
    }
    const link = this.#link;
    if (this.#state !== 'connected' || !link?.open) {
      return Promise.reject(new CoreCallError('unavailable'));
    }
    return this.#request(link, method, params, options);
  }

  /**
   * Follows topics, adding to those already followed, and gives every topic
   * now followed. While the client is reaching the core again, the topics
   * are noted and asked for once it is back. A topic the core won't let this
   * client follow fails the whole call, and none of its topics are added.
   */
  async subscribe(topics: readonly Topic[]): Promise<Topic[]> {
    if (this.#state === 'gone') throw new CoreCallError('closed');
    const added = topics.filter((topic) => !this.#wanted.has(topic));
    for (const topic of added) {
      if (isTopic(topic)) this.#wanted.add(topic);
    }
    const link = this.#link;
    if (this.#state !== 'connected' || !link?.open) return this.topics;
    try {
      const result = await this.#request(link, SUBSCRIBE_METHOD, {
        topics: [...topics],
      });
      this.#followed(result);
    } catch (error) {
      if (error instanceof CoreCallError && error.reason === 'core') {
        for (const topic of added) this.#wanted.delete(topic);
        throw error;
      }
      // Lost on the way: the topics are asked for again on reconnection.
      if (!(error instanceof CoreCallError && error.reason === 'restarted')) {
        throw error;
      }
    }
    return this.topics;
  }

  /** Stops following topics, and gives every topic still followed. */
  async unsubscribe(topics: readonly Topic[]): Promise<Topic[]> {
    if (this.#state === 'gone') throw new CoreCallError('closed');
    for (const topic of topics) this.#wanted.delete(topic);
    const link = this.#link;
    if (this.#state !== 'connected' || !link?.open) return this.topics;
    try {
      await this.#request(link, UNSUBSCRIBE_METHOD, { topics: [...topics] });
    } catch (error) {
      if (!(error instanceof CoreCallError && error.reason === 'restarted')) {
        throw error;
      }
    }
    return this.topics;
  }

  /**
   * Closes the connection for good. Calls under way fail, nothing is tried
   * again, and the core carries on with whatever work the client started.
   */
  close(): void {
    this.#giveUp(null);
  }

  /** Makes the first connection; fails if it can't be made. `connect`
   *  calls it; it runs once. */
  async start(): Promise<void> {
    if (this.#started) throw new Error('This client has already started.');
    this.#started = true;
    try {
      await this.#attach();
    } catch (error) {
      this.#giveUp(null);
      throw error;
    }
  }

  #log(line: string) {
    try {
      this.#options.log?.(line);
    } catch {
      // A log that fails must not take the client with it.
    }
  }

  #emit<K extends keyof Listeners>(name: K, ...args: Parameters<Listeners[K]>) {
    // A Set visits each listener once even if one removes itself meanwhile.
    for (const listener of this.#listeners[name]) {
      try {
        (listener as (...a: Parameters<Listeners[K]>) => void)(...args);
      } catch {
        this.#log(`A ${name} listener failed.`);
      }
    }
  }

  #setState(state: ClientState, error?: CoreConnectError) {
    if (this.#state === state) return;
    this.#state = state;
    this.#emit('state', state, error);
  }

  /** Takes the core's list of followed topics as the client's own. */
  #followed(result: unknown) {
    const topics = isRecord(result) ? result.topics : null;
    if (!Array.isArray(topics)) return;
    this.#wanted.clear();
    for (const topic of topics) if (isTopic(topic)) this.#wanted.add(topic);
  }

  /** Connects, says hello, and follows again what was followed. */
  async #attach(): Promise<void> {
    const id = this.#nextId++;
    // Known once let in; a socket can only close after that.
    let opened: Link | null = null;
    const link = await openLink(
      this.#file,
      this.#hello,
      this.#options,
      {
        incoming: (incoming) => this.#incoming(incoming),
        closed: () => {
          if (opened) this.#lost(opened);
        },
      },
      id,
    );
    opened = link;
    if (this.#state === 'gone') {
      link.close();
      return;
    }
    this.#link = link;
    this.#welcome = link.welcome;
    // Only what this connection may follow is asked for, so a grant that
    // lost a scope while away still gets the rest.
    const held = new Set<string>(link.welcome.scopes);
    const topics = [...this.#wanted].filter((topic) =>
      held.has(topicRules[topic].scope),
    );
    if (topics.length > 0) {
      try {
        this.#followed(await this.#request(link, SUBSCRIBE_METHOD, { topics }));
      } catch (error) {
        if (error instanceof CoreCallError && error.reason === 'core') {
          this.#log("Topics followed before couldn't be followed again.");
        } else {
          link.close();
          throw new CoreConnectError('broken');
        }
      }
    }
    if (!link.open) throw new CoreConnectError('broken');
    this.#backoff.reset();
    this.#setState('connected');
  }

  #request(
    link: Link,
    method: string,
    params: unknown,
    options: CallOptions = {},
  ): Promise<unknown> {
    const { signal, binary = false } = options;
    if (signal?.aborted) return Promise.reject(new CoreCallError('cancelled'));
    const id = this.#nextId++;
    try {
      link.send({ jsonrpc: '2.0', id, method, params });
    } catch (error) {
      return Promise.reject(
        error instanceof CoreCallError
          ? error
          : error instanceof WireError
            ? unwritten(method, error)
            : new CoreCallError('restarted'),
      );
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.#pending.has(id)) return;
        this.#pending.delete(id);
        if (link.open) {
          try {
            link.send({
              jsonrpc: '2.0',
              method: CANCEL_METHOD,
              params: { id },
            });
          } catch {
            // The core went too; the call is over either way.
          }
        }
        reject(new CoreCallError('cancelled'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#pending.set(id, {
        binary,
        resolve,
        reject,
        done: () => signal?.removeEventListener('abort', onAbort),
      });
    });
  }

  #settle(id: number, settle: (pending: Pending) => void) {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    pending.done();
    settle(pending);
  }

  #incoming(incoming: Incoming) {
    switch (incoming.type) {
      case 'response':
        this.#answer(incoming.message);
        return;
      case 'binary':
        this.#settle(incoming.id, (pending) => {
          const result = pending.answer?.result;
          pending.resolve(
            pending.binary ? { result, bytes: incoming.bytes } : result,
          );
        });
        return;
      case 'notification': {
        const { method, params } = incoming.message;
        if (method !== EVENT_METHOD || !isRecord(params)) return;
        if (typeof params.topic !== 'string') return;
        this.#emit('event', { topic: params.topic, data: params.data });
        return;
      }
      default:
        return;
    }
  }

  #answer(response: Response) {
    const pending = this.#pending.get(response.id);
    // An answer to a call that was cancelled, or to none: let go. Its bytes,
    // if it announced any, find no call either.
    if (!pending) return;
    if ('error' in response) {
      this.#settle(response.id, (p) =>
        p.reject(new CoreCallError('core', response.error)),
      );
      return;
    }
    if (announcesBinary(response)) {
      pending.answer = { result: response.result };
      return;
    }
    this.#settle(response.id, (p) =>
      p.resolve(
        p.binary ? { result: response.result, bytes: null } : response.result,
      ),
    );
  }

  /** Fails every call under way, as the connection they were on is gone. */
  #failPending(reason: 'restarted' | 'closed') {
    const all = [...this.#pending.values()];
    this.#pending.clear();
    for (const pending of all) {
      pending.done();
      pending.reject(new CoreCallError(reason));
    }
  }

  /** The connection closed without the program asking. */
  #lost(link: Link) {
    if (this.#link !== link) return;
    this.#link = null;
    this.#failPending('restarted');
    if (this.#state === 'gone') return;
    if (this.#options.reconnect === false) {
      this.#giveUp(new CoreConnectError('unreachable'));
      return;
    }
    this.#log("Lost Offlane's background process; trying again.");
    this.#setState('reconnecting');
    this.#schedule();
  }

  #schedule() {
    if (this.#state === 'gone' || this.#retry) return;
    this.#retry = setTimeout(() => {
      this.#retry = null;
      this.#attach().catch((error: unknown) => {
        if (this.#state === 'gone') return;
        if (error instanceof CoreConnectError && error.fault === 'refused') {
          // Turned away on purpose (a revoked key, another version): trying
          // the same again would be turned away again.
          this.#giveUp(error);
          return;
        }
        this.#schedule();
      });
    }, this.#backoff.next());
  }

  #giveUp(error: CoreConnectError | null) {
    if (this.#state === 'gone') return;
    if (this.#retry) clearTimeout(this.#retry);
    this.#retry = null;
    const link = this.#link;
    this.#link = null;
    this.#failPending('closed');
    link?.close();
    this.#setState('gone', error ?? new CoreConnectError('closed'));
  }
}

/**
 * Connects to the core at `file`, the socket's path, and is let in with
 * `hello`. Fails with a CoreConnectError when the first connection can't be
 * made; once made, the client keeps it going until `close`.
 */
export async function connect(
  file: string,
  hello: HelloSource,
  options: ConnectOptions,
): Promise<CoreClient> {
  const client = new CoreClient(file, hello, options);
  await client.start();
  return client;
}
