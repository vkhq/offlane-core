// The table of methods, and the one way to call them. Every call is checked
// in the same order whoever makes it: the method must exist, the caller must
// hold its scope (before its params are even read), the params must pass its
// check, and only then does it run. Nothing thrown leaves here: a call always
// ends in a result or a CoreError fit to show the caller.
import {
  type CallOutcome,
  type CoreError,
  errorCodes,
} from '../../shared/core/errors';
import { mayHold } from '../../shared/core/principal';
import { badParams, defaultHidden, failed } from './errors';
import { type CallContext, defineMethod, type Method } from './method';

/** Names the connection itself answers to, which no method may take. */
const reserved = new Set(['hello', 'subscribe', 'unsubscribe', 'cancel']);

const noMethod: CoreError = {
  code: errorCodes.noMethod,
  message: 'No such method.',
};

const forbidden: CoreError = {
  code: errorCodes.forbidden,
  message: 'Forbidden',
};

const closing: CoreError = {
  code: errorCodes.failed,
  message: 'Offlane is closing.',
};

export type RegistryOptions = {
  /** Folders whose paths never appear in a message: the person's home and
   *  temporary folder unless given. */
  hidden?: readonly string[];
};

export class Registry {
  private readonly methods = new Map<string, Method<unknown, unknown>>();
  private readonly hidden: readonly string[];
  private closed = false;
  private held: ((name: string) => CoreError | null) | null = null;

  constructor(options: RegistryOptions = {}) {
    this.hidden = options.hidden ?? defaultHidden();
  }

  /** Adds a method; a second one by the same name is a mistake, refused. */
  add<P, R>(method: Method<P, R>): void {
    const checked = defineMethod(method);
    if (reserved.has(checked.name.split('.')[0])) {
      throw new Error(`Method ${checked.name} takes a reserved name`);
    }
    if (this.methods.has(checked.name)) {
      throw new Error(`Method ${checked.name} is already registered`);
    }
    this.methods.set(checked.name, checked as Method<unknown, unknown>);
  }

  has(name: string): boolean {
    return this.methods.has(name);
  }

  /** Answers no call from now on: the core is shutting down, and work
   *  begun now would only be cut off. */
  close(): void {
    this.closed = true;
  }

  /** Refuses, from now on, each call `refuse` gives an error for, by its
   *  method's name: the core is about to restart, and work begun now would
   *  only be cut off. Checked once the caller is known to hold the scope,
   *  so a caller learns nothing of it that it couldn't call anyway. */
  hold(refuse: (name: string) => CoreError | null): void {
    this.held = refuse;
  }

  /** Every method's name, sorted. */
  names(): string[] {
    return [...this.methods.keys()].sort();
  }

  /**
   * Calls a method for a caller. `name` and `raw` are untrusted. The scope
   * must be among the caller's and one its kind may ever hold, so a context
   * built with too much by mistake still can't reach what it shouldn't.
   */
  async call(
    name: unknown,
    ctx: CallContext,
    raw: unknown,
  ): Promise<CallOutcome> {
    const method =
      typeof name === 'string' ? this.methods.get(name) : undefined;
    if (!method) return refuse(ctx, name, noMethod);
    if (this.closed) return { error: closing };
    if (
      !ctx.scopes.has(method.scope) ||
      !mayHold(ctx.principal, method.scope)
    ) {
      return refuse(ctx, method.name, forbidden);
    }
    // Held back while the core restarts: not the caller's doing, so it is
    // written down as failed rather than refused.
    const refused = this.held?.(method.name);
    if (refused) {
      note(ctx, method.name, 'failed');
      return { error: refused };
    }
    let params: unknown;
    try {
      params = method.params(raw);
    } catch (error) {
      return refuse(ctx, method.name, badParams(error, this.hidden));
    }
    // Whether the method wrote down what it did itself, as those that run
    // tools or stop jobs do, so a failure is never written twice.
    let noted = false;
    const run: CallContext = {
      ...ctx,
      audit: (entry) => {
        noted = true;
        ctx.audit(entry);
      },
    };
    try {
      return { result: await method.run(run, params) };
    } catch (error) {
      if (!noted) {
        note(ctx, method.name, isRefusal(error) ? 'refused' : 'failed');
      }
      return { error: failed(error, this.hidden) };
    }
  }
}

/** Whether a method threw because the caller may not have what it asked
 *  for, rather than because something went wrong. */
const isRefusal = (error: unknown) =>
  error instanceof Error && error.message === 'Forbidden';

/**
 * Writes down how a call ended for the audit log, which keeps only an AI
 * app's calls (the context's `audit` lets the rest go). A log that can't be
 * written never changes the answer.
 */
function note(
  ctx: CallContext,
  method: unknown,
  outcome: 'failed' | 'refused',
): void {
  try {
    ctx.audit({
      method: typeof method === 'string' ? method : 'unknown',
      outcome,
    });
  } catch {
    // The caller is answered all the same.
  }
}

/** A call turned away before it ran: written down, then answered. */
function refuse(
  ctx: CallContext,
  method: unknown,
  error: CoreError,
): CallOutcome {
  note(ctx, method, 'refused');
  return { error };
}
