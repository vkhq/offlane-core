// Who is calling, and what each kind of caller may hold. Kinds of client are
// data in one table, so a new client is a row here rather than a change to
// how methods are checked.
import { type Scope, grantableScopes, isScope, scopes } from './scopes';

/** Who a call comes from, as the core sees it. */
export type Principal =
  /** Offlane's own desktop app. */
  | { kind: 'app' }
  /** Offlane's launcher, with a connection of its own: its search, actions
   *  and the tool list, nothing more. */
  | { kind: 'launcher' }
  /** Offlane's actions in Apple's Shortcuts, from an extension inside the
   *  app: the recipes and tools it runs on files it hands over, nothing
   *  of the person's data beside. */
  | { kind: 'shortcuts' }
  /** An AI app or the command line, let in by a grant the person made. */
  | { kind: 'grant'; grant: string; name: string };

export type PrincipalKind = Principal['kind'];

/** What a client says it is when it connects. */
export const clientKinds = [
  'app',
  'launcher',
  'mcp',
  'cli',
  'shortcuts',
] as const;
export type ClientKind = (typeof clientKinds)[number];

export const isClientKind = (value: unknown): value is ClientKind =>
  typeof value === 'string' &&
  (clientKinds as readonly string[]).includes(value);

/**
 * Which signed program a client's process must be before it may claim a
 * kind: Offlane's own binary, Offlane's launcher, Offlane's bridge (which
 * the command line shares), or Offlane's extension for Shortcuts.
 */
export type PeerRequirement = 'offlane' | 'launcher' | 'bridge' | 'shortcuts';

export type ClientRule = {
  /** What the connection becomes once it is let in. */
  principal: PrincipalKind;
  /** The program the peer must be proven to be. */
  peer: PeerRequirement;
  /** Whether it must also present an access key. */
  key: boolean;
  /** Whether this kind is let in at all for now. */
  accepted: boolean;
};

export const clientRules: Readonly<Record<ClientKind, ClientRule>> = {
  app: { principal: 'app', peer: 'offlane', key: false, accepted: true },
  // Offlane's launcher as a program of its own. The desktop app's launcher
  // page still reaches the core through the app; this is for a launcher
  // that connects by itself.
  launcher: {
    principal: 'launcher',
    peer: 'launcher',
    key: false,
    accepted: true,
  },
  mcp: { principal: 'grant', peer: 'bridge', key: true, accepted: true },
  cli: { principal: 'grant', peer: 'bridge', key: true, accepted: true },
  // Offlane's extension for Shortcuts. It is sandboxed, so it answers the
  // challenge with a secret of its own, which it reads from a Keychain
  // group, never the app's or the launcher's.
  shortcuts: {
    principal: 'shortcuts',
    peer: 'shortcuts',
    key: false,
    accepted: true,
  },
};

/**
 * The rule for a kind a client claims, or null when the kind is unknown or
 * not let in, which the handshake refuses.
 */
export function clientRule(kind: unknown): ClientRule | null {
  if (!isClientKind(kind)) return null;
  const rule = clientRules[kind];
  return rule.accepted ? rule : null;
}

/** The app holds everything except naming files by path, as it uses
 *  tokens, and Shortcuts' actions, which are the extension's alone. */
const appScopes: readonly Scope[] = scopes.filter(
  (scope) => scope !== 'files.granted' && scope !== 'shortcuts',
);

/** A launcher face needs its own service and the tool list, nothing more. */
const launcherScopes: readonly Scope[] = ['launcher', 'catalog.read'];

/** Shortcuts' actions need their own methods and the tool list, which
 *  Run Tool offers to choose from: none of the person's data. */
const shortcutsScopes: readonly Scope[] = ['shortcuts', 'catalog.read'];

/** The most each kind of principal may ever hold. */
function ceiling(kind: PrincipalKind): readonly Scope[] {
  if (kind === 'app') return appScopes;
  if (kind === 'launcher') return launcherScopes;
  if (kind === 'shortcuts') return shortcutsScopes;
  return grantableScopes;
}

/**
 * Whether a principal may hold a scope at all. Checked again on every call,
 * so a grant handed a scope by mistake still can't use it.
 */
export function mayHold(principal: Principal, scope: Scope): boolean {
  return ceiling(principal.kind).includes(scope);
}

/**
 * The scopes a connection gets. First-party kinds get their fixed set; a
 * grant gets what it lists, less anything a grant may never hold. `granted`
 * is read as untrusted: unknown names are dropped.
 */
export function scopesFor(
  principal: Principal,
  granted: readonly unknown[] = [],
): ReadonlySet<Scope> {
  if (principal.kind !== 'grant') return new Set(ceiling(principal.kind));
  return new Set(
    granted.filter(
      (scope): scope is Scope => isScope(scope) && mayHold(principal, scope),
    ),
  );
}
