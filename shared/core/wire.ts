// SPDX-License-Identifier: GPL-3.0-or-later
// The messages that cross the core's socket, and the checks every one of them
// passes before anything acts on it. This is the contract with every client,
// whatever its language: frames carry JSON-RPC 2.0 messages, so a client
// needs only this shape and the framing, never this package. Nothing here
// imports Node, so a client of any kind (and the app's pages, for the types)
// can use it.

/** The JSON-RPC version every message names. */
export const JSONRPC = '2.0';

/**
 * What a frame's body holds. A frame is a 4-byte big-endian length, this one
 * byte, then the body: lengths rather than line breaks, so binary results
 * such as page pictures cross the wire without base64.
 */
export const FrameKind = { json: 0, binary: 1 } as const;
export type FrameKind = (typeof FrameKind)[keyof typeof FrameKind];

/** The bytes before each body: the length, then the kind. */
export const FRAME_HEADER_BYTES = 5;

/**
 * The largest body of each kind. A frame announcing more is refused as soon
 * as its header arrives, before any of its body is kept, so a peer can't
 * make the core hold more than this by claiming a huge length.
 */
export const FRAME_LIMITS: Readonly<Record<FrameKind, number>> = {
  [FrameKind.json]: 1024 * 1024,
  [FrameKind.binary]: 16 * 1024 * 1024,
};

/**
 * How deeply a JSON body may nest arrays and objects. Parsing copes with far
 * deeper, but whatever walks the value afterwards (a params check, a log
 * line) recurses, and a body of nothing but brackets would overflow its
 * stack. No message of the core's comes near this.
 */
export const MAX_JSON_DEPTH = 64;

/** The longest method name. Names are short dotted words: `tools.run`. */
export const MAX_METHOD_LENGTH = 64;

/**
 * JSON-RPC error codes the core answers with. Every error that reaches a
 * client carries one of these, so a client can act on the code alone.
 */
export const ErrorCode = {
  /** The request isn't a request the core can read. */
  invalid: -32600,
  /** No such method, or not in this core's version. */
  noMethod: -32601,
  /** The method exists, but its params don't fit. */
  badParams: -32602,
  /** The work was tried and didn't succeed. */
  failed: -32000,
  /** The connection hasn't said who it is, or wasn't believed. */
  unauthenticated: -32001,
  /** The connection may not call this method. */
  forbidden: -32003,
  /** Too many calls, too quickly. */
  rateLimited: -32004,
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * An error as a client receives it. `data` holds the same fields as the
 * app's own error results, so the app turns one back into the other without
 * loss. They are kept as strings until the shared types they name live in
 * this package.
 */
export type CoreError = {
  code: number;
  /** Words for a person. Never a path, a key or a stack. */
  message: string;
  data?: { category?: string; action?: string; toolkit?: string };
};

/** A call that expects an answer with the same id. */
export type Request = {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
};

/**
 * The answer to one request. A result that holds `binary: true` is followed
 * at once, on the same connection, by one binary frame carrying its bytes.
 */
export type Response =
  | { jsonrpc: '2.0'; id: number; result: unknown }
  | { jsonrpc: '2.0'; id: number; error: CoreError };

/** A message that expects no answer: `cancel`, `event`. */
export type Notification = { jsonrpc: '2.0'; method: string; params?: unknown };

export type Message = Request | Response | Notification;

/** A message after its checks, with what kind it turned out to be. */
export type ParsedMessage =
  | { type: 'request'; message: Request }
  | { type: 'notification'; message: Notification }
  | { type: 'response'; message: Response };

/** Why a frame or a message was refused. */
export type WireFault =
  /** A frame longer than its kind's limit. */
  | 'too-large'
  /** A frame of a kind this side never reads. */
  | 'bad-kind'
  /** A body that isn't UTF-8 JSON, or nests too deeply. */
  | 'bad-json'
  /** JSON that isn't a message of the shape above. */
  | 'bad-message'
  /** A message this side is never sent, such as a request to a client. */
  | 'unexpected-message'
  /** A binary frame with no answer waiting for its bytes. */
  | 'unexpected-binary'
  /** Something other than the binary frame an answer said would follow. */
  | 'missing-binary';

/**
 * A frame or message that breaks the wire's rules. Whoever reads one closes
 * the connection: after a bad frame, nothing that follows can be trusted to
 * start where a frame starts.
 */
export class WireError extends Error {
  readonly fault: WireFault;

  constructor(fault: WireFault, message: string) {
    super(message);
    this.name = 'WireError';
    this.fault = fault;
  }
}

const METHOD_NAME = /^[a-z][a-zA-Z]*(?:\.[a-z][a-zA-Z]*)*$/;

/**
 * Whether a method name is one the wire carries: dotted words of letters,
 * each starting lower case (`hello`, `tools.run`, `sessions.addFile`), and
 * short. Nothing else reaches the method table, so a name can be logged and
 * looked up without further care.
 */
export function isMethodName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_METHOD_LENGTH &&
    METHOD_NAME.test(value)
  );
}

/** Whether an id is one the wire carries: an integer JSON keeps exactly. */
export function isMessageId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function refuse(message: string): never {
  throw new WireError('bad-message', message);
}

function checkParams(value: Record<string, unknown>) {
  // JSON-RPC allows params to be only an object or an array when present.
  if (
    Object.hasOwn(value, 'params') &&
    (typeof value.params !== 'object' || value.params === null)
  ) {
    refuse('Params must be an object or a list.');
  }
}

function checkError(value: unknown): CoreError {
  if (!isRecord(value) || !onlyKeys(value, ['code', 'message', 'data'])) {
    refuse('An error must have only a code, a message and data.');
  }
  if (!Number.isSafeInteger(value.code))
    refuse('An error needs a whole-number code.');
  if (typeof value.message !== 'string') refuse('An error needs a message.');
  if (Object.hasOwn(value, 'data')) {
    const data = value.data;
    // Fields beyond these three are let through, so a newer core can add one
    // without older clients dropping the whole answer.
    if (!isRecord(data)) refuse('Error data must be an object.');
    for (const key of ['category', 'action', 'toolkit']) {
      if (Object.hasOwn(data, key) && typeof data[key] !== 'string') {
        refuse('Error data fields must be text.');
      }
    }
  }
  return value as CoreError;
}

/**
 * Checks that a parsed JSON value is one JSON-RPC message of the wire's
 * shape, and says which kind. Batches, a `null` id, unknown keys, a bad
 * method name and an answer with both or neither of result and error are all
 * refused with a WireError. Params and results are not looked inside: each
 * method checks its own.
 */
export function parseMessage(value: unknown): ParsedMessage {
  if (!isRecord(value)) refuse('A message must be a JSON object.');
  if (value.jsonrpc !== JSONRPC) refuse('A message must be JSON-RPC 2.0.');

  if (Object.hasOwn(value, 'method')) {
    if (!isMethodName(value.method))
      refuse('A method name must be short dotted words.');
    checkParams(value);
    if (Object.hasOwn(value, 'id')) {
      if (!onlyKeys(value, ['jsonrpc', 'id', 'method', 'params'])) {
        refuse('A request has an unknown field.');
      }
      if (!isMessageId(value.id))
        refuse('A request id must be a whole number.');
      return { type: 'request', message: value as Request };
    }
    if (!onlyKeys(value, ['jsonrpc', 'method', 'params'])) {
      refuse('A notification has an unknown field.');
    }
    return { type: 'notification', message: value as Notification };
  }

  if (!Object.hasOwn(value, 'id')) refuse('A message needs a method or an id.');
  if (!isMessageId(value.id)) refuse('An answer id must be a whole number.');
  const hasResult = Object.hasOwn(value, 'result');
  const hasError = Object.hasOwn(value, 'error');
  if (hasResult === hasError) {
    refuse('An answer needs either a result or an error.');
  }
  if (!onlyKeys(value, ['jsonrpc', 'id', hasResult ? 'result' : 'error'])) {
    refuse('An answer has an unknown field.');
  }
  if (hasError) checkError(value.error);
  return { type: 'response', message: value as Response };
}

/**
 * Whether an answer says one binary frame follows it: a successful result
 * that is an object holding `binary: true`.
 */
export function announcesBinary(response: Response): boolean {
  if (!('result' in response)) return false;
  const result = response.result;
  return isRecord(result) && result.binary === true;
}

/**
 * Whether a JSON text nests arrays and objects no deeper than `max`. Counts
 * brackets outside strings, so it runs in one pass before the text is
 * parsed. Text that isn't JSON may pass; parsing then refuses it.
 */
export function jsonDepthWithin(text: string, max: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c)
        i += 1; // a backslash: the next character is escaped
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) {
      inString = true;
    } else if (c === 0x5b || c === 0x7b) {
      depth += 1;
      if (depth > max) return false;
    } else if (c === 0x5d || c === 0x7d) {
      depth -= 1;
    }
  }
  return true;
}
