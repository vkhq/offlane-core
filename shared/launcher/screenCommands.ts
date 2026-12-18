// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's commands that capture or record the screen, or act on it,
// told apart so that neither face ever selects one before the person has
// typed anything: a stray ↵ on the empty launcher must not take a capture.
// No Electron, Node or React imports, so main, the pages and the unit
// tests load it.
import { RECORD_COMMANDS } from '../capture/recording';
import { CAPTURE_COMMANDS } from '../capture/types';
import { PICK_COLOUR_COMMAND } from './colourSampler';
import { SCREEN_TEXT_COMMAND } from './screenText';
import type { LauncherItem } from './types';

/** Every command that captures, records or reads the screen, or waits for
 *  a click on it. */
const SCREEN_COMMANDS: ReadonlySet<string> = new Set([
  ...CAPTURE_COMMANDS.map(({ id }) => id),
  ...RECORD_COMMANDS.map(({ id }) => id),
  SCREEN_TEXT_COMMAND.id,
  PICK_COLOUR_COMMAND.id,
]);

/** Whether a row runs one of those commands. A row is matched by its id,
 *  as a pinned or suggested command keeps the command's own. */
export const isScreenCommand = (item: Pick<LauncherItem, 'id'>): boolean =>
  SCREEN_COMMANDS.has(item.id);
