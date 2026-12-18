// SPDX-License-Identifier: GPL-3.0-or-later
// The rows offered for held files, and their order: one row for a tool the
// file is enough for, one a choice for a tool that offers a few, and one
// that opens each tool that must be seen first. Worked out once each time
// what is held changes, from the tools' launch.ts, and never reordered
// after. No Electron, Node or React imports, so main and the unit tests
// load it.
import type { FileKind } from '../fileKinds';
import type { CantRun } from './cantRun';
import type { ToolInfo } from './fileTools';
import {
  countOf,
  type HeldFacts,
  heldKindOf,
  type HeldRow,
  heldRefused,
  heldRowId,
} from './held';
import { type Launch, type NextStep, runs, sameStep } from './launch';

/** The most rows offered for tools before anything is typed: the rest are
 *  found by typing. */
export const MAX_ROWS = 12;

/** The most choices of one tool before anything is typed, besides the
 *  one it leads with (see Launch.lead). */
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
  // No tool of its own yet: those that take any file follow, by name.
  document: [],
  file: [],
};

/** Tools never run on ↵, whatever their launch says: one changes the
 *  files themselves (Batch Rename), others need a password or a signature
 *  the person gives on the page. */
export const NEVER_RUN: readonly string[] = [
  'batch-rename',
  'add-password',
  'remove-password',
  'sign-pdf',
];

/**
 * Whether ↵ runs a tool's row for these files, rather than opening the
 * tool: it runs as it is or with a choice, isn't one never run, and has
 * the values only the file can tell (one Extract Audio track), as far as
 * is known yet.
 */
export function runsFor(
  toolId: string,
  launch: Launch,
  facts: readonly HeldFacts[],
): boolean {
  if (!runs(launch.kind) || NEVER_RUN.includes(toolId)) return false;
  if (!launch.defaultsFor) return true;
  return facts.length === 1 && launch.defaultsFor(facts[0]) !== null;
}

/**
 * Whether ↵ runs a row for a setting typed, rather than opening its tool:
 * an editor runs with what was typed for it (a part to keep), but never
 * with nothing typed (Video to GIF), and what only the file can tell must
 * be known, as for any row.
 */
export function typedRunsFor(
  toolId: string,
  launch: Launch | undefined,
  values: Readonly<Record<string, unknown>>,
  facts: readonly HeldFacts[],
): boolean {
  if (!launch || NEVER_RUN.includes(toolId)) return false;
  if (launch.kind === 'combine') return false;
  if (launch.kind === 'editor' && Object.keys(values).length === 0) {
    return false;
  }
  if (!launch.defaultsFor) return true;
  return facts.length === 1 && launch.defaultsFor(facts[0]) !== null;
}

/** Tools that take any file but are seldom what is done to one of a kind
 *  (renaming): offered after every other, so they have a row when there
 *  is room, and are found by typing when there isn't. */
const ANY_KIND_LAST: readonly string[] = ['batch-rename'];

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
  /** What the run that made the files offers next (see Launch.next):
   *  before anything else, in this order. */
  first?: readonly NextStep[];
  /** What is known of each file so far: at least its name. */
  facts?: readonly HeldFacts[];
  /** What a tool's row says it will do: "quality 80". */
  detailOf?: (toolId: string) => string | undefined;
  /** The toolkit a tool needs that isn't installed, by name ("Media"), or
   *  null: for a run on the files called `names`, as an engine may need
   *  none. */
  missingToolkit?: (toolId: string, names?: readonly string[]) => string | null;
  /** Why this Mac can't run a tool now, or null (cantRun.ts). */
  cantRun?: (toolId: string) => CantRun | null;
  /** Of several kinds, what is offered for those of each kind alone. */
  byKind?: readonly KindGroup[];
}

/** A row being built, with what decides whether it is shown before typing. */
interface Draft {
  row: HeldRow;
  /** 1: each tool's first row, and the choice it leads with; 2: second
   *  choices; 3: a choice tool's row that opens it; never: only once
   *  something is typed. */
  phase: 1 | 2 | 3 | 'typed';
}

/** The tools in the order they are offered: those the run that made the
 *  files offers next, then the one used last for this kind, then Merge
 *  for several files, then what was used most for this kind, then the
 *  order set for it, then by name. */
export function orderTools(
  tools: readonly ToolInfo[],
  { kind, count, launchOf, used = {}, last, first = [] }: HeldRowsInput,
): ToolInfo[] {
  const offered = (id: string) => {
    const at = first.findIndex(({ toolId }) => toolId === id);
    return at === -1 ? first.length : at;
  };
  const order = KIND_ORDER[kind];
  const place = (id: string) => {
    if (ANY_KIND_LAST.includes(id)) return order.length + 1;
    const at = order.indexOf(id);
    return at === -1 ? order.length : at;
  };
  const lastTool = last?.split(':')[0];
  const joins = (id: string) => count > 1 && launchOf(id)?.kind === 'combine';
  return [...tools].sort(
    (a, b) =>
      offered(a.id) - offered(b.id) ||
      Number(b.id === lastTool) - Number(a.id === lastTool) ||
      Number(joins(b.id)) - Number(joins(a.id)) ||
      (used[b.id] ?? 0) - (used[a.id] ?? 0) ||
      place(a.id) - place(b.id) ||
      a.name.localeCompare(b.name),
  );
}

/** What is offered for the files of one kind, when several kinds are held:
 *  how many there are, and the ready tools that take them all. */
export interface KindGroup {
  kind: FileKind;
  count: number;
  tools: readonly ToolInfo[];
}

/** "the 3 videos", "the image": the files of one kind, of those held. */
export function theFiles(count: number, kind: FileKind): string {
  return count === 1
    ? `the ${countOf(1, kind).slice(2)}`
    : `the ${countOf(count, kind)}`;
}

/** A word naming the kind of file, at the end of an action: "Mute Video". */
const KIND_WORD = /\s+(Videos?|Audio|Images?|PDFs?|Documents?|Files?)$/;

/** An action without the word naming the files it is for ("Mute Video" for
 *  videos is "Mute"), but with one naming what it makes of other files
 *  ("Make PDF" for images). */
function withoutKind(title: string, files: string): string {
  const word = KIND_WORD.exec(title)?.[1];
  if (!word) return title;
  const kind = word.replace(/s$/, '').toLowerCase();
  return files.toLowerCase().includes(kind)
    ? title.replace(KIND_WORD, '')
    : title;
}

/**
 * A row's title for the files of one kind: an action as its page says it
 * ("Compress", "Mute Video", "Remove Metadata") with those files after its
 * verb ("Compress the 3 videos", "Remove Metadata from the 2 images"); a
 * choice's title with them after its verb ("Convert the 3 videos to MP4",
 * "Rotate the 2 images 90° Right"); one that makes another kind of file
 * keeps it ("Make PDF from the 2 images").
 */
export function kindTitle(
  title: string,
  files: string,
  { choice = false }: { choice?: boolean } = {},
): string {
  const words = withoutKind(title, files).split(' ');
  // A verb with its particle stays together: Clean Up, Speed Up.
  const verb = /^(Up|Down|In|Out)$/.test(words[1] ?? '') ? 2 : 1;
  const rest = words.slice(verb).join(' ');
  const head = words.slice(0, verb).join(' ');
  if (choice || !rest) return [head, files, rest].filter(Boolean).join(' ');
  return `${head} ${rest} from ${files}`;
}

/** Where the rows for one set of files go, and how they are named. */
interface Scope {
  kind: FileKind;
  count: number;
  /** Of several kinds, the kind these rows are for, in their ids. */
  only?: FileKind;
  facts: readonly HeldFacts[];
}

/**
 * The rows for the tools that take what is held, in their sections (Do
 * Now for those that run, Open to Adjust for those that open) and in the
 * tools' order. Of several kinds, those that take every kind come first,
 * then, for each kind, those that run on the files of that kind alone
 * ("Compress the 3 videos"). Before anything is typed, at most MAX_ROWS are
 * shown: each tool's first, then second choices, then the rows that open a
 * choice tool, while there is room; the rest are marked `typed`, to be
 * found by typing.
 */
export function heldRows(input: HeldRowsInput): HeldRow[] {
  const {
    holdId,
    launchOf,
    detailOf,
    facts = [],
    used = {},
    last,
    first = [],
  } = input;
  const drafts: Draft[] = [];

  const draft = (tools: readonly ToolInfo[], scope: Scope) => {
    const { count, only } = scope;
    const suffix = only ? `@${only}` : '';
    const files = only && theFiles(count, only);
    for (const tool of orderTools(tools, {
      ...input,
      kind: scope.kind,
      count,
    })) {
      const launch = launchOf(tool.id) ?? opens(tool.name);
      // Joining needs two at least.
      if (launch.kind === 'combine' && count < 2) continue;
      // Of one kind among several, only what runs on them all, or joins.
      if (only && (tool.oneFile || launch.kind === 'editor')) continue;
      const detail = detailOf?.(tool.id);
      // Its own page asks for the toolkit, and installs it: there it opens.
      const toolkit = input.missingToolkit?.(
        tool.id,
        input.facts?.map((one) => one.name),
      );
      // ↵ runs it, unless it must be opened, here or for this file.
      const does: HeldRow['does'] =
        !toolkit && runsFor(tool.id, launch, scope.facts) ? 'run' : 'open';
      const base = {
        toolId: tool.id,
        does,
        ...(detail && { detail }),
        ...(toolkit && {
          blocked: {
            reason: `Needs the ${toolkit} toolkit`,
            fix: 'install-toolkit' as const,
          },
        }),
      };
      const titled = (title: string, choice = false) =>
        files ? kindTitle(title, files, { choice }) : title;
      if (launch.kind === 'choice') {
        // One its name shows would change nothing isn't offered at all. The
        // one offered next for what a run made, then the one done last,
        // then those used most, take the first places.
        const next = (id: string) =>
          first.some((step) => sameStep(step, { toolId: tool.id, choice: id }));
        const learnt = (id: string) =>
          last === `${tool.id}:${id}`
            ? Infinity
            : (used[`${tool.id}:${id}`] ?? 0);
        const useful = (launch.choices ?? [])
          .filter(
            (choice) =>
              !choice.pointless || !problemOf(choice.pointless, scope.facts),
          )
          .map((choice, place) => ({ choice, place }))
          .sort(
            (a, b) =>
              Number(next(b.choice.id)) - Number(next(a.choice.id)) ||
              learnt(b.choice.id) - learnt(a.choice.id) ||
              a.place - b.place,
          )
          .map(({ choice }) => choice);
        useful.forEach((choice, index) => {
          drafts.push({
            row: {
              ...base,
              id: heldRowId(holdId, `${tool.id}:${choice.id}${suffix}`),
              choice: choice.id,
              title: titled(choice.title, true),
              section: 'now',
            },
            // The one it leads with is offered with its first, as each
            // tool's first is, so what was done last never hides it.
            phase:
              index === 0 || choice.id === launch.lead
                ? 1
                : index < MAX_CHOICES
                  ? 2
                  : 'typed',
          });
        });
        // Its other settings, on its page: for all the files only.
        if (!only) {
          drafts.push({
            row: {
              ...base,
              does: 'open',
              id: heldRowId(holdId, tool.id),
              title: `${tool.name}…`,
              section: 'adjust',
            },
            phase: 3,
          });
        }
        continue;
      }
      const runsAsIs = launch.kind === 'instant';
      drafts.push({
        row: {
          ...base,
          does: runsAsIs ? base.does : 'open',
          id: heldRowId(holdId, `${tool.id}${suffix}`),
          title: files ? titled(launch.action) : tool.name,
          section: runsAsIs ? 'now' : 'adjust',
        },
        phase: 1,
      });
    }
  };

  draft(input.tools, { kind: input.kind, count: input.count, facts });
  for (const group of input.byKind ?? []) {
    draft(group.tools, {
      kind: group.kind,
      count: group.count,
      only: group.kind,
      facts: facts.filter(({ kind }) => kind === group.kind),
    });
  }

  // What is shown before typing, by phase, while there is room.
  const shown = new Set<Draft>();
  for (const phase of [1, 2, 3] as const) {
    for (const one of drafts) {
      if (one.phase === phase && shown.size < MAX_ROWS) shown.add(one);
    }
  }
  const rows = drafts.map((one) => {
    const { row } = one;
    const key = row.choice ? `${row.toolId}:${row.choice}` : row.toolId;
    // What was done last is selected, if it is offered as it was, for
    // all the files.
    const marked =
      last !== undefined && key === last && !heldKindOf(row.id)
        ? { ...row, last: true as const }
        : row;
    return shown.has(one) ? marked : { ...marked, typed: true as const };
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
  const ordered = [...inOrder('now'), ...inOrder('adjust')];
  // What this Mac can't run stays where its tool's order puts it.
  return input.cantRun
    ? macDim(ordered, facts, launchOf, input.cantRun)
    : ordered;
}

/**
 * The rows as they are, each of a tool this Mac can't run now dimmed in
 * place with why (`cantRun`), and ↵ opening its tool, whose page says
 * what to do; one dimmed so before that can run now is as it would have
 * been. Never moved or taken away. A row dimmed for another reason (a
 * toolkit to install, the file, a password) keeps that, as it is said
 * first; rows for settings typed are made afresh as they are typed.
 */
export function macDim(
  rows: readonly HeldRow[],
  facts: readonly HeldFacts[],
  launchOf: (toolId: string) => Launch | undefined,
  cantRun: (toolId: string) => CantRun | null,
): HeldRow[] {
  // Asked once a tool, however many rows it has.
  const asked = new Map<string, CantRun | null>();
  const whyNot = (toolId: string) => {
    if (!asked.has(toolId)) asked.set(toolId, cantRun(toolId));
    return asked.get(toolId) ?? null;
  };
  return rows.map((row) => {
    if (!row.toolId || row.setting) return row;
    if (row.blocked && !row.blocked.mac) return row;
    const why = whyNot(row.toolId);
    if (why) {
      const { blocked } = row;
      if (blocked?.reason === why.words && blocked.short === why.short) {
        return row;
      }
      return {
        ...row,
        does: 'open',
        blocked: {
          reason: why.words,
          fix: 'open',
          mac: true,
          short: why.short,
        },
      };
    }
    if (!row.blocked) return row;
    // It can run now: ↵ does what it would have, unless the files say
    // otherwise.
    const rest: HeldRow = { ...row };
    delete rest.blocked;
    const launch = launchOf(row.toolId);
    const kind = heldKindOf(row.id);
    const these = kind ? facts.filter((one) => one.kind === kind) : facts;
    const does: HeldRow['does'] =
      row.section === 'now' && launch && runsFor(row.toolId, launch, these)
        ? 'run'
        : 'open';
    return dimRows([{ ...rest, does }], facts, launchOf)[0];
  });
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
    if (!problem) continue;
    // Several refused alike are spoken of together, not by the first.
    return check === choice?.refuses && choice.refusedAll && facts.length > 1
      ? choice.refusedAll(facts.length)
      : problem;
  }
  return null;
}

/**
 * The rows as they are, each dimmed with its reason once what is learnt of
 * the files shows it can't help: never moved or taken away, as the person
 * may be about to press ↵ on one. A row blocked for another reason (a
 * toolkit to install) keeps that. Once the files refuse some of a tool's
 * choices (a scan's Word and Markdown) while others are left (a scan's
 * PDF/A), all its choices are shown, not kept for typing: those refused
 * say why where they are looked for, and those left are what the tool
 * can still do. They are shown in their place, among their tool's
 * rows, so rows of other tools below them move down; none change order.
 */
export function dimRows(
  rows: readonly HeldRow[],
  facts: readonly HeldFacts[],
  launchOf: (toolId: string) => Launch | undefined,
): HeldRow[] {
  const dimmed = dimEach(rows, facts, launchOf);
  // A tool's choices for the files of one kind go together. Only what a
  // choice itself refuses counts: one that would change nothing (already
  // that size) is left out as rows are made, and a tool refused whole (a
  // video with no sound) has nothing left to show.
  const group = (row: HeldRow) =>
    `${row.toolId ?? ''}\n${heldKindOf(row.id) ?? ''}`;
  const refused = new Set<string>();
  const left = new Set<string>();
  for (const row of dimmed) {
    if (!row.toolId || !row.choice || row.setting) continue;
    if (!row.blocked) {
      left.add(group(row));
      continue;
    }
    if (!heldRefused(row)) continue;
    const launch = launchOf(row.toolId);
    const check = launch?.choices?.find(({ id }) => id === row.choice)?.refuses;
    const kind = heldKindOf(row.id);
    const these = kind ? facts.filter((one) => one.kind === kind) : facts;
    if (!check || !problemOf(check, these)) continue;
    if (launch.refuses && problemOf(launch.refuses, these)) continue;
    refused.add(group(row));
  }
  const refusing = new Set([...refused].filter((one) => left.has(one)));
  if (refusing.size === 0) return dimmed;
  return dimmed.map((row) => {
    if (!row.typed || !row.choice || row.setting) return row;
    if (!refusing.has(group(row))) return row;
    const { typed: _typed, ...rest } = row;
    return rest;
  });
}

/** Each row dimmed on its own, as dimRows has it. */
function dimEach(
  rows: readonly HeldRow[],
  facts: readonly HeldFacts[],
  launchOf: (toolId: string) => Launch | undefined,
): HeldRow[] {
  return rows.map((row) => {
    if (row.blocked) return row;
    // A row for the files of one kind is about those alone.
    const kind = heldKindOf(row.id);
    const these = kind ? facts.filter((one) => one.kind === kind) : facts;
    const problem = rowProblem(row, these, launchOf);
    // Refused, it isn't what is selected to begin with, even if it was done
    // last: the page may have selected it before the files were looked at.
    if (problem) {
      const { last: _last, ...rest } = row;
      return { ...rest, blocked: { reason: problem } };
    }
    const launch = row.toolId ? launchOf(row.toolId) : undefined;
    // A row that would run, but can't until the tool's page is given
    // something (a locked PDF's password), is dimmed, and ↵ opens it.
    const asks =
      row.section === 'now' &&
      launch?.needsPage &&
      problemOf(launch.needsPage, these);
    if (asks) {
      return { ...row, does: 'open', blocked: { reason: asks, fix: 'open' } };
    }
    // What the file tells may let ↵ run what had to open (one sound track
    // to extract): said in place, as the row stays where it is.
    if (row.section !== 'now' || !row.toolId || !launch?.defaultsFor) {
      return row;
    }
    const does = runsFor(row.toolId, launch, these) ? 'run' : 'open';
    return does === row.does ? row : { ...row, does };
  });
}

/** Whether a row is of a tool the files it is for need before anything
 *  else (see Launch.firstFor), and can be done. */
function leads(
  row: HeldRow,
  facts: readonly HeldFacts[],
  launchOf: (toolId: string) => Launch | undefined,
): boolean {
  const check = row.toolId && launchOf(row.toolId)?.firstFor;
  if (!check || row.blocked || row.setting) return false;
  const kind = heldKindOf(row.id);
  const these = kind ? facts.filter((one) => one.kind === kind) : facts;
  return these.length > 0 && these.every(check);
}

/**
 * The id of the row to select to begin with, when it isn't what was done
 * last: the first one all the files held need before anything else (a
 * scan's Extract Text), shown before typing, as leadRows puts it first.
 * Until it is done nothing else can help, but what was done last stays
 * marked, as ⌘R still repeats it. Undefined when no row leads so, or one
 * leads only for the files of one kind among several, whose row done last
 * still helps the rest.
 */
export function startRow(
  rows: readonly HeldRow[],
  facts: readonly HeldFacts[],
  launchOf: (toolId: string) => Launch | undefined,
): string | undefined {
  return rows.find(
    (row) =>
      !row.typed && heldKindOf(row.id) === null && leads(row, facts, launchOf),
  )?.id;
}

/**
 * The rows with those of a tool the files need before anything else (see
 * Launch.firstFor: Extract Text for a scan) moved to the top of their
 * section, and shown before anything is typed; the rest keep their order.
 * A row for the files of one kind asks it of those alone, and one that
 * can't be done isn't moved. The same array when nothing changes.
 *
 * The one move made to rows already shown: what tells it (a scan) is
 * learnt only after they are, and until it is done nothing else offered
 * for the files can help.
 */
export function leadRows(
  rows: readonly HeldRow[],
  facts: readonly HeldFacts[],
  launchOf: (toolId: string) => Launch | undefined,
): readonly HeldRow[] {
  const leading = rows.filter((row) => leads(row, facts, launchOf));
  if (leading.length === 0) return rows;
  const shown = (row: HeldRow): HeldRow => {
    if (!row.typed) return row;
    const { typed: _typed, ...rest } = row;
    return rest;
  };
  const placed = new Set<HeldRow['section']>();
  const out: HeldRow[] = [];
  for (const row of rows) {
    if (!placed.has(row.section)) {
      placed.add(row.section);
      out.push(
        ...leading.filter(({ section }) => section === row.section).map(shown),
      );
    }
    if (!leading.includes(row)) out.push(row);
  }
  return out.every((row, at) => row === rows[at]) ? rows : out;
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
 * row. A row shown dimmed says why, except that one with a fix opens its
 * tool, whose page puts it right (installs a toolkit, takes a password).
 * ⌘↵ otherwise always opens, so the person can adjust first; but a row
 * refused for the files (a scan's Word) has nothing to adjust, so it too
 * only says why.
 */
export function heldStep(
  row: HeldRow,
  action: 'do' | 'adjust' | 'quick-run',
): HeldStep {
  if (row.file) return { step: 'file' };
  if (row.blocked?.fix) return { step: 'open' };
  if (row.blocked) return { step: 'say', note: row.blocked.reason };
  if (action === 'adjust') return { step: 'open' };
  if (action === 'quick-run') return { step: 'run' };
  return row.does === 'run' ? { step: 'run' } : { step: 'open' };
}

/** A run ⌘K offers for a file that isn't held: a tool as it is, or its
 *  first choice that would do something. */
export interface QuickAction {
  toolId: string;
  choice?: string;
  title: string;
}

/**
 * What ⌘K offers to run at once on a file found by a search, or on one
 * Offlane made: each tool that runs on several files at once, as it is
 * (Compress Video) or with its first choice that changes something
 * (Convert to MP3). Tools with an editor on their page open instead.
 */
export function quickActions(
  tools: readonly ToolInfo[],
  launchOf: (toolId: string) => Launch | undefined,
  facts: readonly HeldFacts[],
  cantRun?: (toolId: string) => CantRun | null,
): QuickAction[] {
  return tools.flatMap((tool): QuickAction[] => {
    const launch = launchOf(tool.id);
    if (!launch || tool.oneFile) return [];
    // What this Mac can't run now isn't offered to run at once.
    if (cantRun?.(tool.id)) return [];
    if (launch.refuses && problemOf(launch.refuses, facts)) return [];
    // What has to be given on its page first can't be run from here.
    if (launch.needsPage && problemOf(launch.needsPage, facts)) return [];
    if (launch.kind === 'instant')
      return [{ toolId: tool.id, title: tool.name }];
    if (launch.kind !== 'choice') return [];
    const choice = launch.choices?.find(
      ({ pointless, refuses }) =>
        !(pointless && problemOf(pointless, facts)) &&
        !(refuses && problemOf(refuses, facts)),
    );
    return choice
      ? [{ toolId: tool.id, choice: choice.id, title: choice.title }]
      : [];
  });
}
