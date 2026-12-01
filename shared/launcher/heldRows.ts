// SPDX-License-Identifier: GPL-3.0-or-later
// The rows offered for held files, and their order: one row for a tool the
// file is enough for, one a choice for a tool that offers a few, and one
// that opens each tool that must be seen first. Worked out once each time
// what is held changes, from the tools' launch.ts, and never reordered
// after. No Electron, Node or React imports, so main and the unit tests
// load it.
import type { FileKind } from '../fileKinds';
import type { ToolInfo } from './fileTools';
import { type HeldFacts, type HeldRow, heldRowId } from './held';
import type { Launch } from './launch';

/** The most rows offered for tools before anything is typed: the rest are
 *  found by typing. */
export const MAX_ROWS = 12;

/** The most choices of one tool before anything is typed. */
export const MAX_CHOICES = 2;

/** The order tools are offered in for a kind of file, before use has
 *  taught the launcher another; those not named follow, by name. */
export const KIND_ORDER: Readonly<Record<FileKind, readonly string[]>> = {
  video: [
    'compress-video',
    'convert-video',
    'trim-video',
    'video-to-gif',
    'extract-audio',
    'mute-video',
    'resize-video',
    'change-aspect-ratio',
    'crop-video',
    'change-speed',
    'rotate-video',
    'merge-videos',
  ],
  audio: ['convert-audio', 'trim-audio', 'clean-up-audio'],
  image: [
    'compress-images',
    'convert-images',
    'resize-images',
    'remove-background',
    'extract-text',
    'images-to-pdf',
    'rotate-images',
    'remove-metadata',
  ],
  pdf: [
    'compress-pdf',
    'merge-pdfs',
    'extract-pages',
    'split-pdf',
    'pdf-to-images',
    'extract-text',
    'sign-pdf',
    'add-password',
    'remove-password',
    'organize-pdf',
  ],
  file: [],
};

/** A tool without a launch.ts opens, as an editor does. */
const opens = (name: string): Launch => ({ kind: 'editor', action: name });

export interface HeldRowsInput {
  /** The hold the rows are for: their ids are good for it alone. */
  holdId: string;
  /** The kind the files all are; "file" for a mixture. */
  kind: FileKind;
  count: number;
  /** The ready tools that take all of them. */
  tools: readonly ToolInfo[];
  /** Each tool's launch, by id; none for a tool without one. */
  launchOf: (toolId: string) => Launch | undefined;
  /** How much each tool, and each of its choices ("convert-audio:wav"),
   *  was used for files of this kind. */
  used?: Readonly<Record<string, number>>;
  /** What was done last to a file of this kind, the same way. */
  last?: string;
  /** What is known of each file so far: at least its name. */
  facts?: readonly HeldFacts[];
  /** What a tool's row says it will do: "quality 80". */
  detailOf?: (toolId: string) => string | undefined;
  /** The toolkit a tool needs that isn't installed, by name ("Media"), or
   *  null. */
  missingToolkit?: (toolId: string) => string | null;
}

/** A row being built, with what decides whether it is shown before typing. */
interface Draft {
  row: HeldRow;
  /** 1: each tool's first row; 2: second choices; 3: a choice tool's row
   *  that opens it; never: only once something is typed. */
  phase: 1 | 2 | 3 | 'typed';
}

/** The tools in the order they are offered: the one used last for this
 *  kind, then Merge for several files, then what was used most for this
 *  kind, then the order set for it, then by name. */
export function orderTools(
  tools: readonly ToolInfo[],
  { kind, count, launchOf, used = {}, last }: HeldRowsInput,
): ToolInfo[] {
  const order = KIND_ORDER[kind];
  const place = (id: string) => {
    const at = order.indexOf(id);
    return at === -1 ? order.length : at;
  };
  const lastTool = last?.split(':')[0];
  const joins = (id: string) => count > 1 && launchOf(id)?.kind === 'combine';
  return [...tools].sort(
    (a, b) =>
      Number(b.id === lastTool) - Number(a.id === lastTool) ||
      Number(joins(b.id)) - Number(joins(a.id)) ||
      (used[b.id] ?? 0) - (used[a.id] ?? 0) ||
      place(a.id) - place(b.id) ||
      a.name.localeCompare(b.name),
  );
}

/**
 * The rows for the tools that take what is held, in their sections (Do
 * Now for those that run, Open to Adjust for those that open) and in the
 * tools' order. Before anything is typed, at most MAX_ROWS are shown: each
 * tool's first, then second choices, then the rows that open a choice
 * tool, while there is room; the rest are marked `typed`, to be found by
 * typing. Until running is ready, every row opens its tool.
 */
export function heldRows(input: HeldRowsInput): HeldRow[] {
  const {
    holdId,
    count,
    launchOf,
    detailOf,
    facts = [],
    used = {},
    last,
  } = input;
  const drafts: Draft[] = [];
  for (const tool of orderTools(input.tools, input)) {
    const launch = launchOf(tool.id) ?? opens(tool.name);
    // Joining needs two at least.
    if (launch.kind === 'combine' && count < 2) continue;
    const detail = detailOf?.(tool.id);
    // Its own page asks for the toolkit, and installs it: there it opens.
    const toolkit = input.missingToolkit?.(tool.id);
    const base = {
      toolId: tool.id,
      does: 'open' as const,
      ...(detail && { detail }),
      ...(toolkit && {
        blocked: {
          reason: `Needs the ${toolkit} toolkit`,
          fix: 'install-toolkit' as const,
        },
      }),
    };
    if (launch.kind === 'instant') {
      drafts.push({
        row: {
          ...base,
          id: heldRowId(holdId, tool.id),
          title: tool.name,
          section: 'now',
        },
        phase: 1,
      });
      continue;
    }
    if (launch.kind === 'choice') {
      // One its name shows would change nothing isn't offered at all. The
      // one done last, then those used most, take the first places.
      const learnt = (id: string) =>
        last === `${tool.id}:${id}`
          ? Infinity
          : (used[`${tool.id}:${id}`] ?? 0);
      const useful = (launch.choices ?? [])
        .filter(
          (choice) => !choice.pointless || !problemOf(choice.pointless, facts),
        )
        .map((choice, place) => ({ choice, place }))
        .sort(
          (a, b) =>
            learnt(b.choice.id) - learnt(a.choice.id) || a.place - b.place,
        )
        .map(({ choice }) => choice);
      useful.forEach((choice, index) => {
        drafts.push({
          row: {
            ...base,
            id: heldRowId(holdId, `${tool.id}:${choice.id}`),
            choice: choice.id,
            title: choice.title,
            section: 'now',
          },
          phase: index === 0 ? 1 : index < MAX_CHOICES ? 2 : 'typed',
        });
      });
      drafts.push({
        row: {
          ...base,
          id: heldRowId(holdId, tool.id),
          title: `${tool.name}…`,
          section: 'adjust',
        },
        phase: 3,
      });
      continue;
    }
    drafts.push({
      row: {
        ...base,
        id: heldRowId(holdId, tool.id),
        title: tool.name,
        section: 'adjust',
      },
      phase: 1,
    });
  }
  // What is shown before typing, by phase, while there is room.
  const shown = new Set<Draft>();
  for (const phase of [1, 2, 3] as const) {
    for (const draft of drafts) {
      if (draft.phase === phase && shown.size < MAX_ROWS) shown.add(draft);
    }
  }
  const rows = drafts.map(({ row }, at) => {
    const key = row.choice ? `${row.toolId}:${row.choice}` : row.toolId;
    // What was done last is selected, if it is offered as it was.
    const marked =
      last !== undefined && key === last
        ? { ...row, last: true as const }
        : row;
    return shown.has(drafts[at]) ? marked : { ...marked, typed: true as const };
  });
  // Do Now first; within a section, in the tools' order, those that can't
  // be done after the others.
  const inOrder = (section: HeldRow['section']) => {
    const these = dimRows(
      rows.filter((row) => row.section === section),
      facts,
      launchOf,
    );
    return [
      ...these.filter((row) => !row.blocked),
      ...these.filter((row) => row.blocked),
    ];
  };
  return [...inOrder('now'), ...inOrder('adjust')];
}

/** What one check says of these files: its reason, if it says so of every
 *  one of them, else null. */
function problemOf(
  check: (facts: HeldFacts) => string | null,
  facts: readonly HeldFacts[],
): string | null {
  if (facts.length === 0) return null;
  const reasons = facts.map(check);
  return reasons.every((reason) => reason !== null) ? reasons[0] : null;
}

/** Why a tool's row can't help with these files ("This video has no sound",
 *  "Already MP3"), from what is known of them; null when it can, or when
 *  that isn't known yet. */
export function rowProblem(
  row: HeldRow,
  facts: readonly HeldFacts[],
  launchOf: (toolId: string) => Launch | undefined,
): string | null {
  const launch = row.toolId ? launchOf(row.toolId) : undefined;
  if (!launch) return null;
  const choice = row.choice
    ? launch.choices?.find(({ id }) => id === row.choice)
    : undefined;
  for (const check of [launch.refuses, choice?.refuses, choice?.pointless]) {
    const problem = check && problemOf(check, facts);
    if (problem) return problem;
  }
  return null;
}

/**
 * The rows as they are, each dimmed with its reason once what is learnt of
 * the files shows it can't help: never moved or taken away, as the person
 * may be about to press ↵ on one. A row blocked for another reason (a
 * toolkit to install) keeps that.
 */
export function dimRows(
  rows: readonly HeldRow[],
  facts: readonly HeldFacts[],
  launchOf: (toolId: string) => Launch | undefined,
): HeldRow[] {
  return rows.map((row) => {
    if (row.blocked) return row;
    const problem = rowProblem(row, facts, launchOf);
    return problem ? { ...row, blocked: { reason: problem } } : row;
  });
}

/** What is known of a file before it is looked at: its name. */
export const namedFacts = (name: string, kind: FileKind): HeldFacts => ({
  name,
  ext: /\.([^./]+)$/.exec(name)?.[1]?.toLowerCase() ?? '',
  kind,
  count: 1,
});

/** What pressing a key on a held row comes to: its File action, opening its
 *  tool, running it, or only saying why it can't be done. */
export type HeldStep =
  | { step: 'file' }
  | { step: 'open' }
  | { step: 'run' }
  | { step: 'say'; note: string };

/**
 * What ↵ (`do`), ⌘↵ (`adjust`) or a quick run from ⌘K does with a held
 * row. A row shown dimmed says why, except that one needing a toolkit opens
 * its tool, whose page installs it, and ⌘↵ may open any. ⌘↵ always opens,
 * so the person can adjust first.
 */
export function heldStep(
  row: HeldRow,
  action: 'do' | 'adjust' | 'quick-run',
): HeldStep {
  if (row.file) return { step: 'file' };
  if (row.blocked?.fix === 'install-toolkit') return { step: 'open' };
  if (action === 'adjust') return { step: 'open' };
  if (row.blocked) return { step: 'say', note: row.blocked.reason };
  if (action === 'quick-run') return { step: 'run' };
  return row.does === 'run' ? { step: 'run' } : { step: 'open' };
}
