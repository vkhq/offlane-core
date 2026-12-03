// How a call fails, in the shape every client understands, and the way to
// and from the envelope the app's pages already read. The `data` fields are
// exactly the envelope's error fields, so a page sees the same message and
// the same button whichever way its request travelled.
import type { IpcResult } from '../ipc';
import { isToolkitId, type ToolkitId } from '../toolkits';
import type { ErrorAction, ErrorCategory } from '../types';

/** JSON-RPC error codes, the standard ones and the core's own. */
export const errorCodes = {
  invalidRequest: -32600,
  noMethod: -32601,
  badParams: -32602,
  failed: -32000,
  unauthenticated: -32001,
  forbidden: -32003,
  rateLimited: -32004,
} as const;

export type ErrorCode = (typeof errorCodes)[keyof typeof errorCodes];

export type CoreErrorData = {
  category?: ErrorCategory;
  action?: ErrorAction;
  toolkit?: ToolkitId;
};

export type CoreError = {
  code: ErrorCode;
  /** Words for a person: never a path or a secret. */
  message: string;
  data?: CoreErrorData;
};

/** What a call gives back: its result, or why it failed. */
export type CallOutcome<T = unknown> = { result: T } | { error: CoreError };

/** Category and action names are short snake_case words; anything else is
 *  not one of ours and is left out. */
const isWord = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z_]{0,39}$/.test(value);

/**
 * The category, action and toolkit read from anything that may carry them,
 * keeping only well-formed values; undefined when there are none, so an
 * error without them stays without a `data` field.
 */
export function errorData(from: unknown): CoreErrorData | undefined {
  if (typeof from !== 'object' || from === null) return undefined;
  const { category, action, toolkit } = from as Record<string, unknown>;
  const data: CoreErrorData = {};
  if (isWord(category)) data.category = category as ErrorCategory;
  if (isWord(action)) data.action = action as ErrorAction;
  if (isToolkitId(toolkit)) data.toolkit = toolkit;
  return Object.keys(data).length > 0 ? data : undefined;
}

/** A call's outcome as the envelope the pages read. */
export function toIpcResult<T>(outcome: CallOutcome<T>): IpcResult<T> {
  if ('result' in outcome) return { ok: true, value: outcome.result };
  const { message, data } = outcome.error;
  return { ok: false, error: { message, ...errorData(data) } };
}

/**
 * The envelope as a call's outcome. The envelope has no code, so a failure
 * comes back as `failed`; every field a page reads survives the trip both
 * ways.
 */
export function fromIpcResult<T>(result: IpcResult<T>): CallOutcome<T> {
  if (result.ok) return { result: result.value };
  const { message, ...rest } = result.error;
  const data = errorData(rest);
  return {
    error: {
      code: errorCodes.failed,
      message,
      ...(data ? { data } : {}),
    },
  };
}
