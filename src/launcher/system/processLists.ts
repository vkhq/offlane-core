// SPDX-License-Identifier: GPL-3.0-or-later
// The lists that name the Mac's processes (Ports, Top, What's Keeping My
// Mac Awake, Until Something Finishes) or change the Mac (Fix Something,
// Hidden Switches, My Mac Is Slow), as the launcher's actions reach them.
// Each list hands out its own rows, each under a random id made for one
// show of the panel (newProcessRowId), and says what each offers; this only
// finds the list a row belongs to. Where a press came from is passed on, so
// a list can refuse to end a process, or change the Mac, for anything but a
// press in the panel. No Electron import, so unit tests load it.
import { randomUUID } from 'node:crypto';

import type {
  CheckedItem,
  CheckedRun,
} from '../../../shared/launcher/commands';
import { processItemId } from '../../../shared/launcher/processRows';
import type { EndFrom } from '../../../shared/system/endProcess';
import type {
  ActionDescriptor,
  RunResult,
} from '../../../shared/launcher/types';

/** A process row's run, as it passed the checks. */
export type ProcessRun = Extract<CheckedRun, { kind: 'process' }>;

/** One list of processes. */
export interface ProcessList {
  /** Whether a row is one it handed out this show. */
  has(itemId: string): boolean;
  /** What a row offers, for the ⌘K panel: ↵ first. */
  actions(itemId: string): ActionDescriptor[];
  /** Does what a row was run for. Only a run `from` the panel may end a
   *  process. */
  run(run: ProcessRun, from: EndFrom): Promise<RunResult> | RunResult;
}

/** A new row id, for one show. */
export const newProcessRowId = (): string => processItemId(randomUUID());

export class ProcessLists {
  constructor(private readonly lists: readonly ProcessList[]) {}

  private listOf(itemId: string): ProcessList {
    const list = this.lists.find((one) => one.has(itemId));
    if (!list) throw new Error('Unknown item');
    return list;
  }

  has(itemId: string): boolean {
    return this.lists.some((one) => one.has(itemId));
  }

  actions(item: Extract<CheckedItem, { kind: 'process' }>) {
    return this.listOf(item.itemId).actions(item.itemId);
  }

  run(run: ProcessRun, from: EndFrom): Promise<RunResult> | RunResult {
    const list = this.listOf(run.itemId);
    if (!list.actions(run.itemId).some(({ id }) => id === run.action)) {
      throw new Error('Not an action for this row');
    }
    return list.run(run, from);
  }
}
