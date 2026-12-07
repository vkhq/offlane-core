// SPDX-License-Identifier: GPL-3.0-or-later
// The person's Offlane account as methods, under `account`, which only the
// desktop app holds: no AI app, no command line and no launcher on a
// connection of its own. Each method also refuses a caller that isn't the
// app, so the rule holds even if another kind of caller is one day given
// the scope.
//
// Nothing here gives or takes a token. The app gets the state and addresses
// to open in the browser; it hands back the code and state a link into the
// app carried, which are untrusted like every argument and are checked by
// the service against the one sign-in that is waiting. While sign-in is
// turned off, `account.get` says so and the service refuses the rest. No
// Electron import, so the core can carry it as it is.
import type {
  AccountDeleted,
  AccountFinishParams,
  AccountState,
  AccountUrl,
} from '../../shared/account/api';
import type { AccountService } from '../account';
import { type CallContext, defineMethod } from '../api/method';
import type { Registry } from '../api/registry';

export type AccountMethodsDeps = {
  account: Pick<
    AccountService,
    | 'state'
    | 'signIn'
    | 'finishSignIn'
    | 'cancelSignIn'
    | 'signOut'
    | 'deleteAccount'
    | 'refresh'
    | 'manageUrl'
  >;
};

const isPlain = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw);

/** Methods that take nothing refuse anything but nothing or `{}`. */
const none = (raw: unknown): void => {
  if (raw === undefined || raw === null) return;
  if (!isPlain(raw) || Object.keys(raw).length > 0) {
    throw new Error('Invalid request');
  }
};

/** The longest code or state a link may carry, with room to spare: the
 *  service checks their shape, and this only keeps a huge one out. */
const LONGEST_PART = 1024;

/** A link's code and state, and nothing else beside them. Neither is ever
 *  put in the error. */
export function checkFinish(raw: unknown): AccountFinishParams {
  if (!isPlain(raw) || Object.keys(raw).length !== 2) {
    throw new Error('Invalid request');
  }
  const { code, state } = raw;
  if (
    typeof code !== 'string' ||
    typeof state !== 'string' ||
    code.length > LONGEST_PART ||
    state.length > LONGEST_PART
  ) {
    throw new Error('Invalid request');
  }
  return { code, state };
}

/** Only the desktop app goes on, whatever scopes the caller was given. */
const appOnly = (ctx: CallContext): void => {
  if (ctx.principal.kind !== 'app') throw new Error('Forbidden');
};

/** Adds the account methods to `registry`. */
export function addAccountMethods(
  registry: Registry,
  deps: AccountMethodsDeps,
): void {
  const { account } = deps;

  registry.add(
    defineMethod({
      name: 'account.get',
      scope: 'account',
      params: none,
      run: (ctx): AccountState => {
        appOnly(ctx);
        return account.state();
      },
    }),
  );

  // Gives the sign-in page to open in the browser. Asked again while one
  // sign-in waits, that one is cancelled and a new one waits.
  registry.add(
    defineMethod({
      name: 'account.signIn',
      scope: 'account',
      params: none,
      run: (ctx): AccountUrl => {
        appOnly(ctx);
        return account.signIn();
      },
    }),
  );

  // Called by the app for a link the browser handed it. Refused unless the
  // link's state is the waiting sign-in's, which then keeps waiting.
  registry.add(
    defineMethod({
      name: 'account.finishSignIn',
      scope: 'account',
      params: checkFinish,
      run: async (ctx, link): Promise<Record<string, never>> => {
        appOnly(ctx);
        await account.finishSignIn(link);
        return {};
      },
    }),
  );

  registry.add(
    defineMethod({
      name: 'account.cancelSignIn',
      scope: 'account',
      params: none,
      run: async (ctx): Promise<Record<string, never>> => {
        appOnly(ctx);
        await account.cancelSignIn();
        return {};
      },
    }),
  );

  // Forgets the session and what was kept of the person on this Mac.
  registry.add(
    defineMethod({
      name: 'account.signOut',
      scope: 'account',
      params: none,
      run: async (ctx): Promise<Record<string, never>> => {
        appOnly(ctx);
        await account.signOut();
        return {};
      },
    }),
  );

  // Deletes the account for good. Only a fresh sign-in may: after an older
  // one the answer is to sign in again first.
  registry.add(
    defineMethod({
      name: 'account.delete',
      scope: 'account',
      params: none,
      run: (ctx): Promise<AccountDeleted> => {
        appOnly(ctx);
        return account.deleteAccount();
      },
    }),
  );

  // Asks the service again now, and gives the state after its answer.
  registry.add(
    defineMethod({
      name: 'account.refresh',
      scope: 'account',
      params: none,
      run: (ctx): Promise<AccountState> => {
        appOnly(ctx);
        return account.refresh();
      },
    }),
  );

  // The page where the person changes their name or password.
  registry.add(
    defineMethod({
      name: 'account.manageUrl',
      scope: 'account',
      params: none,
      run: (ctx): AccountUrl => {
        appOnly(ctx);
        return account.manageUrl();
      },
    }),
  );
}
