// SPDX-License-Identifier: GPL-3.0-or-later
// The speed bench's own small client of the core's socket, written from the
// wire alone (a 4-byte big-endian length, a kind byte, then a JSON-RPC
// message), so it talks the same way to a core of any age and depends on
// none of its code. It says hello as a development app, with the
// development secret, and notes when each answer and event arrived.

import { connect as dial, type Socket } from 'node:net';
import { performance } from 'node:perf_hooks';

const HEADER_BYTES = 5;
const JSON_KIND = 0;
/** No answer the bench waits for is bigger than this. */
const LARGEST_BODY = 16 * 1024 * 1024;
/** How long an answer may take before the bench gives up on it. */
const ANSWER_WITHIN_MS = 30_000;

/** An answer, with when it arrived. */
export interface Answered<T> {
  result: T;
  at: number;
}

/** An event, with when it arrived. */
export interface HeardEvent {
  topic: string;
  data: unknown;
  at: number;
}

type Waiting = {
  resolve: (answer: Answered<unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class BenchClient {
  readonly #socket: Socket;
  #buffer = Buffer.alloc(0);
  #nextId = 1;
  readonly #waiting = new Map<number, Waiting>();
  #challenge: (() => void) | null = null;
  #challenged = false;
  readonly #listeners = new Set<(event: HeardEvent) => void>();
  #closed = false;

  private constructor(socket: Socket) {
    this.#socket = socket;
    socket.on('data', (chunk: Buffer) => this.#take(chunk));
    socket.on('close', () =>
      this.#end(new Error('The core closed the socket.')),
    );
    socket.on('error', (error) => this.#end(error));
  }

  static open(file: string): Promise<BenchClient> {
    return new Promise((resolve, reject) => {
      const socket = dial(file);
      socket.once('connect', () => resolve(new BenchClient(socket)));
      socket.once('error', reject);
    });
  }

  /** Says hello as the app, in a development core, once challenged. */
  async hello(secret: string): Promise<void> {
    if (!this.#challenged) {
      await new Promise<void>((resolve) => (this.#challenge = resolve));
    }
    await this.call('hello', {
      protocol: [1, 1],
      client: 'app',
      version: '0.0.0-bench',
      build: 'development',
      dev: secret,
    });
  }

  /** Calls `method`, and gives its result with when it arrived; an error
   *  answer rejects, with the core's code in the message. */
  call<T>(method: string, params?: unknown): Promise<Answered<T>> {
    const id = this.#nextId++;
    const answer = new Promise<Answered<T>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        reject(new Error(`No answer to ${method}.`));
      }, ANSWER_WITHIN_MS);
      this.#waiting.set(id, {
        resolve: resolve as (answer: Answered<unknown>) => void,
        reject,
        timer,
      });
    });
    this.#send({
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined && { params }),
    });
    return answer;
  }

  /** Calls `listener` with each event, until the returned function is
   *  called. */
  listen(listener: (event: HeardEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  close(): void {
    this.#socket.destroy();
  }

  #send(message: object): void {
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    const header = Buffer.alloc(HEADER_BYTES);
    header.writeUInt32BE(body.length, 0);
    header[4] = JSON_KIND;
    this.#socket.write(Buffer.concat([header, body]));
  }

  #take(chunk: Buffer): void {
    const at = performance.now();
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (this.#buffer.length >= HEADER_BYTES) {
      const length = this.#buffer.readUInt32BE(0);
      const kind = this.#buffer[4];
      if (length > LARGEST_BODY) {
        this.#end(new Error('The core sent a frame too big for the bench.'));
        this.close();
        return;
      }
      if (this.#buffer.length < HEADER_BYTES + length) return;
      const body = this.#buffer.subarray(HEADER_BYTES, HEADER_BYTES + length);
      this.#buffer = this.#buffer.subarray(HEADER_BYTES + length);
      // A binary frame belongs to an answer the bench never asks for.
      if (kind !== JSON_KIND) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      } catch {
        continue;
      }
      this.#handle(message, at);
    }
  }

  #handle(message: Record<string, unknown>, at: number): void {
    if (typeof message.id === 'number' && !('method' in message)) {
      const waiting = this.#waiting.get(message.id);
      if (!waiting) return;
      this.#waiting.delete(message.id);
      clearTimeout(waiting.timer);
      const error = message.error as
        | { code?: number; message?: string }
        | undefined;
      if (error) {
        waiting.reject(
          new Error(`${error.message ?? 'Refused'} (${error.code ?? '?'})`),
        );
      } else {
        waiting.resolve({ result: message.result, at });
      }
      return;
    }
    if (message.method === 'challenge') {
      this.#challenged = true;
      this.#challenge?.();
      return;
    }
    if (message.method === 'event') {
      const params = message.params as { topic?: unknown; data?: unknown };
      if (typeof params?.topic !== 'string') return;
      const event = { topic: params.topic, data: params.data, at };
      for (const listener of this.#listeners) listener(event);
    }
  }

  #end(error: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiting of this.#waiting.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(error);
    }
    this.#waiting.clear();
  }
}
