// SPDX-License-Identifier: GPL-3.0-or-later
// Which tools an AI app may run, checked on every run it asks for and before
// anything the run names is looked at. A tool must be one AI apps may use at
// all (shared/core/exposure.ts) *and* one the person ticked for this grant,
// as the grant stands now, so a tool unticked a moment ago is refused. A run
// from a grant also may not carry a password or name a saved signature:
// those stay with the person, whatever the tool.
//
// Every refusal says why in plain words, never naming a file, an option's
// value or the grant's key.
//
// No Electron import.
import { exposureOf, type ToolExposure } from '../../shared/core/exposure';
import type { Grant } from '../../shared/core/grants';
import type { Scope } from '../../shared/core/scopes';
import type { Options } from '../../shared/tools';

/** Why a run was refused, for tests and the audit log. The words shown are
 *  the error's message. */
export type ToolRefusal =
  | 'ended'
  | 'never'
  | 'not-granted'
  | 'needs-scope'
  | 'password'
  | 'signature';

const words: Record<ToolRefusal, string> = {
  ended: 'This app’s access has ended.',
  never: 'AI apps can’t use this tool.',
  'not-granted':
    'This app isn’t allowed to use this tool. The person can allow it in Offlane’s Settings.',
  'needs-scope':
    'This app isn’t allowed to download. The person can allow it in Offlane’s Settings.',
  password: 'AI apps can’t send passwords. Use this tool in Offlane instead.',
  signature: 'AI apps can’t use saved signatures.',
};

export class ToolRefusedError extends Error {
  readonly reason: ToolRefusal;
  constructor(reason: ToolRefusal) {
    super(words[reason]);
    this.name = 'ToolRefusedError';
    this.reason = reason;
  }
}

const refuse = (reason: ToolRefusal): never => {
  throw new ToolRefusedError(reason);
};

/** The fields of a run's values, or none for anything else. */
const fields = (raw: unknown): Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};

/** Whether a value says nothing: left out, or left empty. */
const unset = (value: unknown) => value === undefined || value === '';

/**
 * Whether an option's value may name a saved signature. Placed things come
 * as a list in JSON, and a picture on it is a signature by its id. Anything
 * that can't be read as such a list counts as naming one, so a shape the
 * check doesn't know is refused rather than let through.
 */
export function namesSignature(value: unknown): boolean {
  if (unset(value)) return false;
  if (typeof value !== 'string') return true;
  let things: unknown;
  try {
    things = JSON.parse(value);
  } catch {
    return true;
  }
  if (!Array.isArray(things)) return true;
  return things.some((thing) => {
    if (typeof thing !== 'object' || thing === null || Array.isArray(thing)) {
      return true;
    }
    const placed = thing as Record<string, unknown>;
    return (
      placed.kind === 'picture' ||
      Object.hasOwn(placed, 'signature') ||
      Object.hasOwn(placed, 'picture')
    );
  });
}

/** What a grant's run is checked against. */
export type GrantRun = {
  /** The grant as it is now, or null once it is revoked or has ended. */
  grant: Pick<Grant, 'tools'> | null;
  /** The scopes its connection holds. */
  scopes: ReadonlySet<Scope>;
  toolId: string;
  /** The tool's own options, to find those that hold a password. */
  options: Options;
  /** The values the run was sent, untrusted. */
  values: unknown;
  /** How the tool is classed; the shared table's answer unless a test
   *  says otherwise. */
  exposure?: ToolExposure;
};

/**
 * Refuses a grant's run unless the tool is one AI apps may use, the grant
 * holds it, and the values hold no password and name no saved signature.
 * The order matters only for which words are given: each check refuses on
 * its own.
 */
export function checkGrantRun(run: GrantRun): void {
  const { grant, toolId } = run;
  if (!grant) return refuse('ended');
  const exposure = run.exposure ?? exposureOf(toolId);
  if (exposure.exposure === 'never') refuse('never');
  if (!grant.tools.includes(toolId)) refuse('not-granted');
  if (exposure.needs && !run.scopes.has(exposure.needs)) refuse('needs-scope');
  const values = fields(run.values);
  for (const [key, setting] of Object.entries(run.options)) {
    if (setting.kind === 'password' && !unset(values[key])) refuse('password');
  }
  for (const key of exposure.signatures ?? []) {
    if (namesSignature(values[key])) refuse('signature');
  }
}

/** Whether a grant may run a tool, for listing what it may use: the same
 *  answer as `checkGrantRun` gives for a run with no values. */
export function grantMayRun(
  grant: Pick<Grant, 'tools'> | null,
  scopes: ReadonlySet<Scope>,
  toolId: string,
): boolean {
  try {
    checkGrantRun({ grant, scopes, toolId, options: {}, values: {} });
    return true;
  } catch (error) {
    if (error instanceof ToolRefusedError) return false;
    throw error;
  }
}
