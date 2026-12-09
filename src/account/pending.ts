// SPDX-License-Identifier: GPL-3.0-or-later
// Signing in through the browser. The person signs in on a hosted page,
// which hands a one-time code back in a link into the app; this file is
// the part in between. It makes the address to open, remembers the one
// sign-in that is waiting, and, when a code comes back for it, trades the
// code for a session.
//
// Any app on the Mac can send such a link, and any web page can make one,
// so a link is believed only if its state is the waiting sign-in's, and
// its code is only good together with the verifier, which never leaves
// this process. One sign-in waits at a time, for ten minutes, and its
// state is taken once.
//
// Nothing here writes a file or keeps a session: the tokens are given to
// the caller, whose job storing them is. The code, the state, the verifier
// and the tokens are never logged or put in an error.
import {
  AccountRestError,
  errorCodeOf,
  errorKindOf,
  type FirebaseRestConfig,
  type SessionTokens,
  signInWithCustomToken,
  TIMEOUT_MS,
} from './firebaseRest';
import {
  challengeOf,
  type RandomBytes,
  randomSecret,
  sameSecret,
} from './pkce';

/** How long a sign-in waits for its link before it is forgotten. */
export const SIGN_IN_LIMIT_MS = 10 * 60 * 1000;

/** The version of the hand-back the hosted page is asked for: a link into
 *  the app. */
export const HAND_BACK_VERSION = '2';

/** A code or a state as a link may carry it. The app checks the same shape
 *  before it calls; it is checked again here, as every caller is untrusted. */
const LINK_PART = /^[A-Za-z0-9_-]{16,512}$/;

/** Why a hand-back was turned away. */
export type SignInRefusal =
  /** No sign-in is waiting for this state, or its state was already taken. */
  | 'notWaiting'
  /** The sign-in waited longer than its limit. */
  | 'expired'
  /** The sign-in was cancelled, or another was started, before it ended. */
  | 'cancelled';

/** A hand-back that was turned away. The sentence is the same for every
 *  reason, so it tells a link's maker nothing; `reason` is for the caller. */
export class SignInRefusedError extends Error {
  readonly reason: SignInRefusal;

  constructor(reason: SignInRefusal) {
    super('This sign-in link has expired or was already used. Sign in again.');
    this.name = 'SignInRefusedError';
    this.reason = reason;
  }
}

/** What the sign-in needs passed in. */
export type PendingSignInDeps = {
  /** How the sign-in service is reached. Its `fetch` also makes the call
   *  that trades the code. */
  rest: FirebaseRestConfig;
  /** Where the website is (`https://www.example.com`). The call that
   *  trades the code is under `/api` at the same address. */
  hostingBase: string;
  /** The time now, in milliseconds. */
  now?: () => number;
  /** Where random bytes come from. */
  random?: RandomBytes;
  /** Compares a link's state with the waiting one. It must take the same
   *  time wherever they differ. */
  sameState?: (given: string, kept: string) => boolean;
  /** Runs `run` after `ms`, and gives a way to call that off. */
  setTimer?: (run: () => void, ms: number) => () => void;
  /** Called when a waiting sign-in runs out of time, which no caller would
   *  otherwise see. Every other end is the answer to a call. */
  onExpired?: () => void;
  /** Called as soon as a link is believed, before its code is traded, so
   *  the person can be shown that the sign-in is being finished while the
   *  slow calls are on their way. */
  onTaken?: () => void;
};

/** The one sign-in that may be waiting. */
export type PendingSignIn = {
  /** Starts a sign-in and gives the address to open in the browser. One
   *  that was waiting is cancelled. */
  begin: () => { url: string };
  /** Ends a sign-in with what a link carried. Refused with a
   *  SignInRefusedError unless `state` is the waiting sign-in's; a failed
   *  trade ends the sign-in with an AccountRestError. */
  finish: (link: { code: unknown; state: unknown }) => Promise<SessionTokens>;
  /** Forgets the waiting sign-in, if there is one. */
  cancel: () => void;
  /** Since when a sign-in has been going on, and whether its link has
   *  come back and is being traded, or null. */
  waiting: () => { since: number; taken: boolean } | null;
};

type Waiting = {
  state: string;
  verifier: string;
  since: number;
  expiresAt: number;
  /** Set once a link's state has matched: the state is not taken twice. */
  taken: boolean;
  stopTimer: () => void;
};

/** The hosted pages' address, checked and without a trailing slash. Only
 *  https is taken, or plain http on this Mac for a local emulator, so the
 *  verifier is never sent anywhere in the clear. */
export function hostingOrigin(base: string): string {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new Error('The hosting address is not an address.');
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  const safe = url.protocol === 'https:' || (url.protocol === 'http:' && local);
  const bare =
    url.username === '' &&
    url.password === '' &&
    (url.pathname === '/' || url.pathname === '') &&
    url.search === '' &&
    url.hash === '';
  if (!safe || !bare) throw new Error('The hosting address is not allowed.');
  return url.origin;
}

/** The address of the hosted sign-in page for one sign-in. */
export function signInUrl(
  origin: string,
  state: string,
  challenge: string,
): string {
  const query = new URLSearchParams({
    state,
    challenge,
    v: HAND_BACK_VERSION,
  });
  return `${origin}/sign-in?${query.toString()}`;
}

function defaultTimer(run: () => void, ms: number): () => void {
  const timer = setTimeout(run, ms);
  // A waiting sign-in is no reason to keep the process alive.
  timer.unref();
  return () => clearTimeout(timer);
}

/** Trades a link's code, with the verifier, for a custom token. Whatever
 *  goes wrong becomes an AccountRestError with a fixed sentence: the error
 *  `fetch` threw and the answer's own text are dropped, as either can quote
 *  what was sent. */
async function exchangeCode(
  rest: FirebaseRestConfig,
  origin: string,
  code: string,
  verifier: string,
): Promise<string> {
  let status: number;
  let ok: boolean;
  let raw: string;
  try {
    const response = await rest.fetch(`${origin}/api/exchangeDesktopCode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, verifier }),
      // An answer that points elsewhere is refused, so the code and the
      // verifier are never sent on to an address that wasn't asked.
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
  if (!ok) {
    const found = errorCodeOf(body);
    throw new AccountRestError(errorKindOf(status, found), found, status);
  }
  const customToken: unknown =
    typeof body === 'object' && body !== null
      ? (body as { customToken?: unknown }).customToken
      : undefined;
  if (typeof customToken !== 'string' || customToken === '')
    throw new AccountRestError('other', null, status);
  return customToken;
}

/** Makes the keeper of the one waiting sign-in. */
export function createPendingSignIn(deps: PendingSignInDeps): PendingSignIn {
  const origin = hostingOrigin(deps.hostingBase);
  const now = deps.now ?? Date.now;
  const sameState = deps.sameState ?? sameSecret;
  const setTimer = deps.setTimer ?? defaultTimer;

  let current: Waiting | null = null;

  /** Forgets `waiting` if it is still the current one. */
  const drop = (waiting: Waiting): void => {
    waiting.stopTimer();
    if (current === waiting) current = null;
  };

  const expire = (waiting: Waiting): void => {
    // A sign-in whose state was taken is being traded: that call has its
    // own time limit and ends it.
    if (current !== waiting || waiting.taken) return;
    drop(waiting);
    deps.onExpired?.();
  };

  return {
    begin() {
      if (current !== null) drop(current);
      const verifier = randomSecret(deps.random);
      const state = randomSecret(deps.random);
      const since = now();
      const waiting: Waiting = {
        state,
        verifier,
        since,
        expiresAt: since + SIGN_IN_LIMIT_MS,
        taken: false,
        stopTimer: () => {},
      };
      waiting.stopTimer = setTimer(() => expire(waiting), SIGN_IN_LIMIT_MS);
      current = waiting;
      return { url: signInUrl(origin, state, challengeOf(verifier)) };
    },

    async finish(link) {
      const { code, state } = link;
      if (
        typeof code !== 'string' ||
        typeof state !== 'string' ||
        !LINK_PART.test(code) ||
        !LINK_PART.test(state)
      )
        throw new SignInRefusedError('notWaiting');
      const waiting = current;
      if (waiting === null) throw new SignInRefusedError('notWaiting');
      // The clock is asked as well as the timer: a Mac that slept through
      // the limit runs its timers late.
      if (!waiting.taken && now() >= waiting.expiresAt) {
        expire(waiting);
        throw new SignInRefusedError('expired');
      }
      // A link for another state changes nothing: the sign-in keeps
      // waiting for its own, so a made-up link can't end it.
      if (!sameState(state, waiting.state))
        throw new SignInRefusedError('notWaiting');
      if (waiting.taken) throw new SignInRefusedError('notWaiting');
      waiting.taken = true;
      waiting.stopTimer();
      try {
        deps.onTaken?.();
      } catch {
        // A listener's own failure is not the sign-in's: the trade goes on.
      }

      let tokens: SessionTokens;
      try {
        const customToken = await exchangeCode(
          deps.rest,
          origin,
          code,
          waiting.verifier,
        );
        tokens = await signInWithCustomToken(deps.rest, customToken);
      } catch (error) {
        // The code is spent or was never good, so there is nothing left to
        // wait for: the person starts again.
        drop(waiting);
        throw error;
      }
      // Cancelled, or replaced by a new sign-in, while the trade was on its
      // way: the person no longer wants this session, so it is thrown away.
      if (current !== waiting) throw new SignInRefusedError('cancelled');
      drop(waiting);
      return tokens;
    },

    cancel() {
      if (current !== null) drop(current);
    },

    waiting() {
      if (current === null) return null;
      if (!current.taken && now() >= current.expiresAt) return null;
      return { since: current.since, taken: current.taken };
    },
  };
}
