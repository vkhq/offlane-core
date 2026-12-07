// SPDX-License-Identifier: GPL-3.0-or-later
// One connection's life after the socket has let its peer in: the challenge,
// `hello` within its deadline, then calls to the method table as the
// principal the handshake found, each with its own way to be cancelled. A
// refused handshake is answered once and the connection closed. Closing a
// connection cancels its calls still under way, ends what it followed and
// lets go of what it held (open PDFs, tickets), never the jobs it started:
// those belong to the person and outlive every client.

import { randomBytes } from 'node:crypto';

import type { CallOutcome, CoreError } from '../../shared/core/errors';
import { ownerKey, type OwnerKey } from '../../shared/core/owner';
import type { Principal } from '../../shared/core/principal';
import type { Scope } from '../../shared/core/scopes';
import {
  announcesBinary,
  ErrorCode,
  type Notification,
  type Request,
  type Response,
} from '../../shared/core/wire';
import type { AuditEntry, CallContext } from '../api/method';
import type { ConnectionEvents, EventSink, Follower } from './events';
import { failureNote } from './failure';
import type { Incoming } from './frames';
import {
  type Challenge,
  handshake,
  HandshakeRefused,
  type HandshakeEnv,
  HELLO_WITHIN_MS,
  SECRET_BYTES,
} from './handshake';
import { Limits } from './limits';
import type { Connection, ConnectionHandler } from './server';

/** Calls one connection may have under way at once. */
export const MAX_IN_FLIGHT = 64;

/**
 * The page a call is owned by, for clients that don't name one. The wire has
 * no field for a page yet, so every call on a connection is this page's.
 */
export const DEFAULT_PAGE = '0';

/** The method table, as a session calls it. */
export type CallMethod = (
  name: string,
  ctx: CallContext,
  params: unknown,
) => Promise<CallOutcome>;

export type SessionOptions = {
  /** Calls a method: the registry's `call`. */
  call: CallMethod;
  handshake: HandshakeEnv;
  /** Lets go of everything a closed connection held. */
  forgetConnection: (connection: string) => void;
  /** Keeps what a connection follows once it is let in: the event router's
   *  `attach`. Without it, `subscribe` is a method like any other. */
  events?: (follower: Follower, sink: EventSink) => ConnectionEvents;
  /** Writes what a grant did to the audit log. Never told of the app. */
  audit?: (principal: Principal, entry: AuditEntry) => void;
  /** For the core's log. Never told a key, a proof or a secret. */
  log?: (line: string) => void;
  /** Told of each connection as it is let in, after its welcome is sent. */
  onJoin?: (info: SessionInfo) => void;
  helloWithinMs?: number;
  maxInFlight?: number;
  /**
   * The limits shared by every connection: a grant's connections and calls,
   * and processes that keep failing to say hello. Made here when not given,
   * so they always apply.
   */
  limits?: Limits;
  /** For tests: where random bytes come from. */
  random?: (size: number) => Buffer;
  /**
   * For a kind of client that speaks something other than frames once it is
   * let in (an AI app's MCP lines), what serves it. Null for kinds that stay
   * on frames.
   */
  takeover?: (client: string) => ServeTaken | null;
};

/**
 * A connection that has left frames behind, as whatever serves it sees it.
 * Who it is was settled by `hello`, and every call it makes still goes
 * through the method table as that principal, with its scopes and audit:
 * there is no second way to be allowed anything.
 */
export type Takeover = {
  readonly info: SessionInfo;
  /**
   * Calls a method as this connection. Not counted against the grant's
   * limit: the caller counts each request it reads with `allow`, however
   * many calls answering it takes.
   */
  call(
    name: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<CallOutcome>;
  /**
   * Counts one request against the grant's limit; false when over it, and
   * the refusal is written down as `audit` says. `method` is what was asked,
   * when it could be read.
   */
  allow(method?: string): boolean;
  /** Writes what the connection's grant did, or was refused, to the audit
   *  log, as a method's own entry is. Nothing for a first-party client. */
  audit(entry: AuditEntry): void;
  /** Sends text as it is. False once the connection is closing. */
  write(text: string): boolean;
  close(): void;
  log(line: string): void;
};

/** What serves a taken connection: told its bytes, then that it closed. */
export type TakenHandler = {
  data(chunk: Buffer): void;
  closed(): void;
};

export type ServeTaken = (taken: Takeover) => TakenHandler;

/** A connection that was let in, as anything outside a session sees it. */
export type SessionInfo = {
  readonly connection: string;
  readonly principal: Principal;
  readonly scopes: ReadonlySet<Scope>;
};

type Phase = 'waiting' | 'checking' | 'ready' | 'closed';

const unauthenticated = (message: string): CoreError => ({
  code: ErrorCode.unauthenticated,
  message,
});

const SAY_HELLO_FIRST = unauthenticated('Say hello first.');
const ALREADY_INTRODUCED = unauthenticated(
  'This connection has already said hello.',
);
const COULD_NOT_CHECK = unauthenticated(
  "Offlane's background process couldn't check this client. Try again.",
);
const TOO_MANY: CoreError = {
  code: ErrorCode.rateLimited,
  message: 'Too many calls at once.',
};
const SAME_ID: CoreError = {
  code: ErrorCode.invalid,
  message: 'A call with this id is already under way.',
};
const TOO_LARGE: CoreError = {
  code: ErrorCode.failed,
  message: 'The answer was too large to send.',
};
const NO_BYTES: CoreError = {
  code: ErrorCode.failed,
  message: 'The answer had no data to send.',
};
const TOO_FAST: CoreError = {
  code: ErrorCode.rateLimited,
  message: 'Too many calls. Try again in a moment.',
};
const TOO_MANY_FAILED: CoreError = {
  code: ErrorCode.rateLimited,
  message: 'Too many failed attempts to connect. Try again in a minute.',
};
const TOO_MANY_CONNECTIONS: CoreError = {
  code: ErrorCode.rateLimited,
  message: 'This app has too many connections open.',
};

/** A fresh connection id: 16 letters and digits a key can be made from. */
const newConnectionId = (random: (size: number) => Buffer) =>
  random(12).toString('base64url');

/**
 * Serves connections and keeps track of those let in, so a revoked grant's
 * connections can be cut at once. Give `serve` to the server as its
 * `onConnection`.
 */
/** What each session is given: the options, with the limits always there. */
type SessionSettings = SessionOptions & { limits: Limits };

export class Sessions {
  readonly #options: SessionSettings;
  readonly #live = new Set<Session>();

  constructor(options: SessionOptions) {
    this.#options = { ...options, limits: options.limits ?? new Limits() };
  }

  /** Starts serving a connection the socket has let in. */
  serve = (connection: Connection): ConnectionHandler => {
    const session = new Session(connection, this.#options, (s) =>
      this.#live.delete(s),
    );
    this.#live.add(session);
    return session.handler;
  };

  /** Connections being served, let in or still saying hello. */
  get size(): number {
    return this.#live.size;
  }

  /** The connections let in so far, for status and tests. */
  list(): SessionInfo[] {
    const out: SessionInfo[] = [];
    for (const session of this.#live) {
      const info = session.info;
      if (info) out.push(info);
    }
    return out;
  }

  /**
   * Closes every connection of one grant, as soon as it is revoked. Its calls
   * under way are cancelled; its jobs are not. Gives how many were closed.
   */
  closeGrant(grant: string): number {
    let closed = 0;
    for (const session of this.#live) {
      const principal = session.info?.principal;
      if (principal?.kind === 'grant' && principal.grant === grant) {
        session.close();
        closed += 1;
      }
    }
    return closed;
  }

  /** Closes every connection, for the core's shutdown. */
  closeAll(): void {
    for (const session of this.#live) session.close();
  }
}

type InFlight = { controller: AbortController };

class Session {
  readonly #connection: Connection;
  readonly #options: SessionSettings;
  readonly #gone: (session: Session) => void;
  readonly #id: string;
  readonly #nonce: Buffer;
  readonly #owner: OwnerKey;
  readonly #inFlight = new Map<number, InFlight>();
  readonly #deadline: NodeJS.Timeout;
  #phase: Phase = 'waiting';
  #info: SessionInfo | null = null;
  #events: ConnectionEvents | null = null;
  /** The grant whose connection this is, once it holds one of its places. */
  #joined: string | null = null;
  /** What serves this connection once it has left frames behind. */
  #taken: TakenHandler | null = null;

  readonly handler: ConnectionHandler;

  constructor(
    connection: Connection,
    options: SessionSettings,
    gone: (session: Session) => void,
  ) {
    this.#connection = connection;
    this.#options = options;
    this.#gone = gone;
    const random = options.random ?? randomBytes;
    this.#id = newConnectionId(random);
    this.#nonce = random(SECRET_BYTES);
    this.#owner = ownerKey(this.#id, DEFAULT_PAGE);
    this.handler = {
      message: (incoming) => this.#message(incoming),
      closed: () => this.#closed(),
    };
    // The deadline covers the check of `hello` too, so a key lookup that
    // never ends can't hold a connection open.
    this.#deadline = setTimeout(() => {
      if (this.#phase === 'waiting' || this.#phase === 'checking') {
        this.#log('A connection said no hello in time.');
        // Only silence counts against the client: a hello still being
        // checked is late because of the core, not because of it.
        if (this.#phase === 'waiting') this.#helloFailed();
        this.close();
      }
    }, options.helloWithinMs ?? HELLO_WITHIN_MS);
    this.#deadline.unref();

    const challenge: Challenge = {
      nonce: this.#nonce.toString('hex'),
      connection: this.#id,
    };
    this.#notify('challenge', challenge);
  }

  get info(): SessionInfo | null {
    return this.#info;
  }

  close(): void {
    if (this.#phase === 'closed') return;
    this.#connection.close();
    // The server tells the handler too, but a connection closed from here
    // stops serving at once, not once its socket has finished.
    this.#closed();
  }

  #log(line: string) {
    try {
      this.#options.log?.(line);
    } catch {
      // A log that fails must not take the connection with it.
    }
  }

  #notify(method: string, params: unknown) {
    const message: Notification = { jsonrpc: '2.0', method, params };
    this.#connection.send(message);
  }

  #answer(id: number, outcome: CallOutcome, bytes: Uint8Array | null = null) {
    if (this.#connection.closed) return;
    let response: Response =
      'result' in outcome
        ? { jsonrpc: '2.0', id, result: outcome.result }
        : { jsonrpc: '2.0', id, error: outcome.error };
    const binary = announcesBinary(response);
    if (binary && bytes === null) {
      // The client would wait for bytes that never come, and read the next
      // message as them.
      response = { jsonrpc: '2.0', id, error: NO_BYTES };
    }
    try {
      this.#connection.send(response);
    } catch {
      // The answer can't be written: too large, or not JSON. The client is
      // still told, so its call doesn't hang.
      this.#connection.send({ jsonrpc: '2.0', id, error: TOO_LARGE });
      return;
    }
    if (binary && bytes !== null) {
      try {
        this.#connection.sendBinary(bytes);
      } catch {
        // Bytes over the frame's limit: the answer that announced them has
        // gone already, so the connection can't be kept in step.
        this.#log('A binary answer was too large; the connection is closed.');
        this.close();
      }
    }
  }

  /** Counts a failed hello against the process on the other end. */
  #helloFailed() {
    this.#options.limits.helloFailed(this.#connection.peer.pid);
  }

  /** Answers once, then closes: how every refused handshake ends. */
  #refuse(id: number | null, error: CoreError) {
    if (id !== null) this.#answer(id, { error });
    this.close();
  }

  #message(incoming: Incoming) {
    if (this.#phase === 'closed') return;
    if (incoming.type !== 'request' && incoming.type !== 'notification') {
      if (this.#phase !== 'ready') this.#helloFailed();
      this.close();
      return;
    }
    const message = incoming.message;
    const id = incoming.type === 'request' ? incoming.message.id : null;

    if (this.#phase === 'waiting') {
      if (message.method !== 'hello' || id === null) {
        this.#log('A connection called before it said hello.');
        this.#helloFailed();
        this.#refuse(id, SAY_HELLO_FIRST);
        return;
      }
      // A process that keeps failing is turned away before anything it
      // sends is checked, so it can't make the core look up keys for it.
      if (this.#options.limits.helloRefused(this.#connection.peer.pid)) {
        this.#log(
          `A hello from pid ${this.#connection.peer.pid} was turned away for now.`,
        );
        this.#refuse(id, TOO_MANY_FAILED);
        return;
      }
      this.#phase = 'checking';
      void this.#hello(id, message.params).catch(() => this.close());
      return;
    }
    if (this.#phase === 'checking') {
      // Nothing is read until the client has its answer to `hello`.
      this.#log('A connection called before it was let in.');
      this.#helloFailed();
      this.#refuse(id, SAY_HELLO_FIRST);
      return;
    }

    if (message.method === 'hello') {
      this.#refuse(id, ALREADY_INTRODUCED);
      return;
    }
    if (incoming.type === 'notification') {
      if (message.method === 'cancel') this.#cancel(message.params);
      // Other notifications ask for nothing back, and are let go.
      return;
    }
    this.#call(incoming.message);
  }

  async #hello(id: number, params: unknown) {
    const info = this.#connection.peer;
    let admitted;
    try {
      admitted = await handshake(
        params,
        { peer: info, nonce: this.#nonce, connection: this.#id },
        this.#options.handshake,
      );
    } catch (error) {
      if (this.#phase !== 'checking') return;
      if (error instanceof HandshakeRefused) {
        this.#log(`A hello from pid ${info.pid} was refused: ${error.why}.`);
        this.#helloFailed();
        this.#refuse(id, unauthenticated(error.message));
      } else {
        // Its code or name only: the error's words could hold a path, and
        // it was made while a secret was being read.
        this.#log(
          `A hello from pid ${info.pid} couldn't be checked${failureNote(error)}.`,
        );
        this.#refuse(id, COULD_NOT_CHECK);
      }
      return;
    }
    if (this.#phase !== 'checking') return;
    const principal = admitted.principal;
    if (principal.kind === 'grant') {
      if (!this.#options.limits.joinGrant(principal.grant, this.#id)) {
        this.#log(
          `A connection for grant ${principal.grant} was one too many.`,
        );
        this.#refuse(id, TOO_MANY_CONNECTIONS);
        return;
      }
      this.#joined = principal.grant;
    }
    clearTimeout(this.#deadline);
    this.#info = {
      connection: this.#id,
      principal: admitted.principal,
      scopes: admitted.scopes,
    };
    this.#phase = 'ready';
    // The handshake has checked `client` is a kind it knows.
    const serve = this.#options.takeover?.(
      (params as { client: string }).client,
    );
    if (serve) {
      // The welcome is the last frame; what follows is the other protocol.
      this.#answer(id, { result: admitted.welcome });
      this.#take(serve, this.#info);
    } else {
      this.#events =
        this.#options.events?.(this.#info, this.#connection) ?? null;
      this.#answer(id, { result: admitted.welcome });
    }
    if (this.#phase !== 'ready') return;
    try {
      this.#options.onJoin?.(this.#info);
    } catch (error) {
      // Whoever listens is told of joins only; a failure of theirs never
      // costs the client its connection.
      this.#log(`Telling of a connection let in failed: ${String(error)}`);
    }
  }

  #cancel(params: unknown) {
    if (typeof params !== 'object' || params === null) return;
    const id = (params as { id?: unknown }).id;
    if (typeof id !== 'number') return;
    this.#inFlight.get(id)?.controller.abort();
  }

  #call(request: Request) {
    const info = this.#info;
    if (!info) return;
    const { id, method } = request;
    // Every call a grant makes counts, whatever becomes of it, so asking for
    // methods that don't exist is no way round the limit.
    if (!this.#allow(info, method)) {
      this.#answer(id, { error: TOO_FAST });
      return;
    }
    if (this.#inFlight.has(id)) {
      this.#answer(id, { error: SAME_ID });
      return;
    }
    // Following topics is this connection's own state, answered at once.
    const followed = this.#events?.call(method, request.params) ?? null;
    if (followed) {
      this.#answer(id, followed);
      return;
    }
    if (this.#inFlight.size >= (this.#options.maxInFlight ?? MAX_IN_FLIGHT)) {
      this.#answer(id, { error: TOO_MANY });
      return;
    }
    const controller = new AbortController();
    this.#inFlight.set(id, { controller });
    let bytes: Uint8Array | null = null;
    const ctx: CallContext = {
      ...this.#context(info, controller.signal),
      binary: (data) => {
        bytes = data;
      },
    };
    void this.#run(method, ctx, request.params)
      .then((outcome) => {
        this.#inFlight.delete(id);
        if (this.#phase !== 'ready') return;
        this.#answer(id, outcome, bytes);
      })
      .catch(() => this.close());
  }

  /**
   * Takes one call from a grant's allowance. A call over it is refused, and
   * written down as refused, though only now and then (see
   * Limits.noteTooFast). First-party clients have no allowance.
   */
  #allow(info: SessionInfo, method: string | undefined): boolean {
    const { principal } = info;
    if (principal.kind !== 'grant') return true;
    const limits = this.#options.limits;
    if (limits.takeCall(principal.grant)) return true;
    if (limits.noteTooFast(principal.grant)) {
      this.#audit(info, { method: method ?? 'unknown', outcome: 'refused' });
    }
    return false;
  }

  /** Writes what a grant did to the audit log; the app's calls are not. */
  #audit(info: SessionInfo, entry: AuditEntry) {
    if (info.principal.kind !== 'grant') return;
    try {
      this.#options.audit?.(info.principal, entry);
    } catch {
      this.#log('An audit entry could not be written.');
    }
  }

  /** A call's context, as this connection's principal, for any call it makes. */
  #context(info: SessionInfo, signal: AbortSignal): CallContext {
    return {
      principal: info.principal,
      scopes: info.scopes,
      owner: this.#owner,
      signal,
      audit: (entry) => this.#audit(info, entry),
    };
  }

  /** Calls the method table; a method that throws is a failed call. */
  #run(method: string, ctx: CallContext, params: unknown) {
    return this.#options.call(method, ctx, params).catch(
      (): CallOutcome => ({
        error: { code: ErrorCode.failed, message: 'Something went wrong.' },
      }),
    );
  }

  /**
   * Hands a connection that was just let in to what serves its kind's own
   * protocol. Its calls still reach the method table only through `#run`,
   * as this connection's principal.
   */
  #take(serve: ServeTaken, info: SessionInfo) {
    const taken: Takeover = {
      info,
      call: (name, params, signal) =>
        this.#phase === 'ready'
          ? this.#run(name, this.#context(info, signal), params)
          : Promise.resolve({
              error: { code: ErrorCode.failed, message: 'Disconnected.' },
            }),
      allow: (method) => this.#allow(info, method),
      audit: (entry) => this.#audit(info, entry),
      write: (text) => this.#phase === 'ready' && this.#connection.write(text),
      close: () => this.close(),
      log: (line) => this.#log(line),
    };
    try {
      this.#taken = serve(taken);
    } catch (error) {
      this.#log(`A connection couldn't be served: ${String(error)}`);
      this.close();
      return;
    }
    const handler = this.#taken;
    if (!this.#connection.switchToBytes((chunk) => handler.data(chunk))) {
      // Bytes came before the client had its welcome: it didn't wait to be
      // let in, so nothing it sent can be read as either protocol.
      this.#log('A connection spoke before it was let in.');
      this.close();
    }
  }

  #closed() {
    if (this.#phase === 'closed') return;
    this.#phase = 'closed';
    clearTimeout(this.#deadline);
    // Calls under way are told to stop; whatever they started for the person
    // (a job, a download) is not theirs to stop, and goes on.
    for (const { controller } of this.#inFlight.values()) controller.abort();
    this.#inFlight.clear();
    this.#events?.close();
    this.#events = null;
    const taken = this.#taken;
    this.#taken = null;
    try {
      taken?.closed();
    } catch {
      this.#log('A closed connection could not stop all it was doing.');
    }
    if (this.#joined !== null) {
      this.#options.limits.leaveGrant(this.#joined, this.#id);
      this.#joined = null;
    }
    try {
      this.#options.forgetConnection(this.#id);
    } catch {
      this.#log("A closed connection's things couldn't all be let go.");
    }
    this.#gone(this);
  }
}
