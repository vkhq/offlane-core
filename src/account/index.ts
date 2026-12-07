// SPDX-License-Identifier: GPL-3.0-or-later
// The person's Offlane account, as one service: the session that is kept
// (./session.ts), the sign-in that may be waiting in the browser
// (./pending.ts) and what is read of the person's own documents
// (./sync.ts), told to every face as one state. A face never gets a
// token, a code or a verifier from here: only who is signed in, and
// addresses to open in the browser.
//
// Sign-in can be turned off for a build (./cloud.ts). Then nothing below is
// made at all: no session, no waiting sign-in, no file, no timer and no
// request. The state is `unavailable`, and everything else is refused.
//
// No Electron import: the Keychain's sealer, `fetch` and the folder are
// passed in, so tests run it under plain Node.
import { rm, rmdir } from 'node:fs/promises';
import path from 'node:path';

import type {
  AccountDeleted,
  AccountState,
  AccountUrl,
} from '../../shared/account/api';
import type { CloudConfig } from './cloud';
import {
  AccountRestError,
  errorCodeOf,
  errorKindOf,
  type FirebaseRestConfig,
  FIRESTORE_BASE,
  IDENTITY_BASE,
  type RestFetch,
  TIMEOUT_MS,
  TOKEN_BASE,
} from './firebaseRest';
import { createPendingSignIn, hostingOrigin } from './pending';
import type { RandomBytes } from './pkce';
import {
  AccountSession,
  SESSION_FILE,
  type SessionSealer,
  type SessionTimers,
  STATE_FILE,
} from './session';
import { AccountSync, allows, SYNC_FILE } from './sync';

/** The account's folder, in the folder Offlane keeps everything in. */
export const ACCOUNT_DIR = 'account';

/** Thrown by everything but the state while sign-in is turned off. */
export class AccountsOffError extends Error {
  constructor() {
    super('Offlane accounts aren’t available yet.');
    this.name = 'AccountsOffError';
  }
}

export type AccountServiceDeps = {
  /** The project to talk to, and whether sign-in is on. */
  config: CloudConfig;
  /** The account's own folder. */
  dir: string;
  /** Seals the refresh token: in the app, a key in the macOS Keychain. */
  sealer: SessionSealer;
  fetch: RestFetch;
  /** This Mac, for its entry in the person's devices: `os`, `arch`,
   *  `appVersion` and `coreVersion`. Left out, no entry is written. */
  device?: () => unknown;
  /** Told each new state, and the first one as the service starts. */
  onState: (state: AccountState) => void;
  /** For tests: a fixed clock, timers run by hand, and known secrets. */
  now?: () => number;
  timers?: SessionTimers;
  random?: RandomBytes;
};

export type AccountService = {
  /** How the account stands now. */
  state(): AccountState;
  /** Reads what was kept, and tells the state. Never fails. */
  start(): Promise<void>;
  /** Starts a sign-in and gives the page to open. One that was waiting is
   *  cancelled. */
  signIn(): AccountUrl;
  /** Ends the waiting sign-in with what a link carried back. */
  finishSignIn(link: { code: unknown; state: unknown }): Promise<void>;
  cancelSignIn(): Promise<void>;
  /** Forgets the session and everything kept of it on this Mac. */
  signOut(): Promise<void>;
  /** Deletes the account, on the service and then here. */
  deleteAccount(): Promise<AccountDeleted>;
  /** Asks the service again now. */
  refresh(): Promise<AccountState>;
  /** The page where the person manages their account. */
  manageUrl(): AccountUrl;
  /** Whether the person may use a feature. */
  allows(feature: string): boolean;
  /** Erase All: as signing out, and it works while sign-in is off too, for
   *  a session kept by a run that had it on. The account itself stays. */
  erase(): Promise<void>;
  /** The Mac woke: a session due to be refreshed is. */
  wake(): void;
  /** Stops every timer, as the core quits. Nothing is forgotten. */
  stop(): void;
  /** Waits until nothing begun in the background is still under way. For
   *  tests. */
  settled(): Promise<void>;
};

const UNAVAILABLE: AccountState = { kind: 'unavailable' };

/** Removes the account's files, if a run with sign-in on left any, and the
 *  folder if nothing else is in it. */
async function removeKept(dir: string): Promise<void> {
  try {
    for (const name of [SESSION_FILE, STATE_FILE, SYNC_FILE]) {
      await rm(path.join(dir, `${name}.tmp`), { force: true });
      await rm(path.join(dir, name), { force: true });
    }
  } catch {
    // The disk's own error names a path.
    throw new Error('Your account couldn’t be removed from this Mac.');
  }
  // Not there, or something else is kept in it: either way it is left.
  await rmdir(dir).catch(() => {});
}

/** The service while sign-in is off: it holds nothing and does nothing. */
function offService(
  dir: string,
  onState: (state: AccountState) => void,
): AccountService {
  const refuse = (): never => {
    throw new AccountsOffError();
  };
  const refuseLater = async (): Promise<never> => refuse();
  return {
    state: () => UNAVAILABLE,
    start: async () => onState(UNAVAILABLE),
    signIn: refuse,
    finishSignIn: refuseLater,
    cancelSignIn: refuseLater,
    signOut: refuseLater,
    deleteAccount: refuseLater,
    refresh: refuseLater,
    manageUrl: refuse,
    // Nothing is held back from anyone, with or without an account.
    allows: () => true,
    erase: () => removeKept(dir),
    wake: () => {},
    stop: () => {},
    settled: async () => {},
  };
}

/** Whether a refusal to delete means "sign in again first": the service
 *  says so by name, or by one of the two statuses it refuses a sign-in
 *  that is too old, or no longer good, with. Only these words are read;
 *  nothing else of the answer is kept. */
export function mustSignInAgain(status: number, body: unknown): boolean {
  if (status === 401) return true;
  const error: unknown =
    typeof body === 'object' && body !== null
      ? (body as { error?: unknown }).error
      : undefined;
  if (typeof error !== 'object' || error === null) return false;
  const said = error as { message?: unknown; status?: unknown };
  return (
    said.message === 'signInAgain' ||
    said.status === 'FAILED_PRECONDITION' ||
    said.status === 'UNAUTHENTICATED'
  );
}

/** Asks the service to delete the account the ID token belongs to, with its
 *  documents. Whatever goes wrong becomes an AccountRestError with a fixed
 *  sentence, as the error `fetch` threw could quote what was sent. */
async function askToDelete(
  rest: FirebaseRestConfig,
  origin: string,
  idToken: string,
): Promise<AccountDeleted> {
  let status: number;
  let ok: boolean;
  let raw: string;
  try {
    const response = await rest.fetch(`${origin}/api/deleteAccount`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      // The function is a callable one, which takes its input as `data`.
      body: JSON.stringify({ data: {} }),
      // An answer that points elsewhere is refused, so the token is never
      // sent on to an address that wasn't asked.
      redirect: 'error',
      signal: AbortSignal.timeout(rest.timeoutMs ?? TIMEOUT_MS),
    });
    ({ status, ok } = response);
    raw = await response.text();
  } catch {
    throw new AccountRestError('offline');
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    body = undefined;
  }
  if (ok) {
    // Only the function's own answer counts as done: a page served at the
    // same address must never read as an account that was deleted.
    if (typeof body !== 'object' || body === null || !('result' in body))
      throw new AccountRestError('other', null, status);
    return { done: true };
  }
  if (mustSignInAgain(status, body)) return { signInAgain: true };
  const code = errorCodeOf(body);
  throw new AccountRestError(errorKindOf(status, code), code, status);
}

/** Makes the account service: the real one, or, while sign-in is off, one
 *  that only says so. */
export function createAccountService(deps: AccountServiceDeps): AccountService {
  if (deps.config.accounts !== 'on') return offService(deps.dir, deps.onState);

  const now = deps.now ?? Date.now;
  const origin = hostingOrigin(deps.config.hostingBase);
  const rest: FirebaseRestConfig = {
    fetch: deps.fetch,
    apiKey: deps.config.apiKey,
    projectId: deps.config.projectId,
    identityBase: IDENTITY_BASE,
    tokenBase: TOKEN_BASE,
    firestoreBase: FIRESTORE_BASE,
  };
  const session = new AccountSession({
    dir: deps.dir,
    sealer: deps.sealer,
    rest,
    now,
    ...(deps.timers ? { timers: deps.timers } : {}),
  });

  // What is read of the person's documents, and this Mac's device entry.
  const sync = new AccountSync({
    dir: deps.dir,
    rest,
    who: () => {
      const current = session.state();
      return current.kind === 'signedIn' && current.problem !== 'signInAgain'
        ? current.user.uid
        : null;
    },
    idToken: () => session.idToken(),
    device: deps.device ?? (() => null),
    now,
    ...(deps.timers ? { timers: deps.timers } : {}),
    ...(deps.random ? { random: deps.random } : {}),
  });

  /** A sign-in whose link came back and whose session is being kept: it
   *  still counts as signing in until that is done. */
  let adopting: { since: number } | null = null;
  let told = '';

  const state = (): AccountState => {
    const waiting = pending.waiting() ?? adopting;
    return waiting
      ? { kind: 'signingIn', since: waiting.since }
      : session.state();
  };

  /** Tells the state if it isn't the one last told. */
  const tell = (): void => {
    const next = state();
    const text = JSON.stringify(next);
    if (text === told) return;
    told = text;
    try {
      deps.onState(next);
    } catch {
      // A listener's own failure is not the account's.
    }
  };

  const { timers } = deps;
  const pending = createPendingSignIn({
    rest,
    hostingBase: origin,
    now,
    ...(deps.random ? { random: deps.random } : {}),
    ...(timers
      ? {
          setTimer: (run: () => void, ms: number) => {
            const timer = timers.set(run, ms);
            return () => timers.clear(timer);
          },
        }
      : {}),
    onExpired: tell,
  });
  session.subscribe((next) => {
    // However the session ended, what was read under it goes with it.
    if (next.kind === 'signedOut') sync.forget().catch(() => {});
    tell();
  });

  /** Signs out here: the session and a waiting sign-in are forgotten, and
   *  nothing of the account is left on this Mac, its folder included. */
  const forget = async (): Promise<void> => {
    pending.cancel();
    adopting = null;
    try {
      // Each forgets its own, and one failing doesn't stop the other.
      const [signedOut, forgotten] = await Promise.allSettled([
        session.signOut(),
        sync.forget(),
      ]);
      if (signedOut.status === 'rejected') throw signedOut.reason;
      if (forgotten.status === 'rejected') throw forgotten.reason;
      await removeKept(deps.dir);
    } finally {
      tell();
    }
  };

  return {
    state,

    async start() {
      try {
        await session.start();
      } catch {
        // What was kept can't be read now; nobody is shown as signed in.
      }
      tell();
      // Whoever is signed in has their documents looked at, in the
      // background. With nobody signed in, nothing read for anyone is kept.
      if (session.state().kind === 'signedOut')
        await sync.forget().catch(() => {});
      else void sync.run();
    },

    signIn() {
      const { url } = pending.begin();
      tell();
      return { url };
    },

    async finishSignIn(link) {
      const since = pending.waiting()?.since ?? now();
      let tokens;
      try {
        tokens = await pending.finish(link);
      } catch (error) {
        tell();
        throw error;
      }
      const mine = { since };
      adopting = mine;
      try {
        await session.adopt(tokens);
      } finally {
        if (adopting === mine) adopting = null;
        tell();
      }
      void sync.run();
    },

    async cancelSignIn() {
      pending.cancel();
      try {
        // Cancelled while its session was being kept: that session is not
        // wanted, so it is dropped, and nothing of it is left on disk.
        if (adopting) {
          adopting = null;
          await Promise.all([session.signOut(), sync.forget()]);
        }
      } finally {
        tell();
      }
    },

    async deleteAccount() {
      const before = session.state();
      if (before.kind !== 'signedIn') throw new Error('You’re not signed in.');
      let idToken: string;
      try {
        idToken = await session.idToken();
      } catch (error) {
        // The session is over: only a new sign-in can delete the account.
        if (error instanceof AccountRestError && error.kind === 'signInAgain')
          return { signInAgain: true };
        throw error;
      }
      const answer = await askToDelete(rest, origin, idToken);
      if ('signInAgain' in answer) return answer;
      // The account is gone, so nothing of it stays on this Mac: unless
      // someone else signed in here while the service was asked.
      const after = session.state();
      if (after.kind === 'signedIn' && after.user.uid === before.user.uid) {
        await forget();
      }
      return answer;
    },

    async refresh() {
      await session.refreshNow();
      tell();
      void sync.run();
      return state();
    },

    manageUrl: () => ({ url: `${origin}/desktop/account` }),

    allows: (feature) => allows(sync.entitlements(), feature),

    signOut: forget,
    erase: forget,

    wake() {
      session
        .wake()
        .then(tell, () => {})
        .then(() => sync.wake())
        .catch(() => {});
    },

    stop() {
      pending.cancel();
      session.stop();
      sync.stop();
    },

    async settled() {
      await session.settled();
      await sync.settled();
      await session.settled();
    },
  };
}
