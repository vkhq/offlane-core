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
import { readdir, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';

import type { AccountState, AccountUrl } from '../../shared/account/api';
import { isAsideOf } from '../storage/kept';
import type { CloudConfig } from './cloud';
import {
  type FirebaseRestConfig,
  FIRESTORE_BASE,
  IDENTITY_BASE,
  type RestFetch,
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
  /** Waits for writes to the account's files alone, as the core quits. */
  written(): Promise<void>;
  /** Waits until nothing begun in the background is still under way. For
   *  tests. */
  settled(): Promise<void>;
};

const UNAVAILABLE: AccountState = { kind: 'unavailable' };

/** Removes the account's files, if a run with sign-in on left any, and the
 *  folder if nothing else is in it. */
async function removeKept(dir: string): Promise<void> {
  try {
    const names = [SESSION_FILE, STATE_FILE, SYNC_FILE];
    for (const name of names) {
      await rm(path.join(dir, `${name}.tmp`), { force: true });
      await rm(path.join(dir, name), { force: true });
    }
    // And any copy set aside as it couldn't be read.
    for (const found of await readdir(dir).catch(() => [] as string[])) {
      if (names.some((name) => isAsideOf(found, name))) {
        await rm(path.join(dir, found), { force: true });
      }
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
    refresh: refuseLater,
    manageUrl: refuse,
    // Nothing is held back from anyone, with or without an account.
    allows: () => true,
    erase: () => removeKept(dir),
    wake: () => {},
    stop: () => {},
    written: async () => {},
    settled: async () => {},
  };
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
    const waiting = pending.waiting();
    // The link came back: the person is shown that it is being finished,
    // from the moment it is believed, through trading its code and keeping
    // the session.
    if (waiting?.taken)
      return { kind: 'signingIn', since: waiting.since, finishing: true };
    if (waiting) return { kind: 'signingIn', since: waiting.since };
    if (adopting)
      return { kind: 'signingIn', since: adopting.since, finishing: true };
    return session.state();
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
    onTaken: tell,
  });
  session.subscribe((next) => {
    // However the session ended, what was read under it goes with it; but
    // a newer Offlane's sign-in, held as it is, didn't end, and its record
    // is that Offlane's to keep.
    if (next.kind === 'signedOut' && !session.held()) {
      sync.forget().catch(() => {});
    }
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
      // A newer Offlane's sign-in, held as it is, keeps its record too,
      // even if someone signs in here for this run.
      if (session.held()) {
        sync.hold();
        return;
      }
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
        // Already told as finishing when the link was taken; this changes
        // nothing unless the state moved on meanwhile.
        tell();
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
          // A newer Offlane's sign-in, held, stays with its record: nobody
          // asked to sign out of it.
          if (session.held()) await session.dropHeld();
          else await Promise.all([session.signOut(), sync.forget()]);
        }
      } finally {
        tell();
      }
    },

    async refresh() {
      await session.refreshNow();
      tell();
      void sync.run();
      return state();
    },

    manageUrl: () => ({ url: `${origin}/account` }),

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

    async written() {
      await session.written();
      await sync.written();
    },

    async settled() {
      await session.settled();
      await sync.settled();
      await session.settled();
    },
  };
}
