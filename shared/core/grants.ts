// SPDX-License-Identifier: GPL-3.0-or-later
// What the person lets an AI app or the command line do: a grant. Each has
// its own access key, of which the core keeps only a hash; what it may do
// is its scopes, tools and folders, read here as untrusted whoever sends
// them, the app included. Everything here is plain data and checks, with no
// Electron, Node or React, so Settings and the core read grants the same way.
import {
  grantableScopes,
  grantDefaultScopes,
  isScope,
  type Scope,
} from './scopes';

/** Where a grant's results are saved: in a folder of its own inside the
 *  person's save folder, or beside each input. */
export const grantOutputs = ['subfolder', 'beside'] as const;
export type GrantOutputs = (typeof grantOutputs)[number];

/** A grant as the core keeps it. Only the core ever sees `keyHash`. */
export type Grant = {
  id: string;
  /** What the person called the app: "Claude Desktop". */
  name: string;
  createdAt: number;
  /** When its key last let a client in; null until it has. */
  lastUsedAt: number | null;
  /** The key's SHA-256, in hex. The key itself is never kept. */
  keyHash: string;
  /** The key's last four characters, so the person can tell keys apart. */
  keyHint: string;
  scopes: Scope[];
  /** The tools it may run, by id. */
  tools: string[];
  /** The folders it may read from, as the person picked them. */
  folders: string[];
  outputs: GrantOutputs;
  /** When it stops working on its own; null for never. */
  expiresAt: number | null;
  /** When the person revoked it; null while it holds. */
  revokedAt: number | null;
};

/** A grant as a client sees it: everything but the key's hash. */
export type GrantView = Omit<Grant, 'keyHash'>;

/** A new grant, or a key given anew: shown once, then never again. */
export type GrantWithKey = { grant: GrantView; key: string };

/** What the person chooses when making a grant. */
export type GrantDraft = {
  name: string;
  scopes: Scope[];
  tools: string[];
  folders: string[];
  outputs: GrantOutputs;
  expiresAt: number | null;
};

/** What may be changed on a grant later: any of a draft's fields. */
export type GrantChange = Partial<GrantDraft>;

/** Every access key starts with this, so a leaked one can be recognised. */
export const keyPrefix = 'olk_';

/** A key is the prefix and 32 random bytes in URL-safe base64. */
const keyPattern = /^olk_[A-Za-z0-9_-]{43}$/;

/** Whether a value is shaped like one of our keys. Nothing else is hashed
 *  or looked up, so junk sent as a key costs nothing. */
export const isKeyShaped = (value: unknown): value is string =>
  typeof value === 'string' && keyPattern.test(value);

/** What the person is shown to tell a key apart: its last four characters. */
export const keyHint = (key: string): string => key.slice(-4);

/** Grant ids are made by the core: a prefix and 16 hex digits. */
const idPattern = /^grt_[0-9a-f]{16}$/;

export const isGrantId = (value: unknown): value is string =>
  typeof value === 'string' && idPattern.test(value);

export const grantLimits = {
  /** Characters in a grant's name. */
  name: 64,
  tools: 200,
  folders: 32,
  /** Characters in a folder's path. */
  folder: 1024,
  /** Characters in a tool's id. */
  tool: 64,
} as const;

/** A refusal whose message is fit to show the person as it is. */
export class GrantError extends Error {}

const refuse = (message: string): never => {
  throw new GrantError(message);
};

/** A plain object, not an array, a class or anything with a prototype. */
function plainObject(raw: unknown): Record<string, unknown> {
  const proto =
    typeof raw === 'object' && raw !== null
      ? Object.getPrototypeOf(raw)
      : undefined;
  if (proto !== Object.prototype && proto !== null) refuse('Invalid request.');
  return raw as Record<string, unknown>;
}

/** Control characters, and the marks that turn text around or hide it. */
const unprintable = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * A grant's name. It names the app in Settings and, later, the folder its
 * results go into, so it can never be a path or a hidden name: no `/`, no
 * `:`, no leading dot, nothing unprintable.
 */
export function grantName(raw: unknown): string {
  if (typeof raw !== 'string') return refuse('Give the app a name.');
  const name = raw.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (name === '') return refuse('Give the app a name.');
  if (name.length > grantLimits.name) return refuse('That name is too long.');
  if (unprintable.test(name) || /[/:\\]/.test(name) || name.startsWith('.')) {
    return refuse('A name can’t hold that character.');
  }
  return name;
}

/** The scopes asked for: each must be one a grant may hold, at most once. */
export function grantScopes(raw: unknown): Scope[] {
  if (!Array.isArray(raw)) return refuse('Invalid request.');
  if (raw.length > grantableScopes.length * 2) refuse('Invalid request.');
  const out = new Set<Scope>();
  for (const scope of raw) {
    if (!isScope(scope) || !grantableScopes.includes(scope)) {
      refuse('An AI app can’t be given that access.');
    }
    out.add(scope as Scope);
  }
  // Kept in the table's order, so two grants that allow the same things
  // read the same.
  return grantableScopes.filter((scope) => out.has(scope));
}

const toolId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The tools asked for, by id: well-formed and known, each once. */
export function grantTools(
  raw: unknown,
  known: (id: string) => boolean = () => true,
): string[] {
  if (!Array.isArray(raw) || raw.length > grantLimits.tools) {
    return refuse('Invalid request.');
  }
  const out = new Set<string>();
  for (const id of raw) {
    if (
      typeof id !== 'string' ||
      id.length > grantLimits.tool ||
      !toolId.test(id) ||
      !known(id)
    ) {
      refuse('There’s no such tool.');
    }
    out.add(id as string);
  }
  return [...out].sort();
}

/**
 * One folder, as the person picked it: a full path, written plainly. It is
 * only a claim here; whether a file is really inside it is settled when the
 * file is used, after links are followed. The top of the disk is never a
 * folder a grant may hold.
 */
export function grantFolder(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > grantLimits.folder) {
    return refuse('That isn’t a folder Offlane can use.');
  }
  const folder = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
  const parts = folder.split('/').slice(1);
  if (
    !folder.startsWith('/') ||
    unprintable.test(folder) ||
    folder !== folder.normalize('NFC') ||
    parts.some((part) => part === '' || part === '.' || part === '..')
  ) {
    return refuse('That isn’t a folder Offlane can use.');
  }
  return folder;
}

/** The folders asked for, each once, in the order given. */
export function grantFolders(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > grantLimits.folders) {
    return refuse('Invalid request.');
  }
  return [...new Set(raw.map(grantFolder))];
}

export function grantOutputsOf(raw: unknown): GrantOutputs {
  if (
    typeof raw !== 'string' ||
    !(grantOutputs as readonly string[]).includes(raw)
  ) {
    return refuse('Invalid request.');
  }
  return raw as GrantOutputs;
}

/** A time a grant ends, or null for never. One that has passed is refused:
 *  it would make a grant that never works. */
export function grantExpiry(raw: unknown, now: number): number | null {
  if (raw === null) return null;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    return refuse('Invalid request.');
  }
  if (raw <= now) return refuse('That date has already passed.');
  return raw;
}

const draftFields = new Set([
  'name',
  'scopes',
  'tools',
  'folders',
  'outputs',
  'expiresAt',
]);

/** The fields of `raw`, refusing any that isn't one of `allowed`. */
function fields(raw: unknown, allowed: ReadonlySet<string>) {
  const object = plainObject(raw ?? {});
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) refuse('Invalid request.');
  }
  return object;
}

export type DraftChecks = {
  now: number;
  /** Whether a tool id names one of Offlane's tools. */
  knownTool?: (id: string) => boolean;
};

/**
 * A new grant as asked for. Only its name is needed: what it may do starts
 * at the defaults (downloads off, no tools, no folders, results in their own
 * folder, no end date), so a grant is never wider than the person chose.
 */
export function parseGrantDraft(raw: unknown, checks: DraftChecks): GrantDraft {
  const object = fields(raw, draftFields);
  const given = (key: string) => Object.hasOwn(object, key);
  return {
    name: grantName(object.name),
    scopes: given('scopes')
      ? grantScopes(object.scopes)
      : [...grantDefaultScopes],
    tools: given('tools') ? grantTools(object.tools, checks.knownTool) : [],
    folders: given('folders') ? grantFolders(object.folders) : [],
    outputs: given('outputs') ? grantOutputsOf(object.outputs) : 'subfolder',
    expiresAt: given('expiresAt')
      ? grantExpiry(object.expiresAt, checks.now)
      : null,
  };
}

/** A change to a grant: only the fields given are changed. */
export function parseGrantChange(
  raw: unknown,
  checks: DraftChecks,
): GrantChange {
  const object = fields(raw, draftFields);
  const change: GrantChange = {};
  if (Object.hasOwn(object, 'name')) change.name = grantName(object.name);
  if (Object.hasOwn(object, 'scopes')) {
    change.scopes = grantScopes(object.scopes);
  }
  if (Object.hasOwn(object, 'tools')) {
    change.tools = grantTools(object.tools, checks.knownTool);
  }
  if (Object.hasOwn(object, 'folders')) {
    change.folders = grantFolders(object.folders);
  }
  if (Object.hasOwn(object, 'outputs')) {
    change.outputs = grantOutputsOf(object.outputs);
  }
  if (Object.hasOwn(object, 'expiresAt')) {
    change.expiresAt = grantExpiry(object.expiresAt, checks.now);
  }
  return change;
}

/** Whether a grant lets its key in at `now`: not revoked, not ended. */
export function grantActive(
  grant: Pick<Grant, 'revokedAt' | 'expiresAt'>,
  now: number,
): boolean {
  return (
    grant.revokedAt === null &&
    (grant.expiresAt === null || grant.expiresAt > now)
  );
}

/** A grant without its key's hash, for a client. */
export function grantView(grant: Grant): GrantView {
  return {
    id: grant.id,
    name: grant.name,
    createdAt: grant.createdAt,
    lastUsedAt: grant.lastUsedAt,
    keyHint: grant.keyHint,
    scopes: [...grant.scopes],
    tools: [...grant.tools],
    folders: [...grant.folders],
    outputs: grant.outputs,
    expiresAt: grant.expiresAt,
    revokedAt: grant.revokedAt,
  };
}
