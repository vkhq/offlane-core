// SPDX-License-Identifier: GPL-3.0-or-later
// The signed-in session: one owner for it, in the account's own folder.
// Two files are kept there. `session.bin` holds the refresh token, sealed
// by the sealer passed in, which in the app is a key in the macOS Keychain:
// the token is never written any other way. `state.json` holds the last
// known state of the account, which is what a face is shown and has no
// token in it. The ID token, which proves who is signed in for an hour, is
// kept in memory only and fetched again at each start.
//
// The ID token is refreshed five minutes before it runs out, when the Mac
// wakes with it due, and when asked. A refresh that can't reach the service
// leaves the person signed in with `problem: 'offline'` and is tried again,
// waiting longer each time. One the service refuses for good forgets the
// refresh token and keeps the state, with `problem: 'signInAgain'`, so the
// face can say whose account needs signing in to again.
//
// Signing out removes both files and every timer. Anything still on its way
// then (a refresh, a sign-in being kept) is dropped when it comes back: each
// is tied to the session it began under, and changes nothing once that
// session is over.
//
// No Electron import, so unit tests load it.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type AccountErrorKind,
  AccountRestError,
  type AccountUser,
  type FirebaseRestConfig,
  lookup,
  refresh,
  type SessionTokens,
} from './firebaseRest';
import { judgeText, noteNewer, setAside } from '../storage/kept';
import { lastWrite } from '../storage/lastWrites';

/** The account, as every face is told of it. */
export type AccountState =
  | { kind: 'unavailable' }
  | { kind: 'signedOut' }
  | { kind: 'signingIn'; since: number }
  | {
      kind: 'signedIn';
      user: AccountUser;
      plan: 'free';
      /** The last time the service answered. */
      checkedAt: number;
      problem: null | 'offline' | 'signInAgain';
    };

/** Someone signed in. */
export type SignedIn = Extract<AccountState, { kind: 'signedIn' }>;

/** The states the session itself can be in: the others are about a sign-in
 *  that hasn't finished, or a build with accounts turned off. */
export type SessionState = { kind: 'signedOut' } | SignedIn;

/** Seals the refresh token and says whether it can be done at all. In the
 *  app, a key in the macOS Keychain. */
export interface SessionSealer {
  available(): Promise<boolean>;
  encrypt(text: string): Promise<Buffer>;
  decrypt(data: Buffer): Promise<string>;
}

/** Timers, so tests can run the clock themselves. */
export type SessionTimers = {
  set(fn: () => void, ms: number): unknown;
  clear(timer: unknown): void;
};

export type SessionDeps = {
  /** The account's own folder. Only the two files named here are the
   *  session's; nothing else in it is touched. */
  dir: string;
  sealer: SessionSealer;
  rest: FirebaseRestConfig;
  /** For tests with a fixed clock. */
  now?: () => number;
  timers?: SessionTimers;
};

export const SESSION_FILE = 'session.bin';
export const STATE_FILE = 'state.json';

/** How long before an ID token runs out it is replaced. */
export const REFRESH_EARLY_MS = 5 * 60_000;
/** The shortest wait before a planned refresh, so a token that came with
 *  almost no time left can't make the core ask over and over. */
export const REFRESH_FLOOR_MS = 30_000;
/** The first wait after a refresh that failed, and the longest. */
export const RETRY_FIRST_MS = 30_000;
export const RETRY_LONGEST_MS = 30 * 60_000;
/** An ID token with less than this left is not handed out. */
const USABLE_MS = 30_000;
/** Neither file is ever near this size; a larger one is not the session's. */
const MAX_FILE_BYTES = 64 * 1024;
const FORMAT = 1;

/** How long to wait before replacing an ID token that lasts `lifetimeMs`. */
export function refreshDelay(lifetimeMs: number): number {
  return Math.max(REFRESH_FLOOR_MS, lifetimeMs - REFRESH_EARLY_MS);
}

/** How long to wait after `failures` refreshes in a row have failed: twice
 *  as long each time, up to half an hour. */
export function retryDelay(failures: number): number {
  const doublings = Math.min(Math.max(failures, 1) - 1, 16);
  return Math.min(RETRY_FIRST_MS * 2 ** doublings, RETRY_LONGEST_MS);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isText = (value: unknown, longest: number): value is string =>
  typeof value === 'string' && value !== '' && value.length <= longest;

const isTextOrNull = (
  value: unknown,
  longest: number,
): value is string | null => value === null || isText(value, longest);

/** The state in `state.json`'s text, or null if it isn't one. The state is
 *  built again field by field, so nothing else that was in the file is
 *  passed on to a face. */
export function parseState(text: string): SignedIn | null {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(file) || file.v !== FORMAT || !isRecord(file.state))
    return null;
  const { kind, user, plan, checkedAt, problem } = file.state;
  if (kind !== 'signedIn' || plan !== 'free' || !isRecord(user)) return null;
  if (
    !isText(user.uid, 128) ||
    !isTextOrNull(user.email, 320) ||
    !isTextOrNull(user.name, 500) ||
    typeof user.emailVerified !== 'boolean'
  )
    return null;
  if (
    typeof checkedAt !== 'number' ||
    !Number.isFinite(checkedAt) ||
    checkedAt < 0
  )
    return null;
  if (problem !== null && problem !== 'offline' && problem !== 'signInAgain')
    return null;
  return {
    kind: 'signedIn',
    user: {
      uid: user.uid,
      email: user.email,
      name: user.name,
      emailVerified: user.emailVerified,
    },
    plan: 'free',
    checkedAt,
    problem,
  };
}

const stateText = (state: SignedIn): string =>
  JSON.stringify({ v: FORMAT, state });

/** What `session.bin` holds once opened: the refresh token, and whose it
 *  is, so it is never used under another person's kept state. */
type Kept = { refreshToken: string; uid: string };

/** The opened text of `session.bin`, or null if it isn't one. */
export function parseKept(text: string): Kept | null {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(file) || file.v !== FORMAT) return null;
  const { refreshToken, uid } = file;
  if (!isText(refreshToken, 8192) || !isText(uid, 128)) return null;
  return { refreshToken, uid };
}

/** A file's bytes, or null where there is no such file. One too large to
 *  be the session's is given as empty, which reads as broken. */
async function readSmall(file: string): Promise<Buffer | null> {
  try {
    const data = await readFile(file);
    return data.length > MAX_FILE_BYTES ? Buffer.alloc(0) : data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

const kindOf = (error: unknown): AccountErrorKind =>
  error instanceof AccountRestError ? error.kind : 'other';

const SIGNED_OUT: SessionState = { kind: 'signedOut' };

const realTimers: SessionTimers = {
  // A waiting refresh never keeps the core from quitting.
  set: (fn, ms) => setTimeout(fn, ms).unref(),
  clear: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

export class AccountSession {
  private current: SessionState = SIGNED_OUT;
  /** The refresh token, and the ID token once one was fetched. */
  private tokens: {
    refreshToken: string;
    idToken: string | null;
    expiresAt: number;
  } | null = null;
  /** Whether the kept session couldn't be opened yet (the Keychain or the
   *  disk wasn't ready), so it is looked for again when next asked. */
  private waiting = false;
  /** Counts sessions: signing in or out starts a new one, and work begun
   *  under an earlier one changes nothing when it comes back. */
  private epoch = 0;
  /** Set when a kept file is a newer Offlane's: nobody is signed in here,
   *  and neither file is written or removed until Offlane is updated. */
  private keptNewer = false;
  private timer: unknown = null;
  private failures = 0;
  private inFlight: { look: boolean; done: Promise<void> } | null = null;
  /** The last refresh begun, until all of it is done. */
  private lastRefresh: Promise<void> = Promise.resolve();
  /** The last change to the files, so the next waits for it. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<(state: SessionState) => void>();
  private readonly now: () => number;
  private readonly timers: SessionTimers;
  private readonly sessionPath: string;
  private readonly statePath: string;

  constructor(private readonly deps: SessionDeps) {
    this.now = deps.now ?? Date.now;
    this.timers = deps.timers ?? realTimers;
    this.sessionPath = path.join(deps.dir, SESSION_FILE);
    this.statePath = path.join(deps.dir, STATE_FILE);
  }

  /** The session as it is now. */
  state(): SessionState {
    return this.current;
  }

  /** Whether the kept sign-in is a newer Offlane's, left as it is: nobody
   *  is signed in here, though nobody signed out either. */
  held(): boolean {
    return this.keptNewer;
  }

  /** Calls `fn` with each new state. Returns how to stop. */
  subscribe(fn: (state: SessionState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Reads what was kept and gives the last known state at once; if
   *  someone is signed in, the service is then asked in the background. */
  async start(): Promise<SessionState> {
    await this.inTurn(() => this.load());
    if (this.tokens) void this.refresh(true);
    return this.current;
  }

  /** Keeps a session a finished sign-in gave, in place of any before it.
   *  If it can't be kept sealed, or the person can't be looked up, nobody
   *  is signed in and nothing is left on disk. */
  async adopt(fresh: SessionTokens): Promise<SessionState> {
    const epoch = this.begin();
    try {
      // The refresh token is kept sealed or not at all.
      if (!(await this.sealerReady())) throw new AccountRestError('other');
      const user = await lookup(this.deps.rest, fresh.idToken);
      if (epoch !== this.epoch) throw new AccountRestError('other');
      const now = this.now();
      const state: SignedIn = {
        kind: 'signedIn',
        user,
        plan: 'free',
        checkedAt: now,
        problem: null,
      };
      await this.inTurn(async () => {
        if (epoch !== this.epoch) return;
        const sealed = await this.seal(fresh.refreshToken, user.uid);
        if (epoch !== this.epoch) return;
        await this.write(this.sessionPath, sealed);
        await this.write(this.statePath, stateText(state));
      });
      // Signed out while it was being kept: the files are removed by the
      // sign-out, which waits its turn behind the write.
      if (epoch !== this.epoch) throw new AccountRestError('other');
      this.tokens = {
        refreshToken: fresh.refreshToken,
        idToken: fresh.idToken,
        expiresAt: now + fresh.expiresIn * 1000,
      };
      this.set(state);
      this.schedule(refreshDelay(fresh.expiresIn * 1000));
      return state;
    } catch (error) {
      if (epoch === this.epoch) {
        this.set(SIGNED_OUT);
        await this.inTurn(() => this.removeFiles()).catch(() => {});
      }
      // Only the kind is passed on: a disk's own error names a path.
      throw error instanceof AccountRestError
        ? error
        : new AccountRestError('other');
    }
  }

  /** Asks the service now: a new ID token, and the person looked up again.
   *  Never fails; what went wrong is in the state's `problem`. */
  async refreshNow(): Promise<SessionState> {
    await this.refresh(true);
    return this.current;
  }

  /** Called when the Mac wakes. Timers don't count the time asleep, so a
   *  refresh that came due then, or one waiting to be tried again, is done
   *  now. A token with time left is left alone: a Mac wakes often. */
  async wake(): Promise<void> {
    if (this.waiting) return this.refresh(false);
    const { tokens } = this;
    if (!tokens || this.current.kind !== 'signedIn') return;
    const due = this.now() >= tokens.expiresAt - REFRESH_EARLY_MS;
    if (due || this.current.problem === 'offline') await this.refresh(false);
  }

  /** An ID token good for a request made now, refreshed first if it is
   *  about to run out. Fails with the kind of what stands in the way. */
  async idToken(): Promise<string> {
    const usable = (): string | null => {
      const { tokens } = this;
      return tokens?.idToken && this.now() < tokens.expiresAt - USABLE_MS
        ? tokens.idToken
        : null;
    };
    const { tokens } = this;
    if (
      tokens?.idToken &&
      this.now() < tokens.expiresAt - REFRESH_EARLY_MS &&
      this.current.kind === 'signedIn'
    )
      return tokens.idToken;
    await this.refresh(false);
    const token = usable();
    if (token !== null) return token;
    throw new AccountRestError(this.tokens ? 'offline' : 'signInAgain');
  }

  /** Signs out: the tokens and the kept state are forgotten, both files
   *  are removed and no timer is left. */
  async signOut(): Promise<void> {
    this.begin();
    this.set(SIGNED_OUT);
    try {
      await this.inTurn(() => this.removeFiles(true));
    } catch {
      throw new Error('Your account couldn’t be removed from this Mac.');
    }
  }

  /** Drops a session being kept, as its sign-in was cancelled, while the
   *  kept one is a newer Offlane's: nobody is signed in, and its files stay
   *  as they are, as nobody asked to sign out of it. */
  async dropHeld(): Promise<void> {
    if (!this.keptNewer) return this.signOut();
    this.begin();
    this.set(SIGNED_OUT);
  }

  /** Stops the timers, as when the core quits. Nothing is forgotten. */
  stop(): void {
    this.clearTimer();
  }

  /** Waits for writes to the files alone, as the core quits: a refresh
   *  waits on the network, and is asked for again next time. */
  written(): Promise<void> {
    return lastWrite(() => this.queue);
  }

  /** Waits until nothing begun is still under way: no refresh, and no
   *  write to the files. For tests. */
  async settled(): Promise<void> {
    for (;;) {
      const { lastRefresh, queue } = this;
      await lastRefresh;
      await queue;
      if (this.lastRefresh === lastRefresh && this.queue === queue) return;
    }
  }

  /** Ends whatever session there was and gives the new one's number. */
  private begin(): number {
    this.epoch += 1;
    this.clearTimer();
    this.tokens = null;
    this.waiting = false;
    this.failures = 0;
    return this.epoch;
  }

  private set(next: SessionState): void {
    if (JSON.stringify(next) === JSON.stringify(this.current)) return;
    this.current = next;
    for (const fn of this.listeners) {
      try {
        fn(next);
      } catch {
        // A listener's own failure is not the session's.
      }
    }
  }

  private inTurn<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  private async sealerReady(): Promise<boolean> {
    try {
      return await this.deps.sealer.available();
    } catch {
      return false;
    }
  }

  private seal(refreshToken: string, uid: string): Promise<Buffer> {
    return this.deps.sealer.encrypt(
      JSON.stringify({ v: FORMAT, refreshToken, uid }),
    );
  }

  /** Writes a file whole: beside it first, then moved into place, so a
   *  crash never leaves half of one. Only the person can read it. */
  private async write(file: string, data: Buffer | string): Promise<void> {
    if (this.keptNewer) return;
    await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
    const beside = `${file}.tmp`;
    await writeFile(beside, data, { mode: 0o600 });
    await rename(beside, file);
  }

  /** Removes both files; while they are a newer Offlane's, only when the
   *  person signs out, which is theirs to ask. */
  private async removeFiles(signingOut = false): Promise<void> {
    if (this.keptNewer && !signingOut) return;
    if (signingOut) this.keptNewer = false;
    for (const file of [this.sessionPath, this.statePath]) {
      await rm(`${file}.tmp`, { force: true });
      await rm(file, { force: true });
    }
  }

  /** Reads the two files into memory. A broken one, or a token kept for
   *  someone other than the state names, means nobody is signed in, and
   *  both are removed; a broken one is set aside first. Files that can't
   *  be read or opened now are left for when they can. */
  private async load(): Promise<void> {
    const epoch = this.epoch;
    this.waiting = false;
    let stateFile: Buffer | null;
    let sealed: Buffer | null;
    try {
      stateFile = await readSmall(this.statePath);
      sealed = await readSmall(this.sessionPath);
    } catch {
      if (epoch === this.epoch) this.waiting = true;
      return;
    }
    if (epoch !== this.epoch) return;
    if (stateFile === null && sealed === null) return;
    // A newer Offlane's sign-in is left as it is: nobody is signed in here.
    if (stateFile !== null && this.newer(stateFile, this.statePath)) return;
    const state =
      stateFile === null ? null : parseState(stateFile.toString('utf8'));
    if (state === null) {
      // Kept as it was under another name before anything takes its place.
      await setAside(this.statePath);
      if (epoch !== this.epoch) return;
      this.set(SIGNED_OUT);
      await this.removeFiles();
      return;
    }
    if (sealed === null) {
      // The token is gone, as after a refused refresh: the state stays, to
      // say whose account needs signing in to again.
      this.set({ ...state, problem: 'signInAgain' });
      return;
    }
    if (!(await this.sealerReady())) {
      if (epoch !== this.epoch) return;
      this.waiting = true;
      this.set({ ...state, problem: state.problem ?? 'offline' });
      return;
    }
    let kept: Kept | null;
    try {
      const opened = await this.deps.sealer.decrypt(sealed);
      if (epoch === this.epoch && this.newer(opened, this.sessionPath)) return;
      kept = parseKept(opened);
    } catch {
      kept = null;
    }
    if (epoch !== this.epoch) return;
    if (kept === null) {
      // A session that can't be opened is kept as it was, still sealed,
      // under another name; signing out removes it with the rest.
      await setAside(this.sessionPath);
      if (epoch !== this.epoch) return;
    }
    if (kept === null || kept.uid !== state.user.uid) {
      this.set(SIGNED_OUT);
      await this.removeFiles();
      return;
    }
    this.tokens = {
      refreshToken: kept.refreshToken,
      idToken: null,
      expiresAt: 0,
    };
    this.set({
      ...state,
      problem: state.problem === 'signInAgain' ? null : state.problem,
    });
  }

  /** Whether a kept file's text is in a newer form: if so it is held, and
   *  nobody is signed in. */
  private newer(text: Buffer | string, file: string): boolean {
    if (judgeText(text.toString(), { marker: 'v' }).state !== 'newer') {
      return false;
    }
    noteNewer(file);
    this.keptNewer = true;
    this.set(SIGNED_OUT);
    return true;
  }

  private clearTimer(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }

  private schedule(ms: number): void {
    this.clearTimer();
    this.timer = this.timers.set(() => {
      this.timer = null;
      void this.refresh(false);
    }, ms);
  }

  /** One refresh at a time. A second asker joins the one under way, unless
   *  it wants the person looked up and that one doesn't: then it goes
   *  after it. Never rejects. */
  private refresh(look: boolean): Promise<void> {
    const before = this.inFlight;
    if (before && (before.look || !look)) return before.done;
    const done: Promise<void> = (before?.done ?? Promise.resolve())
      .then(() => this.refreshOnce(look))
      .catch(() => {})
      .finally(() => {
        if (this.inFlight?.done === done) this.inFlight = null;
      });
    this.inFlight = { look, done };
    this.lastRefresh = done;
    return done;
  }

  /** The service has answered, so whoever asks from now on gets a request
   *  of their own, not this one's answer; only the files are still to be
   *  written. */
  private answered(): void {
    this.inFlight = null;
  }

  private async refreshOnce(look: boolean): Promise<void> {
    if (this.waiting) await this.inTurn(() => this.load());
    const { tokens, current, epoch } = this;
    if (!tokens || current.kind !== 'signedIn') return;
    this.clearTimer();
    const { uid } = current.user;
    let user = current.user;
    let fresh;
    try {
      fresh = await refresh(this.deps.rest, tokens.refreshToken);
      if (epoch !== this.epoch) return;
      if (look && fresh.uid === uid) {
        try {
          user = await lookup(this.deps.rest, fresh.idToken);
        } catch (error) {
          // The token service answered, so only a refusal for good counts:
          // anything else keeps the person as they were last known.
          if (kindOf(error) === 'signInAgain') throw error;
        }
      }
    } catch (error) {
      this.answered();
      if (epoch === this.epoch) await this.failed(kindOf(error), epoch);
      return;
    }
    this.answered();
    if (epoch !== this.epoch) return;
    if (fresh.uid !== uid || user.uid !== uid) {
      // The token is someone else's than the state says. Neither is to be
      // trusted, so nobody is signed in.
      this.begin();
      this.set(SIGNED_OUT);
      await this.inTurn(() => this.removeFiles()).catch(() => {});
      return;
    }
    const now = this.now();
    const moved = fresh.refreshToken !== tokens.refreshToken;
    this.tokens = {
      refreshToken: fresh.refreshToken,
      idToken: fresh.idToken,
      expiresAt: now + fresh.expiresIn * 1000,
    };
    this.failures = 0;
    const state: SignedIn = { ...current, user, checkedAt: now, problem: null };
    this.set(state);
    this.schedule(refreshDelay(fresh.expiresIn * 1000));
    await this.inTurn(async () => {
      if (epoch !== this.epoch) return;
      // The service may give a new refresh token; the old one is replaced.
      if (moved) {
        const sealed = await this.seal(fresh.refreshToken, uid);
        if (epoch !== this.epoch) return;
        await this.write(this.sessionPath, sealed);
      }
      await this.write(this.statePath, stateText(state));
    }).catch(() => {});
  }

  /** A refresh failed. Refused for good: the tokens are forgotten, on disk
   *  too, and the state stays to say so. Anything else counts as not
   *  reached (the state has no other word for it) and is tried again. */
  private async failed(kind: AccountErrorKind, epoch: number): Promise<void> {
    const { current } = this;
    if (current.kind !== 'signedIn') return;
    if (kind === 'signInAgain') {
      this.tokens = null;
      this.failures = 0;
      const state: SignedIn = { ...current, problem: 'signInAgain' };
      this.set(state);
      await this.inTurn(async () => {
        if (epoch !== this.epoch) return;
        await rm(`${this.sessionPath}.tmp`, { force: true });
        await rm(this.sessionPath, { force: true });
        await this.write(this.statePath, stateText(state));
      }).catch(() => {});
      return;
    }
    this.failures += 1;
    const state: SignedIn = { ...current, problem: 'offline' };
    this.set(state);
    this.schedule(retryDelay(this.failures));
    await this.inTurn(async () => {
      if (epoch !== this.epoch) return;
      await this.write(this.statePath, stateText(state));
    }).catch(() => {});
  }
}
