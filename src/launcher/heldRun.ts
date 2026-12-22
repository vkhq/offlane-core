// SPDX-License-Identifier: GPL-3.0-or-later
// What a row offered for held files does when the page names it: runs its
// tool on the files, opens the tool with them and the values a run would
// use, or does what a File row says. The files and the values are main's
// own; the page names only the row, by an id good for this hold alone. No
// Electron import, so unit tests can load it: what needs Electron is
// passed in.
import path from 'node:path';

import type { FileKind } from '../../shared/fileKinds';
import {
  type FileRowsDeps,
  rowsForFiles,
} from '../../shared/launcher/fileRows';
import type { ToolInfo } from '../../shared/launcher/fileTools';
import {
  type Confirm,
  heavyQuestion,
  isHeavy,
} from '../../shared/launcher/confirm';
import {
  countOf,
  displayName,
  type HeldFacts,
  type HeldFileAction,
  heldFilesOf,
  type HeldRow,
  type HeldSaveInput,
  isPackage,
  selectionLabel,
} from '../../shared/launcher/held';
import {
  heldStep,
  kindTitle,
  namedFacts,
} from '../../shared/launcher/heldRows';
import type { Launch, Values } from '../../shared/launcher/launch';
import { toolFirstStep } from '../../shared/launcher/toolFirst';
import type { ActionId, RunResult } from '../../shared/launcher/types';
import { type SaveTargets, saveTargets } from '../../shared/saveTargets';
import type { RecipeSavesTo } from '../recipes/runner';
import type { SavePlace } from '../tools/outputFolder';
import type { SavesTo } from '../tools/queue';
import { savedPlaceOf } from '../tools/saveWhy';
import type { QuickRuns } from './features/quickrun';
import type { Held } from './held';

export interface HeldRunDeps {
  held: Held;
  quickRuns: Pick<QuickRuns, 'start' | 'can' | 'valuesFor'> &
    Partial<Pick<QuickRuns, 'startAgain'>>;
  /** Finder's selection: once what is held is let go, a late answer isn't
   *  held in its place. */
  finder: { drop(): void };
  /** Learns what was done to this kind of file. */
  store: { recordKind(kind: string, toolId: string, choice?: string): void };
  /** The first-run walkthrough, told that a tool was used on a file. */
  walkthrough?: { tried(what: 'tool'): void };
  launches: Pick<ReadonlyMap<string, Launch>, 'get'>;
  /** The ready tools that take all files of these kinds. */
  /** The tools for files of these kinds, by their names in the same
   *  order. */
  toolsFor: (kinds: FileKind[], names: readonly string[]) => ToolInfo[];
  /** Opens a tool in the main window with these files, and values. */
  openInTool: (
    tool: ToolInfo,
    paths: readonly string[],
    kinds: FileKind[],
    with_: { values?: Values; choice?: string },
  ) => Promise<RunResult>;
  /** Does what a File row says to these files. */
  fileAction: (action: HeldFileAction, paths: string[]) => Promise<RunResult>;
  /** Does what a row offered for a held link says. */
  linkAction: (row: HeldRow, link: string) => Promise<RunResult>;
  /** Shows where macOS's permission to read files is given. */
  privacy: () => Promise<RunResult>;
  /** The second ↵ a heavy run needs: for the same row of the same hold. */
  confirm: Pick<Confirm, 'ask'>;
  /** The files' sizes, all together, read here: never the page's word. */
  sizeOf: (paths: readonly string[]) => Promise<number>;
  /** What kind each file is, looked at where its name can't tell. */
  kindsOf?: (paths: readonly string[]) => Promise<FileKind[]>;
  /** Where Run and Save Elsewhere (⌘K) saves: where Settings doesn't. */
  elsewhere?: SavePlace;
  /** Runs a kept recipe, by its id, on these files: asking first what it
   *  asks at each run. Without it, a recipe's row runs nothing. */
  runRecipe?: (
    recipeId: string,
    paths: string[],
    kinds: FileKind[],
  ) => Promise<RunResult>;
}

/**
 * Does what was asked of a held row (`do` for ↵, `adjust` for ⌘↵). One row
 * at a time: a second ↵ while the first is still being done (held down, or
 * a double click) is refused. A run that starts lets go of what is held; one
 * that can't start throws why, and the files stay held.
 */
export async function runHeldRow(
  itemId: string,
  action: ActionId,
  deps: HeldRunDeps,
): Promise<RunResult> {
  const row = deps.held.claim(itemId);
  if (!row) throw new Error('That isn’t offered any more');
  // Run as ↵ does, saving this once where Settings doesn't say.
  const place = action === 'save-elsewhere' ? deps.elsewhere : undefined;
  try {
    return await doHeld(
      row,
      itemId,
      action === 'save-elsewhere' ? 'do' : action,
      deps,
      place,
    );
  } finally {
    deps.held.settle();
  }
}

async function doHeld(
  row: HeldRow,
  itemId: string,
  action: ActionId,
  deps: HeldRunDeps,
  place?: SavePlace,
): Promise<RunResult> {
  if (row.file === 'privacy') return deps.privacy();
  const link = deps.held.heldLink();
  if (link !== null) {
    if (action !== 'do' && action !== 'adjust') {
      throw new Error('That can’t be done to a link');
    }
    const result = await deps.linkAction(row, link);
    deps.held.used();
    return result;
  }
  // A folder's row holds what is inside it instead.
  if (row.inside) return holdInside(row, deps);
  // Looked at again now: one may have gone, or macOS may refuse it. Then
  // that is said, and nothing runs until ↵ is pressed again.
  if (row.file !== 'quick-look') {
    const problem = await deps.held.recheck();
    if (problem) return { kind: 'done', hide: false, toast: problem };
    // Held anew meanwhile: the row was for what was held before. Its id
    // names its hold, and a typed setting's its text.
    if (deps.held.lookup(itemId)?.id !== row.id) {
      throw new Error('That isn’t offered any more');
    }
  }
  // A row for the files of one kind, of several, is for those alone.
  const held = deps.held.paths();
  const allKinds = deps.held.kinds();
  const known = deps.held.factsKnown();
  const mine = heldFilesOf(row.id, allKinds);
  const paths = mine.map((at) => held[at]);
  const kinds = mine.map((at) => allKinds[at]);
  const facts = mine.length === 1 ? known[mine[0]] : undefined;
  const step = heldStep(row, action === 'adjust' ? 'adjust' : 'do');
  // A setting typed: the values main read for it, never the page's. One
  // that needs the file's length waits a moment for it, and is read again.
  let typed = row.setting ? deps.held.typedValues(row.id) : undefined;
  if (row.setting && !typed && deps.held.needsLength(row.id)) {
    const read = await deps.held.readAgain(row.id, LENGTH_MS);
    if ('note' in read) return { kind: 'done', hide: false, toast: read.note };
    typed = read.values;
  }
  if (row.setting && !typed) throw new Error('That isn’t offered any more');
  // A row shown dimmed only says why, all of it: a row's subtitle may be
  // cut, and this is where the person reads the rest.
  if (step.step === 'say') {
    return {
      kind: 'done',
      hide: false,
      toast: step.note,
      slow: true,
      whole: true,
    };
  }
  if (row.file) {
    const result = await deps.fileAction(row.file, paths);
    // Only looked at: still to be used for something.
    if (row.file !== 'quick-look') deps.held.used();
    return result;
  }
  // Two runs done before, done again: the second on what the first makes.
  if (row.again) return doAgain(row, paths, kinds, facts, deps);
  // A kept recipe, on every file held: it lets them go once it starts.
  if (row.recipe) {
    if (!deps.runRecipe) throw new Error('That isn’t offered any more');
    return deps.runRecipe(row.recipe, paths, kinds);
  }
  const tool = deps
    .toolsFor(
      kinds,
      paths.map((file) => path.basename(file)),
    )
    .find(({ id }) => id === row.toolId);
  if (!tool) throw new Error(NOT_TAKEN);
  if (step.step === 'run') {
    // A heavy one asks first, and runs on a second ↵ of the same row.
    const bytes = await deps.sizeOf(paths);
    if (isHeavy(paths.length, bytes) && !deps.confirm.ask(row.id)) {
      const files = countOf(paths.length, commonOf(kinds));
      const launch = deps.launches.get(tool.id);
      const choice = launch?.choices?.find(({ id }) => id === row.choice);
      const what = choice
        ? kindTitle(choice.title, files, { choice: true })
        : kindTitle(launch?.action ?? tool.name, files);
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: heavyQuestion(what, bytes),
      };
    }
    // Started, or why not thrown, with the files still held to try again.
    // What was done is learnt for this kind of file only once it has worked:
    // a run refused, as a scan is by a conversion that needs its text, or
    // one that failed, isn't a use to offer it first for.
    const kind = commonOf(kinds);
    const job = deps.quickRuns.start(
      {
        toolId: tool.id,
        choice: row.choice,
        ...(typed && { typed }),
        ...(place && { place }),
        paths,
        facts,
        // As the chip says it: safe to show, whatever is in a name.
        label: displayName(
          selectionLabel(
            paths.map((file) => path.basename(file)),
            kinds,
          ),
        ),
      },
      { worked: () => deps.store.recordKind(kind, tool.id, row.choice) },
    );
    deps.walkthrough?.tried('tool');
    // Spent: what is held is let go, and the run's card takes the keys.
    deps.held.used();
    deps.held.release();
    deps.finder.drop();
    return { kind: 'done', hide: false, job };
  }
  const launch = deps.launches.get(tool.id);
  // Joined in name order, as Finder sorts them: "clip 2" before "clip 10".
  const ordered =
    launch?.kind === 'combine'
      ? [...paths].sort((a, b) =>
          path.basename(a).localeCompare(path.basename(b), undefined, {
            numeric: true,
          }),
        )
      : paths;
  const result = await deps.openInTool(tool, ordered, kinds, {
    values: valuesOf(row, facts, deps, typed),
    choice: row.choice,
  });
  deps.held.used();
  return result;
}

/** Starts again two runs done one after the other, on these files; heavy,
 *  it asks first, as any run does. */
async function doAgain(
  row: HeldRow,
  paths: string[],
  kinds: FileKind[],
  facts: HeldFacts | undefined,
  deps: HeldRunDeps,
): Promise<RunResult> {
  const bytes = await deps.sizeOf(paths);
  if (isHeavy(paths.length, bytes) && !deps.confirm.ask(row.id)) {
    return {
      kind: 'done',
      hide: false,
      confirm: true,
      toast: heavyQuestion(row.title, bytes),
    };
  }
  if (!deps.quickRuns.startAgain) throw new Error('That can’t be done now');
  const job = deps.quickRuns.startAgain(
    {
      paths,
      facts,
      label: displayName(
        selectionLabel(
          paths.map((file) => path.basename(file)),
          kinds,
        ),
      ),
    },
    commonOf(kinds),
  );
  deps.held.used();
  deps.held.release();
  deps.finder.drop();
  return { kind: 'done', hide: false, job };
}

/** Holds the files inside the folder held, as its row says: those main
 *  found, never any the page names. */
async function holdInside(row: HeldRow, deps: HeldRunDeps): Promise<RunResult> {
  if (row.blocked)
    return { kind: 'done', hide: false, toast: row.blocked.reason };
  const files = deps.held.inside(row);
  if (files.length === 0) throw new Error('That isn’t offered any more');
  const paths = files.map((file) => file.path);
  // A ".ts" is looked inside, as it is wherever files are held.
  const kinds = deps.kindsOf
    ? await deps.kindsOf(paths)
    : files.map(({ kind }) => kind);
  // Held anew meanwhile: the row was for what was held before.
  if (deps.held.lookup(row.id) !== row) {
    throw new Error('That isn’t offered any more');
  }
  deps.held.hold(paths, deps.held.state()?.origin ?? 'drop', { kinds });
  return { kind: 'done', hide: false };
}

/** What is said of a row whose ↵ saves nothing from the launcher: one that
 *  opens its tool, does what a File row says, holds a folder's files, or
 *  is for a held link. */
export const SAVES_NOTHING = 'That row doesn’t save anything';

export interface HeldSavesDeps {
  held: Pick<Held, 'lookup' | 'heldLink' | 'paths' | 'kinds'>;
  /** Where ⌘K's saving the other way once saves: where Settings doesn't. */
  elsewhere: SavePlace;
  /** Where a run of a tool on these files would save, as the queue that
   *  runs it decides, with the place it would be started with. */
  toolSavesTo: (
    paths: readonly string[],
    toolId: string,
    place?: SavePlace,
  ) => readonly Pick<SavesTo, 'to' | 'why'>[];
  /** Where a run of a kept recipe on these files would save, as its
   *  runner decides; throws, as its run would, where it can't run. */
  recipeSavesTo: (
    recipeId: string,
    paths: readonly string[],
  ) => Promise<readonly Pick<RecipeSavesTo, 'to' | 'why'>[]>;
}

/**
 * Where ↵ on a held row would save what it makes, for each file it would be
 * given, before it runs: or (`elsewhere`) where ⌘K's saving the other way
 * once would. The row is looked up and its files picked as `runHeldRow`
 * picks them, and the place is chosen by the code the run itself chooses
 * by: the queue's for a tool, with the place ↵ or ⌘K starts it with, and
 * the recipe runner's for a kept recipe, which follows the recipe's own
 * Results choice whichever key ran it. Nothing is claimed, looked at again,
 * run or let go of; a row of an earlier hold is refused. Each file is named
 * by its place among those held and its name as the page shows it, never
 * by its path.
 */
export async function heldSaveTargets(
  itemId: string,
  elsewhere: boolean,
  deps: HeldSavesDeps,
): Promise<SaveTargets<HeldSaveInput>> {
  const row = deps.held.lookup(itemId);
  if (!row) throw new Error('That isn’t offered any more');
  if (deps.held.heldLink() !== null || row.file || row.inside || row.again) {
    throw new Error(SAVES_NOTHING);
  }
  // A row for the files of one kind, of several, is for those alone.
  const held = deps.held.paths();
  const mine = heldFilesOf(row.id, deps.held.kinds());
  const paths = mine.map((at) => held[at]);
  if (paths.length === 0) throw new Error('That isn’t offered any more');
  // Only a row whose ↵ runs saves from here: one that opens its tool
  // leaves it to the tool's page, and one dimmed only says why.
  if (heldStep(row, 'do').step !== 'run') throw new Error(SAVES_NOTHING);
  let answers: readonly Pick<SavesTo | RecipeSavesTo, 'to' | 'why'>[];
  if (row.recipe) {
    answers = await deps.recipeSavesTo(row.recipe, paths);
  } else if (row.toolId) {
    answers = deps.toolSavesTo(
      paths,
      row.toolId,
      elsewhere ? deps.elsewhere : undefined,
    );
  } else {
    throw new Error(SAVES_NOTHING);
  }
  // Held anew while a recipe was looked up: the row was for what was held
  // before.
  if (deps.held.lookup(itemId) !== row) {
    throw new Error('That isn’t offered any more');
  }
  return saveTargets(
    answers.map(({ to, why }, at) => {
      const { savedWhy } = savedPlaceOf({ to, why }, paths[at]);
      return {
        input: {
          held: mine[at],
          name: displayName(path.basename(paths[at])),
        },
        to,
        ...(savedWhy && { why: savedWhy }),
      };
    }),
  );
}

/** What is said of a tool asked about for a file it doesn't take. */
export const NOT_TAKEN = 'That tool doesn’t take these files';

export interface ListedSavesDeps extends Pick<
  HeldSavesDeps,
  'elsewhere' | 'toolSavesTo'
> {
  /** The file behind a row listed this show, by its id: main's own, never
   *  a path the page names. None for a row that isn't listed now. */
  fileOf: (itemId: string) => { path: string; folder: boolean } | undefined;
  /** What kind each file is, looked at where its name can't tell: as it
   *  is when a listed file is held. */
  kindsOf: (paths: readonly string[]) => Promise<FileKind[]>;
  /** What the rows offered for a file are worked out from: the hold's. */
  rows: FileRowsDeps;
}

/**
 * Where ↵ on a file listed for a tool picked first would save what the
 * tool makes of it, before the file is held: or (`elsewhere`) where saving
 * the other way once would. ↵ there holds the file alone and does the
 * tool's own row of those then offered, so that row is worked out here the
 * same way, from the rows a hold of this one file starts with, and the
 * place is asked of the queue the run would start on. Nothing is held, run
 * or changed. Refused where ↵ wouldn't run the tool as it is: one that
 * opens its page, lists its choices or is dimmed. The file is named as the
 * one file held, by its name as the page shows it, never by its path.
 */
export async function listedSaveTargets(
  toolId: string,
  itemId: string,
  elsewhere: boolean,
  deps: ListedSavesDeps,
): Promise<SaveTargets<HeldSaveInput>> {
  const file = deps.fileOf(itemId);
  if (!file) throw new Error('That isn’t offered any more');
  // A folder is never listed for a tool, and none takes one; nor a
  // package (an app, a photo library), which a hold offers no tool for.
  if (file.folder || isPackage(file.path)) throw new Error(NOT_TAKEN);
  const [kind = 'file'] = await deps.kindsOf([file.path]);
  // Hidden, or searched anew, meanwhile: the row was of what was listed
  // before.
  if (deps.fileOf(itemId)?.path !== file.path) {
    throw new Error('That isn’t offered any more');
  }
  const name = path.basename(file.path);
  // As a hold of this file alone starts: only its name is known of it.
  const rows = rowsForFiles(
    'listed',
    [kind],
    [namedFacts(name, kind)],
    deps.rows,
  );
  const step = toolFirstStep({ rows }, toolId, '', false);
  if (step.step === 'refused') throw new Error(NOT_TAKEN);
  // Only a row whose ↵ runs saves from here, as for a held row.
  if (step.step !== 'do' || heldStep(step.row, 'do').step !== 'run') {
    throw new Error(SAVES_NOTHING);
  }
  const answers = deps.toolSavesTo(
    [file.path],
    toolId,
    elsewhere ? deps.elsewhere : undefined,
  );
  return saveTargets(
    answers.map(({ to, why }) => {
      const { savedWhy } = savedPlaceOf({ to, why }, file.path);
      return {
        input: { held: 0, name: displayName(name) },
        to,
        ...(savedWhy && { why: savedWhy }),
      };
    }),
  );
}

/** How long ↵ on a setting that needs the file's length waits for it. */
export const LENGTH_MS = 2000;

/** The kind they all are, or "file". */
const commonOf = (kinds: readonly FileKind[]): FileKind =>
  kinds.every((kind) => kind === kinds[0]) ? (kinds[0] ?? 'file') : 'file';

/** The values a held row's tool opens with, to adjust: those a run of it
 *  would use, worked out here, never taken from the page. None for a tool
 *  that doesn't run from the launcher, or a choice tool's own row, which
 *  open as they are. */
export function valuesOf(
  row: HeldRow,
  facts: HeldFacts | undefined,
  deps: Pick<HeldRunDeps, 'quickRuns' | 'launches'>,
  typed?: Values,
): Values | undefined {
  if (!row.toolId) return undefined;
  // What was typed opens the tool with it filled in, even an editor's.
  if (typed && !deps.quickRuns.can(row.toolId)) {
    return deps.quickRuns.valuesFor({ toolId: row.toolId, typed }) ?? typed;
  }
  if (!deps.quickRuns.can(row.toolId)) return undefined;
  const launch = deps.launches.get(row.toolId);
  if (launch?.kind === 'choice' && !row.choice && !typed) return undefined;
  return (
    deps.quickRuns.valuesFor({
      toolId: row.toolId,
      choice: row.choice,
      typed,
      facts,
    }) ?? undefined
  );
}
