// SPDX-License-Identifier: GPL-3.0-or-later
// What a client is told about the person's Offlane account: whether this
// build has sign-in at all, whether someone is signed in, and who. Never a
// token: those stay in the core. Types only: no Electron, Node or React, so
// the app's pages use them as they are.

/** The topic that tells of the state whenever it changes. */
export const ACCOUNT_TOPIC = 'account';

/** The signed-in person, as the sign-in service knows them. */
export type AccountPerson = {
  uid: string;
  email: string | null;
  name: string | null;
  emailVerified: boolean;
};

/** How the account stands now. */
export type AccountState =
  /** Sign-in is turned off in this build. */
  | { kind: 'unavailable' }
  | { kind: 'signedOut' }
  /** A sign-in is waiting to be finished in the browser, since `since`. */
  | { kind: 'signingIn'; since: number }
  | {
      kind: 'signedIn';
      user: AccountPerson;
      plan: 'free';
      /** The last time the service answered, in milliseconds. */
      checkedAt: number;
      /** `offline`: the service couldn't be reached, and is tried again.
       *  `signInAgain`: the session is over until the person signs in. */
      problem: null | 'offline' | 'signInAgain';
    };

/** An address for the app to open in the person's browser. */
export type AccountUrl = { url: string };

/** What a link into the app carried back from the sign-in page. */
export type AccountFinishParams = { code: string; state: string };

/** How deleting the account ended: done, or the person must sign in again
 *  first, as only a fresh sign-in may delete. */
export type AccountDeleted = { done: true } | { signInAgain: true };
