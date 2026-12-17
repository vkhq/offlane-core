// SPDX-License-Identifier: GPL-3.0-or-later
// What a hotkey on an action does: runs it on the files selected in Finder,
// with no panel, through QuickRuns, with a pill near the pointer to show how
// it goes. Only a run the launcher would offer for those files now, as it
// is: one that has to be seen first opens its tool, as the tool's own
// hotkey does; a heavy one shows the panel to ask; with nothing selected,
// the tool opens. No Electron import, so unit tests can load it.
import { randomBytes } from 'node:crypto';
import path from 'node:path';

import type { FileKind } from '../../shared/fileKinds';
import { actionOf } from '../../shared/launcher/actionHotkeys';
import { isHeavy } from '../../shared/launcher/confirm';
import {
  type FileRowsDeps,
  rowsForFiles,
} from '../../shared/launcher/fileRows';
import {
  commonKind,
  displayName,
  type HeldFacts,
  heldKindOf,
  selectionLabel,
} from '../../shared/launcher/held';
import { namedFacts, rowProblem } from '../../shared/launcher/heldRows';
import { actionKeyOf } from '../../shared/launcher/pins';
import type { RunResult } from '../../shared/launcher/types';
import type { QuickStart } from './features/quickrun';

export interface ActionHotkeyDeps {
  /** Whether Finder's selection may be asked for (Settings › Launcher). */
  finderOn: () => boolean;
  /** The files selected in Finder; none when nothing is, or it can't be
   *  asked. */
  selected: () => Promise<string[]>;
  kindsOf: (paths: readonly string[]) => Promise<FileKind[]>;
  /** What is learnt of the files in a moment, for the same refusals as
   *  the launcher's ("This video has no sound"). */
  learn?: (
    files: readonly { path: string; kind: FileKind }[],
  ) => Promise<(HeldFacts | undefined)[]>;
  /** What the rows are worked out from: the launcher's own. */
  rows: FileRowsDeps;
  sizeOf: (paths: readonly string[]) => Promise<number>;
  /** QuickRuns, the one owner of launcher runs; `worked` is told once a
   *  run has ended, if any of it worked. */
  start: (start: QuickStart, then: { worked: () => void }) => string;
  running: (runId: string) => boolean;
  /** Learns what was done to this kind of file. */
  recordKind: (kind: FileKind, toolId: string, choice?: string) => void;
  /** As the tool's own hotkey does: its page, with these files if any. */
  openTool: (
    toolId: string,
    paths: readonly string[],
    kinds: FileKind[],
  ) => Promise<RunResult>;
  /** A heavy run: the panel, holding the files, to ask there. */
  ask: (paths: readonly string[], kinds: FileKind[]) => Promise<RunResult>;
  /** Shows how a run goes near the pointer. */
  pill: (runId: string) => void;
}

export class ActionHotkeys {
  /** Runs started by a hotkey, by action and files: a second press while
   *  one goes starts nothing more for the same files. */
  private readonly going = new Map<string, string>();

  constructor(private readonly deps: ActionHotkeyDeps) {}

  /** The hotkey of an action, by its item id, was pressed. */
  async press(itemId: string): Promise<RunResult> {
    const action = actionOf(itemId);
    if (!action) throw new Error('That hotkey isn’t for an action');
    const { deps } = this;
    const { toolId, choice, key } = action;
    const paths = deps.finderOn() ? await deps.selected() : [];
    // Nothing selected: its tool opens, as its own hotkey's does.
    if (paths.length === 0) return deps.openTool(toolId, [], []);
    const same = `${key}\0${[...paths].sort().join('\0')}`;
    const before = this.going.get(same);
    if (before !== undefined && deps.running(before)) {
      return { kind: 'done', hide: false };
    }
    const kinds = await deps.kindsOf(paths);
    const learnt =
      (await deps
        .learn?.(
          paths.map((file, at) => ({ path: file, kind: kinds[at] ?? 'file' })),
        )
        .catch(() => [])) ?? [];
    const facts = paths.map(
      (file, at) =>
        learnt[at] ?? namedFacts(path.basename(file), kinds[at] ?? 'file'),
    );
    const holdId = randomBytes(9).toString('base64url');
    // The row the launcher would offer for all of them, as it is now.
    const row = rowsForFiles(holdId, kinds, facts, deps.rows).find(
      (one) => actionKeyOf(one) === key && heldKindOf(one.id) === null,
    );
    if (row?.blocked && row.blocked.fix !== 'install-toolkit') {
      throw new Error(row.blocked.reason);
    }
    if (!row) {
      // Not offered as it would change nothing ("Already WAV"): said.
      const why = rowProblem(
        { id: '', title: '', section: 'now', does: 'run', toolId, choice },
        facts,
        (id) => deps.rows.launchOf?.(id),
      );
      if (why) throw new Error(why);
      // Its tool doesn't take these: it opens, as with nothing selected.
      return deps.openTool(toolId, [], []);
    }
    // One that has to be seen first: its tool opens with them, as now.
    if (row.does !== 'run' || row.section !== 'now' || row.blocked) {
      return deps.openTool(toolId, paths, kinds);
    }
    const kind = commonKind(kinds);
    const bytes = await deps.sizeOf(paths);
    if (isHeavy(paths.length, bytes)) {
      // Asked in the panel, this action selected there first.
      deps.recordKind(kind, toolId, choice);
      return deps.ask(paths, kinds);
    }
    // Learnt only once it has worked: a refused run isn't a use.
    const runId = deps.start(
      {
        toolId,
        ...(choice !== undefined && { choice }),
        paths,
        ...(facts.length === 1 && { facts: facts[0] }),
        label: displayName(
          selectionLabel(
            paths.map((file) => path.basename(file)),
            kinds,
          ),
        ),
      },
      { worked: () => deps.recordKind(kind, toolId, choice) },
    );
    for (const [one, id] of this.going) {
      if (!deps.running(id)) this.going.delete(one);
    }
    this.going.set(same, runId);
    deps.pill(runId);
    return { kind: 'done', hide: false };
  }
}
