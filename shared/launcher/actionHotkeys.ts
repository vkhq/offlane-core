// SPDX-License-Identifier: GPL-3.0-or-later
// A hotkey on an action offered for files, with its choice ("Convert to
// MP3"): kept with the other hotkeys under an item id of its own, which
// names a tool and a choice, never a file. No Electron, Node or React
// imports, so main and the unit tests load it.
import { isActionKey } from './pins';

const PREFIX = 'action:';

/** An action's item id, from its key ("convert-audio:mp3"). */
export const actionItemId = (key: string) => `${PREFIX}${key}`;

/** The tool and the choice an action's item id names, or null for any
 *  other id. */
export function actionOf(
  itemId: unknown,
): { key: string; toolId: string; choice?: string } | null {
  if (typeof itemId !== 'string' || !itemId.startsWith(PREFIX)) return null;
  const key = itemId.slice(PREFIX.length);
  if (!isActionKey(key)) return null;
  const [toolId, choice] = key.split(':');
  return { key, toolId, ...(choice !== undefined && { choice }) };
}
