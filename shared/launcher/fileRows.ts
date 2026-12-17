// SPDX-License-Identifier: GPL-3.0-or-later
// The rows of tools offered for some files, wherever they were given: held
// in the launcher, or dropped on Home or History in the main window. One
// function, so a file is offered the same things in both. No Electron,
// Node or React imports, so main and the unit tests load it.
import type { FileKind } from '../fileKinds';
import type { CantRun } from './cantRun';
import type { ToolInfo } from './fileTools';
import { commonKind, type HeldFacts, type HeldRow, kindCounts } from './held';
import { heldRows, leadRows } from './heldRows';
import type { Launch, NextStep } from './launch';
import { pinRows } from './pins';

/** What the rows for files are worked out from. */
export interface FileRowsDeps {
  /** The ready tools that take files of all these kinds, by their names
   *  in the same order. */
  toolsFor: (kinds: FileKind[], names: readonly string[]) => ToolInfo[];
  /** A tool's launch, by id; none for a tool that only opens. */
  launchOf?: (toolId: string) => Launch | undefined;
  /** How much each tool, and each of its choices, was used for files of a
   *  kind, by tool id ("convert-audio:wav" for a choice). */
  usedFor?: (kind: FileKind) => Record<string, number>;
  /** What was done last to a file of a kind, the same way. */
  lastFor?: (kind: FileKind) => string | undefined;
  /** What a tool's row says it will do: "quality 80". */
  detailOf?: (toolId: string) => string | undefined;
  /** The toolkit a tool needs that isn't installed, by name, or null:
   *  for a run on the files called `names`, as an engine may need none. */
  missingToolkit?: (toolId: string, names?: readonly string[]) => string | null;
  /** Why this Mac can't run a tool now, or null (cantRun.ts). */
  cantRun?: (toolId: string) => CantRun | null;
  /** The actions pinned for a kind of file, first, in order. */
  pinnedFor?: (kind: FileKind) => readonly string[];
  /** The actions never offered. */
  hiddenActions?: () => ReadonlySet<string>;
}

/**
 * The rows of tools offered for files of these kinds, with ids good for
 * `holdId` alone: those that take them all, and, of several kinds, those
 * that take the files of each kind alone. Only the tools' rows: what is
 * done to a file itself (Open, Reveal) is the launcher's own. What the run
 * that made them offers next (`first`) comes before the rest.
 */
export function rowsForFiles(
  holdId: string,
  kinds: readonly FileKind[],
  facts: readonly HeldFacts[],
  deps: FileRowsDeps,
  first: readonly NextStep[] = [],
): HeldRow[] {
  const kind = commonKind(kinds);
  // Each file's name, as a tool that reads documents takes only those it
  // can read; one whose facts aren't known yet has none.
  const names = kinds.map((_, at) => facts[at]?.name ?? '');
  // Of several kinds, what can be done to those of each kind alone.
  const byKind =
    kind === 'file'
      ? kindCounts(kinds)
          .filter(([one]) => one !== 'file')
          .map(([one, many]) => ({
            kind: one,
            count: many,
            tools: deps.toolsFor(
              Array<FileKind>(many).fill(one),
              names.filter((_, at) => kinds[at] === one),
            ),
          }))
      : [];
  const rows = heldRows({
    holdId,
    kind,
    count: kinds.length,
    tools: deps.toolsFor([...kinds], names),
    launchOf: (toolId) => deps.launchOf?.(toolId),
    used: deps.usedFor?.(kind),
    last: deps.lastFor?.(kind),
    first,
    detailOf: (toolId) => deps.detailOf?.(toolId),
    missingToolkit: (toolId, names) =>
      deps.missingToolkit?.(toolId, names) ?? null,
    ...(deps.cantRun && { cantRun: deps.cantRun }),
    facts,
    byKind,
  });
  // What the person pinned for this kind first, and what they hid left out;
  // then what the files need before anything else, above all.
  const pinned = pinRows(
    rows,
    kind === 'file' ? [] : (deps.pinnedFor?.(kind) ?? []),
    deps.hiddenActions?.() ?? new Set(),
  );
  return [...leadRows(pinned, facts, (toolId) => deps.launchOf?.(toolId))];
}
