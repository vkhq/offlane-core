// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's row for the person's Offlane account. It opens Settings on
// its Account page in the main window, where signing in and out are done:
// the launcher holds nothing of the account itself. The service hands the
// row out with its own search results, as it does apps, so every face
// shows it with no code of its own, and none shows it while sign-in is
// off. Pure, so the tests run it as the service does.
import { APP_COMMANDS, ITEM_ACTIONS } from '../../../shared/launcher/commands';
import type { PinState } from '../../../shared/launcher/pins';
import { rankScored, suggestScored } from '../../../shared/launcher/rank';
import type { LauncherItem, ScoredItem } from '../../../shared/launcher/types';
import type { Learnt } from '../search';

/** The command's id, as a run request names it. */
export const ACCOUNT_ID = 'command:account';

/** The main window's page the command opens. */
export const ACCOUNT_PAGE = '/settings/account';

/** The command as a row: named and found as the command list says. */
export function accountItem(): LauncherItem {
  const command = APP_COMMANDS.find(({ id }) => id === ACCOUNT_ID);
  if (!command) throw new Error('The account command is missing');
  return {
    id: command.id,
    source: 'command',
    title: command.title,
    subtitle: 'Offlane',
    keywords: [...command.keywords],
    actions: [...ITEM_ACTIONS.command],
  };
}

/**
 * The row for a search, scored as every other row is so a face can merge it
 * by score: for what is typed, if it matches; for nothing typed, if it has
 * been used or is pinned (a pinned row is shown at the top whether used or
 * not). Nothing at all while sign-in is off, or once the row is hidden.
 */
export function accountRows(
  text: string,
  {
    on,
    learnt,
    pins,
    now,
  }: { on: boolean; learnt: Learnt; pins: PinState; now: number },
): ScoredItem[] {
  if (!on || pins.hidden.includes(ACCOUNT_ID)) return [];
  const item = accountItem();
  if (text.trim()) return rankScored(text, [item], { ...learnt, now }, 1);
  const used = suggestScored([item], learnt.frecency, now, 1);
  if (used.length > 0 || !pins.pinned.includes(ACCOUNT_ID)) return used;
  return [{ item, score: 0 }];
}

/** Whether an item may be acted on now: the account command only while
 *  sign-in is on, so a hotkey, an alias or a pin kept from when it was on
 *  does nothing once it is off. */
export const accountAllows = (itemId: unknown, on: boolean) =>
  itemId !== ACCOUNT_ID || on;
