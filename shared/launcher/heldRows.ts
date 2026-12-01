// SPDX-License-Identifier: GPL-3.0-or-later
// The rows offered for held files, and their order: one row for a tool the
// file is enough for, one a choice for a tool that offers a few, and one
// that opens each tool that must be seen first. Worked out once each time
// what is held changes, from the tools' launch.ts, and never reordered
// after. No Electron, Node or React imports, so main and the unit tests
// load it.
import type { FileKind } from '../fileKinds';
import type { ToolInfo } from './fileTools';
import { type HeldRow, heldRowId } from './held';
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
  /** How much each tool was used for files of this kind, by id. */
  used?: Readonly<Record<string, number>>;
  /** What a tool's row says it will do: "quality 80". */
  detailOf?: (toolId: string) => string | undefined;
}

/** A row being built, with what decides whether it is shown before typing. */
interface Draft {
  row: HeldRow;
  /** 1: each tool's first row; 2: second choices; 3: a choice tool's row
   *  that opens it; never: only once something is typed. */
  phase: 1 | 2 | 3 | 'typed';
}

/** The tools in the order they are offered: Merge first for several
 *  files, then what was used most for this kind, then the order set for
 *  it, then by name. */
export function orderTools(
  tools: readonly ToolInfo[],
  { kind, count, launchOf, used = {} }: HeldRowsInput,
): ToolInfo[] {
  const order = KIND_ORDER[kind];
  const place = (id: string) => {
    const at = order.indexOf(id);
    return at === -1 ? order.length : at;
  };
  const joins = (id: string) => count > 1 && launchOf(id)?.kind === 'combine';
  return [...tools].sort(
    (a, b) =>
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
  const { holdId, count, launchOf, detailOf } = input;
  const drafts: Draft[] = [];
  for (const tool of orderTools(input.tools, input)) {
    const launch = launchOf(tool.id) ?? opens(tool.name);
    // Joining needs two at least.
    if (launch.kind === 'combine' && count < 2) continue;
    const detail = detailOf?.(tool.id);
    const base = {
      toolId: tool.id,
      does: 'open' as const,
      ...(detail && { detail }),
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
      (launch.choices ?? []).forEach((choice, index) => {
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
  const rows = drafts.map(({ row }, at) =>
    shown.has(drafts[at]) ? row : { ...row, typed: true as const },
  );
  // Do Now first; within a section, in the tools' order.
  return [
    ...rows.filter((row) => row.section === 'now'),
    ...rows.filter((row) => row.section === 'adjust'),
  ];
}
