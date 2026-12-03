// SPDX-License-Identifier: GPL-3.0-or-later
// Turns bytes from a socket into checked messages, and messages into bytes.
// Every peer is untrusted, so a frame's header is judged before any of its
// body is kept, every JSON body is checked against the wire's shape, and the
// first broken rule ends the reader: the caller closes the connection.

import {
  announcesBinary,
  FRAME_HEADER_BYTES,
  FRAME_LIMITS,
  FrameKind,
  jsonDepthWithin,
  MAX_JSON_DEPTH,
  parseMessage,
  WireError,
  type Message,
  type Notification,
  type Request,
  type Response,
} from '../../shared/core/wire';

/** One whole frame, as the decoder hands it on. */
export type Frame = { kind: FrameKind; body: Buffer };

/**
 * Splits a byte stream into frames, however it arrives: a frame split over
 * many chunks, or many frames in one chunk. A header asking for a body over
 * its kind's limit, or of a kind this reader doesn't take, is refused the
 * moment the header is complete, so nothing of that body is ever kept.
 */
export class FrameDecoder {
  readonly #kinds: ReadonlySet<FrameKind>;
  readonly #header = Buffer.alloc(FRAME_HEADER_BYTES);
  #headerFill = 0;
  #kind: FrameKind = FrameKind.json;
  #length = 0;
  /** The current body's pieces, copied, joined once the body is whole. */
  #pieces: Buffer[] = [];
  #filled = 0;
  #broken: WireError | null = null;

  constructor(kinds: readonly FrameKind[]) {
    this.#kinds = new Set(kinds);
  }

  /** Whether part of a frame has come and the rest not yet. */
  get partial(): boolean {
    return this.#headerFill > 0;
  }

  /**
   * Takes the next chunk and gives every frame it completes. Throws a
   * WireError at the first bad frame, and on every call after it: a chunk
   * holding a bad frame gives nothing, as the connection closes anyway.
   */
  push(chunk: Uint8Array): Frame[] {
    if (this.#broken) throw this.#broken;
    try {
      return this.#read(chunk);
    } catch (error) {
      this.#broken =
        error instanceof WireError
          ? error
          : new WireError('bad-message', 'A frame could not be read.');
      throw this.#broken;
    }
  }

  #read(chunk: Uint8Array): Frame[] {
    const frames: Frame[] = [];
    let at = 0;
    while (at < chunk.length) {
      if (this.#headerFill < FRAME_HEADER_BYTES) {
        const take = Math.min(
          FRAME_HEADER_BYTES - this.#headerFill,
          chunk.length - at,
        );
        this.#header.set(chunk.subarray(at, at + take), this.#headerFill);
        this.#headerFill += take;
        at += take;
        if (this.#headerFill < FRAME_HEADER_BYTES) break;
        this.#startBody();
      }
      const take = Math.min(this.#length - this.#filled, chunk.length - at);
      if (take > 0) {
        // Copied, so a caller reusing its buffer can't change a frame that
        // is still being gathered.
        this.#pieces.push(Buffer.from(chunk.subarray(at, at + take)));
        this.#filled += take;
        at += take;
      }
      if (this.#filled === this.#length) frames.push(this.#finish());
    }
    return frames;
  }

  #startBody() {
    const length = this.#header.readUInt32BE(0);
    const kind = this.#header[4] as FrameKind;
    if (!this.#kinds.has(kind)) {
      throw new WireError('bad-kind', 'A frame of a kind not read here came.');
    }
    if (length > FRAME_LIMITS[kind]) {
      throw new WireError('too-large', 'A frame was too large.');
    }
    this.#kind = kind;
    this.#length = length;
  }

  #finish(): Frame {
    const body =
      this.#pieces.length === 1
        ? this.#pieces[0]
        : Buffer.concat(this.#pieces, this.#length);
    const frame = { kind: this.#kind, body };
    this.#headerFill = 0;
    this.#length = 0;
    this.#pieces = [];
    this.#filled = 0;
    return frame;
  }
}

/**
 * Which end is reading. The core reads requests and notifications from a
 * client, and never binary frames. A client reads answers and notifications,
 * and one binary frame straight after each answer that announces it.
 */
export type Side = 'core' | 'client';

/** A message or binary result, as a reader hands it on. */
export type Incoming =
  | { type: 'request'; message: Request }
  | { type: 'notification'; message: Notification }
  | { type: 'response'; message: Response }
  /** The bytes of the answer with this id, which said they would follow. */
  | { type: 'binary'; id: number; bytes: Buffer };

const READS: Readonly<Record<Side, ReadonlySet<Incoming['type']>>> = {
  core: new Set(['request', 'notification']),
  client: new Set(['response', 'notification']),
};

// Fatal, so a body that isn't valid UTF-8 is refused rather than read with
// replacement characters that would no longer be what the peer sent.
const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Parses one JSON frame's body, refusing bad UTF-8, bad JSON and deep nesting. */
export function parseJsonBody(body: Uint8Array): unknown {
  let text: string;
  try {
    text = utf8.decode(body);
  } catch {
    throw new WireError('bad-json', 'A message was not UTF-8 text.');
  }
  if (!jsonDepthWithin(text, MAX_JSON_DEPTH)) {
    throw new WireError('bad-json', 'A message nested too deeply.');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new WireError('bad-json', 'A message was not valid JSON.');
  }
}

/**
 * Reads one connection's messages for one side: frames, then JSON, then the
 * message's shape, then whether this side is ever sent that kind of message,
 * then the pairing of binary frames with the answers that announce them.
 * Like the decoder, it is finished after its first error.
 */
export class MessageReader {
  readonly #side: Side;
  readonly #frames: FrameDecoder;
  /** The id of the answer whose binary frame must come next, if any. */
  #awaiting: number | null = null;
  #broken: WireError | null = null;

  constructor(side: Side) {
    this.#side = side;
    this.#frames = new FrameDecoder(
      side === 'core' ? [FrameKind.json] : [FrameKind.json, FrameKind.binary],
    );
  }

  /** Whether part of a message has come and the rest not yet. */
  get partial(): boolean {
    return this.#frames.partial;
  }

  push(chunk: Uint8Array): Incoming[] {
    if (this.#broken) throw this.#broken;
    try {
      return this.#frames.push(chunk).map((frame) => this.#read(frame));
    } catch (error) {
      this.#broken =
        error instanceof WireError
          ? error
          : new WireError('bad-message', 'A message could not be read.');
      throw this.#broken;
    }
  }

  #read(frame: Frame): Incoming {
    if (frame.kind === FrameKind.binary) {
      if (this.#awaiting === null) {
        throw new WireError(
          'unexpected-binary',
          'Binary data came with no answer waiting for it.',
        );
      }
      const id = this.#awaiting;
      this.#awaiting = null;
      return { type: 'binary', id, bytes: frame.body };
    }
    if (this.#awaiting !== null) {
      throw new WireError(
        'missing-binary',
        'Binary data an answer promised did not follow it.',
      );
    }
    const parsed = parseMessage(parseJsonBody(frame.body));
    if (!READS[this.#side].has(parsed.type)) {
      throw new WireError(
        'unexpected-message',
        `A ${parsed.type} came where none is expected.`,
      );
    }
    if (parsed.type === 'response' && announcesBinary(parsed.message)) {
      this.#awaiting = parsed.message.id;
    }
    return parsed;
  }
}

/** One frame's bytes: header, then body. Refuses a body over its limit. */
export function encodeFrame(kind: FrameKind, body: Uint8Array): Buffer {
  if (body.length > FRAME_LIMITS[kind]) {
    throw new WireError('too-large', 'A frame was too large to send.');
  }
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + body.length);
  frame.writeUInt32BE(body.length, 0);
  frame[4] = kind;
  frame.set(body, FRAME_HEADER_BYTES);
  return frame;
}

/**
 * One message as a JSON frame. It is checked by the same rules a reader
 * applies, so this end never sends what the other would refuse. A result of
 * `undefined`, which JSON would drop, is sent as `null`, and params of
 * `undefined` are left out.
 */
export function encodeMessage(message: Message): Buffer {
  const value: Record<string, unknown> = { ...message };
  if ('result' in value && value.result === undefined) value.result = null;
  if ('params' in value && value.params === undefined) delete value.params;
  parseMessage(value);
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new WireError('bad-message', 'A message could not be written.');
  }
  return encodeFrame(FrameKind.json, Buffer.from(text, 'utf8'));
}

/** The binary frame that follows an answer announcing `binary: true`. */
export function encodeBinary(bytes: Uint8Array): Buffer {
  return encodeFrame(FrameKind.binary, bytes);
}
