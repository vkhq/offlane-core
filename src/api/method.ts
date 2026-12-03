// What a method is: a name, the one scope it needs, a check of its untrusted
// params and the work itself. Methods never learn how a call reached them
// (a page through the app, or a client on its own connection): they see only
// who is calling, what that caller may do and whom things it makes belong to.
// This folder imports no Electron, so the core can carry it as it is.
import type { Principal } from '../../shared/core/principal';
import { isScope, type Scope } from '../../shared/core/scopes';

export type { Principal };

/** Names a caller for the things it owns: "<connection>:<page>". */
export type OwnerKey = string;

/** One thing a grant did, for the audit log. */
export type AuditEntry = {
  method: string;
  /** The tool it ran, when it ran one. */
  tool?: string;
  /** The files it named. */
  inputs?: readonly string[];
  outcome: 'done' | 'failed' | 'refused';
};

export type CallContext = {
  principal: Principal;
  scopes: ReadonlySet<Scope>;
  /** Names this caller for things it owns: "<connection>:<page>". The
   *  desktop app passes its page's webContents id as <page>; others "0". */
  owner: OwnerKey;
  signal: AbortSignal;
  /** Sends a binary frame after the result (pdf pictures, GIF bytes). */
  binary?: (bytes: Uint8Array) => void;
  audit: (what: AuditEntry) => void;
};

export type Method<P, R> = {
  /** 'tools.run', 'dl.pause', …: an area and a verb, dotted. */
  name: string;
  /** What it needs, checked before params. */
  scope: Scope;
  /** Throws on bad input. */
  params: (raw: unknown) => P;
  run: (ctx: CallContext, params: P) => Promise<R> | R;
};

/** Lower camel case words joined by dots, at least two of them. */
const methodName = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/;

/**
 * A method, checked once as it is made: a method without a scope, or with
 * one that isn't ours, would be open to every caller, so it is refused here
 * rather than found out on a call.
 */
export function defineMethod<P, R>(method: Method<P, R>): Method<P, R> {
  const { name, scope, params, run } = method ?? ({} as Method<P, R>);
  if (typeof name !== 'string' || !methodName.test(name)) {
    throw new Error(`A method's name must be dotted words: ${String(name)}`);
  }
  if (!isScope(scope)) {
    throw new Error(`Method ${name} must state one scope`);
  }
  if (typeof params !== 'function' || typeof run !== 'function') {
    throw new Error(`Method ${name} needs params and run`);
  }
  return Object.freeze({ name, scope, params, run });
}
