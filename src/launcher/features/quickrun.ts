// Runs a tool on files straight from the launcher, with the values its
// launch.ts says (the defaults, what was last used, the file's own, the
// choice picked), worked out here and never taken from the page. The
// launcher shows how it is going; if it isn't open by the end, a
// notification says so. The jobs are the same ones the tool's page would
// start. Two runs done one after the other are offered again as one, run
// as a recipe is (src/recipes/runner.ts): the one way tools are chained. No
// Electron import, so unit tests can load it.
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type { FileKind } from '../../../shared/fileKinds';
import {
  displayName,
  type HeldFacts,
  kindOf,
} from '../../../shared/launcher/held';
import {
  type Launch,
  type LaunchMac,
  launchValues,
  runs,
  type Values,
} from '../../../shared/launcher/launch';
import { Confirm } from '../../../shared/launcher/confirm';
import {
  claimedByOthers,
  type Fingerprint,
  originalsOf,
  stillMade,
  takenBy,
  UNDO_KEY_MS,
  undoNote,
  undoPlan,
} from '../../../shared/launcher/undo';
import {
  FINISHED_MS,
  finishedItem,
  finishedRuns,
  runItemId,
} from '../../../shared/launcher/finished';
import {
  allText,
  CANCEL_ASKS_MS,
  cancelQuestion,
  namesSaid,
  type QuickJob,
  type QuickJobAction,
  quickJobAsks,
  sizesSaid,
} from '../../../shared/launcher/quickJobs';
import type { LauncherItem } from '../../../shared/launcher/types';
import { saidOfSeveral } from '../../../shared/pdf/compress';
import { type RecipeRunView, recipeValues } from '../../../shared/recipes/run';
import { SAVE_FOLDER_NAME } from '../../../shared/saveFolder';
import { type SavedPlace, savedAwayLine } from '../../../shared/saveTargets';
import {
  type Recipe,
  RECIPE_VERSION,
  type RecipeThen,
} from '../../../shared/recipes/types';
import {
  type Options,
  TAKES_MINUTES,
  type ToolJob,
} from '../../../shared/tools';
import { pastTense, progressive } from '../../../shared/verbs';
import type { RecipeStart } from '../../recipes/runner';
import {
  type SavePlace,
  savedWithNote,
  saysWhere,
  withoutWhere,
} from '../../tools/outputFolder';
import type { QuickRecord } from './quickHistory';

/** What it needs of the tools' queue. */
export interface QuickQueue {
  run(
    toolId: string,
    request: {
      files: string[];
      links: string[];
      values: unknown;
      place?: SavePlace;
    },
  ): ToolJob[];
  cancel(jobId: string): void;
  optionsOf(toolId: string): Options | undefined;
  outputsOf(jobId: string): string[];
  /** Folders a finished job made for its outputs. */
  foldersOf?(jobId: string): string[];
  /** Folders a finished job claimed as its own whole (an HTML page's
   *  pictures), which go with its outputs whatever they hold. */
  ownedFoldersOf?(jobId: string): string[];
  on(event: 'job-updated', listener: (job: ToolJob) => void): unknown;
  on(event: 'job-removed', listener: (jobId: string) => void): unknown;
}

/** What it needs of the recipe runner, which runs tools one after another. */
export interface QuickChains {
  start(recipe: Recipe, start: RecipeStart): string;
  cancel(runId: string): void;
  on(event: 'run-updated', listener: (run: RecipeRunView) => void): unknown;
}

export interface QuickNote {
  title: string;
  body: string;
  /** What it made, to show in Finder. */
  outputs: string[];
  /** How long it took. */
  ms: number;
}

export interface QuickDeps {
  queue: QuickQueue;
  /** Runs two steps one after the other; without it, they aren't offered. */
  chains?: QuickChains;
  /** Does with a recipe's results what it says to once they are saved:
   *  copies them, shows them in Finder, puts them in the Top-Edge Tray. */
  deliver?: (then: readonly RecipeThen[], files: readonly string[]) => void;
  /** Whether a tool is ready, as everywhere else in the launcher. */
  ready: (toolId: string) => boolean;
  /** How each tool runs from the launcher (its launch.ts), by id. */
  launchOf: (toolId: string) => Launch | undefined;
  /** The values a tool last ran with, worth remembering; checked again. */
  remembered?: (toolId: string) => Values | undefined;
  /** Notes what a tool was run with, to remember. */
  ran?: (toolId: string, values: Values) => void;
  /** This Mac's languages, for a tool whose language only it can give. */
  mac?: () => LaunchMac | undefined;
  /** Whether the launcher is open, to show how it ended. */
  visible: () => boolean;
  /** What the launcher shows has changed. */
  changed: () => void;
  notify: (note: QuickNote) => void;
  /** Puts it in History. */
  record?: (run: QuickRecord) => void;
  /** Tells History that what these jobs of a run made was undone. */
  undone?: (jobs: readonly string[]) => void;
  /** What a file is now, not following a link; null if it is gone. A fake
   *  in tests. */
  look?: (file: string) => Promise<Fingerprint | null>;
  /** What is at a path now, not following a link: false for nothing, true
   *  for something that couldn't be looked at closer. Asked each time the
   *  launcher lists its runs, so it must be quick. A fake in tests.
   *  Without it, every run is taken to have its files. */
  there?: (file: string) => Fingerprint | boolean;
  /** Moves a file to the Trash: Electron's, or a fake in tests. */
  trash?: (file: string) => Promise<void>;
  /** Whether a folder is there and holds nothing (but Finder's own
   *  .DS_Store): a fake in tests. */
  emptyFolder?: (dir: string) => Promise<boolean>;
  /** Whether a folder is there, and is a folder rather than a link to
   *  one: a fake in tests. */
  realFolder?: (dir: string) => Promise<boolean>;
  /** The time, a fake in tests. */
  now?: () => number;
  /** A tool's title, as the person knows it: "Compress Video". */
  titleOf?: (toolId: string) => string | undefined;
  /** Told of each run as it starts, and as what it made is undone,
   *  whether or not the launcher shows it: the capture cards follow those
   *  run on captures. */
  told?: (event: QuickRunEvent) => void;
}

/**
 * What a run here is made of, to follow it where it runs rather than here,
 * where it may be forgotten while it goes on: the tool queue's jobs, and
 * whether its tool makes files smaller (as its line then says by how
 * much), or the recipe runner's run.
 */
export type QuickFollow =
  | { jobs: readonly string[]; smaller: boolean }
  | { recipe: string };

/**
 * A run as it starts, by its id here: the files it runs on, for one of a
 * single tool that tool, and what to follow to learn how it ends. And
 * what it made moved to the Trash by Undo, as many as were and were left.
 */
export type QuickRunEvent =
  | {
      kind: 'started';
      id: string;
      paths: readonly string[];
      tool?: { id: string; title: string };
      follow: QuickFollow;
    }
  | {
      kind: 'undone';
      id: string;
      moved: number;
      left: number;
      /** Of those left, how many are another run's too, not changed. */
      theirs?: number;
    };

/** What to start: a tool, on files main holds, with one of its choices. */
export interface QuickStart {
  toolId: string;
  paths: readonly string[];
  /** One of the tool's choices (launch.ts), for a choice tool. */
  choice?: string;
  /** Values typed for it; only main's own parsers give these. */
  typed?: Values;
  /** What is known of the file, for values only it can tell. */
  facts?: HeldFacts;
  /** What it runs on, as its card says: "demo.mov", "5 videos". */
  label?: string;
  /** Where it saves, this once, instead of where Settings says. */
  place?: SavePlace;
}

/** The most runs kept to be shown: the oldest ended ones go first. */
export const KEPT_RUNS = 20;

/** The jobs started together, shown as one. */
interface Batch {
  id: string;
  toolId: string;
  label: string;
  /** Its card's words, and its tool's action. */
  words: { doing: string; done: string };
  action: string;
  /** What it is known by where its verb can't be said, as of a run that
   *  saved nothing: its tool's title ("Compress PDF"), or its recipe's
   *  name; none where the tool has no title to give. */
  named?: string;
  /** Each as it last stood. */
  jobs: Map<string, ToolJob>;
  waiting: Set<string>;
  outputs: string[];
  /** Where each of `outputs` was saved and why, in the same order; none
   *  for one whose job didn't say. */
  saved: (SavedPlace | undefined)[];
  /** Folders its jobs made for their outputs: Undo takes one once empty. */
  folders: string[];
  /** Folders its jobs owned whole: Undo takes them with its files. */
  owned: string[];
  /** What each of those was as its job ended: another folder put there
   *  since isn't taken. */
  ownedMade: Map<string, Fingerprint | null>;
  /** Every one has ended. */
  ended: boolean;
  endedAt?: number;
  /** Its end has been shown in the launcher. */
  seen: boolean;
  /** Its card is shown under the search field: until the panel hides after
   *  its end was seen. Then it is a row a while (finished.ts). */
  carded: boolean;
  /** It was offered as a row while the panel showed. */
  rowShown: boolean;
  /** And in an earlier show: it no longer takes the selection. */
  rowSeen: boolean;
  /** The files it was run on, in order. */
  paths: string[];
  /** Each of them as it was when the run ended, or as it started for one
   *  gone by then, for another run's Undo to tell it from a file made
   *  since under its name; null for one that couldn't be looked at. */
  inputs: Map<string, Fingerprint | null>;
  /** Which of them each job ran on. */
  jobFiles: Map<string, string[]>;
  /** How it was started, to start what failed of it again. */
  start: QuickStart;
  /** The values it ran with, worked out here. */
  values: Values;
  /** What failed of it was tried again: it isn't offered twice. */
  retried: boolean;
  /** What it made, as each was when its job ended: what Undo checks. */
  made: Map<string, Fingerprint | null>;
  /** Which of `outputs` each job made, by its id: History is told a job
   *  was undone only once none of its own is still there. */
  madeBy: Map<string, string[]>;
  /** Told once, when it ends, if any of its jobs worked; handed on to
   *  the run that tries it again if none did. */
  worked?: () => void;
  /** Those still being looked at. */
  looking: Promise<void>[];
  /** It was undone, or is being: never twice. */
  undone: boolean;
  /** It is a run of two steps one after the other, by the recipe runner:
   *  its one job is that run, by the run's id. */
  chain?: true;
  /** It was cancelled. */
  cancelled?: true;
  startedAt: number;
  /** Its session in History, if it is recorded there. */
  session?: string;
}

/** One step of what was done: a tool, and how it was started. */
export type Step = Omit<QuickStart, 'paths' | 'label' | 'facts'>;

/** Two runs in a row, the second on what the first made: offered once on
 *  the next files of the same kind. */
interface Offer {
  kind: FileKind;
  first: Step;
  second: Step;
  /** The files the two were run on and made: not offered for those. */
  files: Set<string>;
}

/** What came of something asked of a run from the page. */
export interface QuickAct {
  action: QuickJobAction;
  /** What it made. */
  files: string[];
  /** Not done yet: asked again to be sure, with this. */
  ask?: string;
  /** Its session, to open: its tool's id and the session's. */
  session?: { toolId: string; id: string };
  /** Its tool, to open with its files and values, or what failed of it
   *  to start again. */
  settings?: { toolId: string; paths: string[]; values: Values };
}

/** Why a tool can't be run from here: it has to be opened. */
const needsPage = () => new Error('That tool needs its own page');

export class QuickRuns {
  /** Those under way, and those whose end is to be seen; newest first. */
  private batches: Batch[] = [];
  /** What is said of jobs while they are being started, by id: some have
   *  begun by the time the queue answers. */
  private starting: Map<string, ToolJob> | null = null;
  /** The second ⌘. a long run needs to be cancelled. */
  private readonly confirm: Confirm;
  /** The rows of ended runs handed to the page this show, by item id. */
  private handed = new Set<string>();
  /** Two runs done one after the other, to do again: one, in memory. */
  private offer: Offer | null = null;

  constructor(private readonly deps: QuickDeps) {
    this.confirm = new Confirm(deps.now ?? Date.now);
    deps.queue.on('job-updated', (job) => this.update(job));
    // Taken off the list: told of no more.
    deps.chains?.on('run-updated', (run) => this.chainUpdated(run));
    deps.queue.on('job-removed', (id) => {
      const batch = this.batchOf(id);
      if (!batch) return;
      batch.jobs.delete(id);
      this.leave(batch, id);
    });
  }

  /** Whether a tool can be run so: it runs as it is or with a choice
   *  (launch.ts), and is ready. */
  can(toolId: string): boolean {
    const launch = this.deps.launchOf(toolId);
    return !!launch && runs(launch.kind) && this.deps.ready(toolId);
  }

  /**
   * The values a run of this tool would use: what ⌘↵ opens its page with.
   * Null when it has to be opened to say (an editor, or a file only its
   * page can tell about). Throws for a choice it doesn't offer.
   */
  valuesFor({
    toolId,
    choice,
    typed,
    facts,
  }: Omit<QuickStart, 'paths'>): Values | null {
    const launch = this.deps.launchOf(toolId);
    const options = this.deps.queue.optionsOf(toolId);
    if (!launch || !options) return null;
    const mac = this.deps.mac?.();
    return launchValues(options, launch, {
      remembered: this.deps.remembered?.(toolId),
      choice,
      typed,
      facts,
      ...(mac && { mac }),
    });
  }

  /**
   * Starts it, a job to a file (or one for all, for a tool that joins
   * them), and answers with its id here. Never for a tool without a
   * launch.ts, one that must be opened unless values were typed for it, or
   * one whose file must be looked at on its page. Throws what is wrong.
   * `worked` is told once it has ended, if any of its jobs worked: never
   * of one refused, failed or cancelled throughout.
   */
  start(start: QuickStart, { worked }: { worked?: () => void } = {}): string {
    const { toolId, paths, typed } = start;
    const { queue, record, changed } = this.deps;
    const launch = this.deps.launchOf(toolId);
    const options = queue.optionsOf(toolId);
    if (!launch || !options || !this.deps.ready(toolId)) throw needsPage();
    if (!runs(launch.kind) && !typed) throw needsPage();
    if (launch.kind === 'choice' && start.choice === undefined && !typed) {
      throw needsPage();
    }
    const values = this.valuesFor(start);
    if (!values) throw needsPage();
    // Run on what the run before made: the two may be done again.
    const before = this.batches[0];
    const begun = new Map<string, ToolJob>();
    this.starting = begun;
    let jobs: ToolJob[];
    try {
      jobs = queue.run(toolId, {
        files: [...paths],
        links: [],
        values,
        ...(start.place && { place: start.place }),
      });
    } finally {
      this.starting = null;
    }
    this.deps.ran?.(toolId, values);
    const title = this.deps.titleOf?.(toolId);
    const batch: Batch = {
      id: randomUUID(),
      startedAt: (this.deps.now ?? Date.now)(),
      ...(record && { session: randomUUID() }),
      toolId,
      label:
        start.label ??
        (paths.length === 1
          ? displayName(path.basename(paths[0]))
          : filesOf(paths.length)),
      words: launch.words ?? {
        doing: doingOf(launch.action),
        done: pastTense(launch.action),
      },
      action: launch.action,
      ...(title && { named: title }),
      jobs: new Map(jobs.map((job) => [job.id, begun.get(job.id) ?? job])),
      waiting: new Set(jobs.map(({ id }) => id)),
      outputs: [],
      saved: [],
      folders: [],
      owned: [],
      ownedMade: new Map(),
      ended: false,
      seen: false,
      carded: true,
      rowShown: false,
      rowSeen: false,
      paths: [...paths],
      inputs: new Map(paths.map((file) => [file, null])),
      // One job a file, in order; one that joins them runs on them all.
      jobFiles: new Map(
        jobs.map((job, at) => [
          job.id,
          jobs.length === paths.length ? [paths[at]] : [...paths],
        ]),
      ),
      start: { ...start, paths: [...paths] },
      values,
      retried: false,
      made: new Map(),
      madeBy: new Map(),
      looking: [],
      undone: false,
      ...(worked && { worked }),
    };
    this.lookAt(batch, paths, batch.inputs);
    this.batches = [batch, ...this.batches];
    this.keepFew();
    if (
      before &&
      before.outputs.length > 0 &&
      paths.length > 0 &&
      paths.every((file) => before.outputs.includes(file))
    ) {
      this.offer = {
        kind: kindsOfFiles(before.paths),
        first: stepOf(before.start),
        second: stepOf(start),
        files: new Set([...before.paths, ...paths]),
      };
    }
    record?.({
      toolId,
      files: paths,
      // As each stands now: some may have begun, or ended.
      jobs: jobs.map((job) => batch.jobs.get(job.id) ?? job),
      options,
      values,
      done: pastTense(launch.action),
      session: batch.session,
    });
    changed();
    this.tell({
      kind: 'started',
      id: batch.id,
      paths: [...paths],
      ...(title && { tool: { id: toolId, title } }),
      follow: {
        jobs: jobs.map(({ id }) => id),
        smaller: launch.action === 'Compress',
      },
    });
    return batch.id;
  }

  /** One run as its card shows it, by its id, whether or not the panel
   *  shows it: for the pill a hotkey's run shows. Null once it is gone. */
  job(id: string): QuickJob | null {
    const batch = this.batches.find((one) => one.id === id);
    return batch ? show(batch) : null;
  }

  /** Whether a run is still under way. */
  running(id: string): boolean {
    return this.batches.some((one) => one.id === id && !one.ended);
  }

  /** A run as its row shows it, with those of its results still there:
   *  Undo only where files can be trashed. */
  private readonly finishedOf = (batch: Batch, kept: readonly string[]) =>
    asFinished(batch, kept, !!this.deps.look && !!this.deps.trash);

  /** The cards the launcher shows now. An end shown is an end seen. */
  list(): QuickJob[] {
    const cards = this.batches.filter(({ carded }) => carded);
    if (this.deps.visible()) {
      for (const batch of cards) batch.seen ||= batch.ended;
    }
    return cards.map(show);
  }

  /**
   * The rows of runs that ended lately, their cards gone: for ten minutes,
   * the newest three. Those handed out while the panel shows are known by
   * id until it hides, and are seen from the next show on.
   */
  finished(): LauncherItem[] {
    const now = (this.deps.now ?? Date.now)();
    const rows = this.offered(now).map(({ run }) => run);
    if (this.deps.visible()) {
      for (const row of rows) {
        const batch = this.batches.find(({ id }) => id === row.id);
        if (batch) batch.rowShown = true;
        this.handed.add(runItemId(row.id));
      }
    }
    return rows.map(finishedItem);
  }

  /** The files these rows made, not also listed among Recent Outputs. */
  finishedFiles(): Set<string> {
    const now = (this.deps.now ?? Date.now)();
    return new Set(this.offered(now).flatMap(({ kept }) => kept));
  }

  /** The runs offered as rows now, as finished.ts chooses them from those
   *  that still have something to show for themselves, each with those of
   *  its results still there. */
  private offered(now: number) {
    const rows: { run: FinishedRunOf; kept: string[] }[] = [];
    for (const batch of this.batches) {
      const kept = this.keptOf(batch, now);
      if (kept) rows.push({ run: this.finishedOf(batch, kept), kept });
    }
    const chosen = new Set(
      finishedRuns(
        rows.map(({ run }) => run),
        now,
      ),
    );
    return rows
      .filter(({ run }) => chosen.has(run))
      .sort((a, b) => b.run.endedAt - a.run.endedAt);
  }

  /**
   * Those of a run's results still where it saved them, and still the very
   * files it made: one deleted, moved or put in the Trash since is gone, and
   * so is one whose place has since been taken by another file of the same
   * name, as a later run saving there makes, told apart by its number on
   * the disk. Null for a run that would be a row, made files, and has none
   * of them left: it is left out of the rows, as there is nothing left to
   * open or show, and stays in History. One that can still try again what
   * failed of it stays, for that. It is asked afresh each time, so a file
   * put back (from the Trash, or on a disk mounted again) brings its row
   * back. Only runs that could be rows are looked at, so this stays cheap;
   * of the rest, every result is taken to be there.
   */
  private keptOf(batch: Batch, now: number): string[] | null {
    const { there } = this.deps;
    if (
      !there ||
      !batch.ended ||
      batch.carded ||
      batch.endedAt === undefined ||
      now - batch.endedAt > FINISHED_MS
    ) {
      return [...batch.outputs];
    }
    const kept = batch.outputs.filter((file) =>
      stillMade(batch.made.get(file), there(file)),
    );
    return kept.length === 0 && batch.outputs.length > 0 && !canRetry(batch)
      ? null
      : kept;
  }

  /** Whether a row of an ended run was handed to the page this show, and
   *  is still offered. */
  offers(itemId: string): boolean {
    return this.handed.has(itemId) && this.rowOf(itemId) !== null;
  }

  /** The ended run a row handed out stands for, if it is still offered:
   *  what it made, and what it was run on. */
  rowOf(
    itemId: string,
  ): { id: string; outputs: string[]; paths: string[] } | null {
    if (!this.handed.has(itemId)) return null;
    const now = (this.deps.now ?? Date.now)();
    const batch = this.batches.find(
      (one) =>
        runItemId(one.id) === itemId &&
        one.ended &&
        !one.carded &&
        one.endedAt !== undefined &&
        now - one.endedAt <= FINISHED_MS,
    );
    const kept = batch && this.keptOf(batch, now);
    return batch && kept
      ? { id: batch.id, outputs: kept, paths: [...batch.paths] }
      : null;
  }

  /** The files of a run whose jobs failed, as main recorded them. */
  private failedFiles(batch: Batch): string[] {
    return [...batch.jobs.values()]
      .filter(({ status }) => status === 'failed')
      .flatMap(({ id }) => batch.jobFiles.get(id) ?? []);
  }

  /**
   * Starts again what failed of an ended run, on those files alone, as it
   * was started; answers with the new run's id. Not twice: the first, if
   * nothing of it worked, gives way to the new one.
   */
  retry(id: string): string {
    const batch = this.batches.find((one) => one.id === id);
    if (!batch || !canRetry(batch)) throw new Error('That can’t be done now');
    const paths = this.failedFiles(batch);
    // Not yet told it worked, as nothing of it did: the new run tells it.
    const { worked } = batch;
    const again = this.start(
      {
        ...batch.start,
        paths,
        label:
          paths.length === 1
            ? displayName(path.basename(paths[0]))
            : filesOf(paths.length),
      },
      worked ? { worked } : {},
    );
    delete batch.worked;
    batch.retried = true;
    if (endedOf(batch).every(({ status }) => status === 'failed')) {
      this.drop(batch);
    } else this.deps.changed();
    return again;
  }

  /**
   * What a run's tool opens with to change its settings: the files it ran
   * on (those that failed, if it failed), and the values it ran with, all
   * as main recorded them.
   */
  settingsOf(id: string): { toolId: string; paths: string[]; values: Values } {
    const batch = this.batches.find((one) => one.id === id);
    if (!batch?.ended) throw new Error('That can’t be done now');
    const failed = this.failedFiles(batch);
    const worked = endedOf(batch).some(({ status }) => status === 'done');
    return {
      toolId: batch.toolId,
      paths: !worked && failed.length > 0 ? failed : [...batch.paths],
      values: { ...batch.values },
    };
  }

  /** A row handed out, as the page has it, if it is still offered. */
  itemOf(itemId: string): LauncherItem | null {
    const row = this.rowOf(itemId);
    const batch = row && this.batches.find(({ id }) => id === row.id);
    return batch ? finishedItem(this.finishedOf(batch, row.outputs)) : null;
  }

  /** Puts a run's row away for good. */
  dismiss(itemId: string): void {
    const batch = this.batches.find((one) => runItemId(one.id) === itemId);
    this.handed.delete(itemId);
    if (batch) this.drop(batch);
  }

  /**
   * The launcher has closed: the cards it showed the end of go, their runs
   * staying a while as rows; rows it showed are seen; and what was handed
   * out can't be named again. Those past their ten minutes go for good.
   */
  closed(): void {
    const now = (this.deps.now ?? Date.now)();
    this.handed.clear();
    for (const batch of this.batches) {
      if (batch.seen) batch.carded = false;
      if (batch.rowShown) batch.rowSeen = true;
    }
    this.batches = this.batches.filter(
      ({ carded, endedAt }) =>
        carded || (endedAt !== undefined && now - endedAt <= FINISHED_MS),
    );
  }

  /** Forgets every run that has ended, and what was handed out: the
   *  launcher was turned off, or reset. Those under way go on, in History,
   *  but are no longer shown. */
  forget(): void {
    this.handed.clear();
    this.batches = [];
    this.offer = null;
  }

  /**
   * What two runs done one after the other, the second on what the first
   * made, are offered as for these files: "Do the same again: Mute Video,
   * then Compress". Only for files of the same kind that weren't among
   * those two runs', and only while both tools still run as they did.
   */
  againFor(kind: FileKind, paths: readonly string[]): string | null {
    const offer = this.offer;
    if (!this.deps.chains) return null;
    if (!offer || offer.kind !== kind || paths.length === 0) return null;
    if (paths.some((file) => offer.files.has(file))) return null;
    const first = this.stepTitle(offer.first);
    const second = this.stepTitle(offer.second);
    if (!first || !second) return null;
    return `Do the same again: ${first}, then ${second}`;
  }

  /**
   * Runs the two offered again on these files, as one run of two steps:
   * each file goes through both, and only what the second makes is kept.
   * Each step's values are worked out as they would be now, the files'
   * own facts for the first.
   */
  startAgain(start: Omit<QuickStart, 'toolId'>, kind: FileKind): string {
    const offer = this.offer;
    const chains = this.deps.chains;
    const title = this.againFor(kind, start.paths);
    if (!offer || !chains || title === null) {
      throw new Error('That isn’t offered any more');
    }
    const steps = [offer.first, offer.second].map((step, at) => {
      const options = this.deps.queue.optionsOf(step.toolId);
      const values = this.valuesFor({
        ...step,
        ...(at === 0 && start.facts && { facts: start.facts }),
      });
      if (!options || !values) throw needsPage();
      return { toolId: step.toolId, values: recipeValues(options, values) };
    });
    const name = title.replace(/^Do the same again: /, '');
    const recipe: Recipe = {
      v: RECIPE_VERSION,
      id: '',
      name,
      accepts: [kind],
      steps,
      end: { save: start.place === 'beside' ? 'beside' : 'settings' },
    };
    const paths = [...start.paths];
    const runId = chains.start(recipe, { paths });
    return this.chainBatch(runId, {
      first: { ...offer.first, ...start, paths },
      lastTool: offer.second.toolId,
      name,
      label: start.label,
      paths,
      values: steps[0].values,
    });
  }

  /**
   * Runs a kept recipe on files main holds, with what was asked for this
   * run, as one run with one card, as two steps done again are. Throws why
   * it can't start, and then nothing has.
   */
  startRecipe(
    recipe: Recipe,
    start: {
      paths: readonly string[];
      asked?: readonly (Values | undefined)[];
      label?: string;
    },
  ): string {
    const chains = this.deps.chains;
    const [first] = recipe.steps;
    if (!chains || !first) throw new Error('Recipes can’t be run now');
    const paths = [...start.paths];
    const runId = chains.start(recipe, {
      paths,
      ...(start.asked && { asked: start.asked }),
      recipeId: recipe.id,
    });
    return this.chainBatch(runId, {
      first: { toolId: first.toolId, paths },
      lastTool: recipe.steps.at(-1)?.toolId ?? first.toolId,
      name: recipe.name,
      // Its card is titled by the recipe, running and ended alike:
      // "Pictures for the Web on Capture.png".
      words: { doing: `${recipe.name} on`, done: `${recipe.name} on` },
      label: start.label,
      paths,
      values: first.values,
    });
  }

  /** The card of a run the recipe runner has started: its one job is that
   *  run, by the run's id. Never tried again as one tool would be. */
  private chainBatch(
    runId: string,
    run: {
      first: QuickStart;
      lastTool: string;
      name: string;
      /** Its card's words; "Working on" and "Finished" if not given. */
      words?: { doing: string; done: string };
      label?: string;
      paths: string[];
      values: Values;
    },
  ): string {
    const { paths } = run;
    const label =
      run.label ??
      (paths.length === 1
        ? displayName(path.basename(paths[0]))
        : filesOf(paths.length));
    const job: ToolJob = {
      id: runId,
      toolId: run.lastTool,
      input: label,
      status: 'queued',
      progress: null,
      outputs: [],
      createdAt: (this.deps.now ?? Date.now)(),
    };
    const batch: Batch = {
      id: randomUUID(),
      startedAt: (this.deps.now ?? Date.now)(),
      toolId: run.first.toolId,
      label,
      words: run.words ?? { doing: 'Working on', done: 'Finished' },
      action: run.name,
      named: run.name,
      jobs: new Map([[runId, job]]),
      waiting: new Set([runId]),
      outputs: [],
      saved: [],
      folders: [],
      owned: [],
      ownedMade: new Map(),
      ended: false,
      seen: false,
      carded: true,
      rowShown: false,
      rowSeen: false,
      paths,
      inputs: new Map(paths.map((file) => [file, null])),
      jobFiles: new Map([[runId, paths]]),
      start: run.first,
      values: run.values,
      // Tried again, it would be its first step alone.
      retried: true,
      made: new Map(),
      madeBy: new Map(),
      looking: [],
      undone: false,
      chain: true,
    };
    this.lookAt(batch, paths, batch.inputs);
    this.batches = [batch, ...this.batches];
    this.keepFew();
    this.deps.changed();
    // Several tools, one after another: no one tool is named.
    this.tell({
      kind: 'started',
      id: batch.id,
      paths: [...paths],
      follow: { recipe: runId },
    });
    return batch.id;
  }

  /** A run of two steps has moved on: its card follows it as it would a
   *  job's. */
  private chainUpdated(run: RecipeRunView): void {
    const batch = this.batchOf(run.id);
    const job = batch?.jobs.get(run.id);
    if (!batch || !job) return;
    const updated = recipeRunJob(run, job);
    batch.jobs.set(run.id, updated);
    const { status } = updated;
    if (status === 'running') return this.deps.changed();
    batch.outputs.push(...run.results);
    batch.madeBy.set(run.id, [...run.results]);
    batch.saved.push(...run.results.map((_, at) => run.saved?.[at]));
    // One stopped on purpose leaves the clipboard and Finder alone.
    if (
      run.state !== 'cancelled' &&
      run.results.length > 0 &&
      run.then.length > 0
    ) {
      this.deps.deliver?.(run.then, run.results);
    }
    this.lookAt(batch, run.results, batch.made);
    this.leave(batch, run.id);
  }

  /** Notes in `as` what each of `files` is now, for Undo, keeping what was
   *  noted before of one that is gone; the run's `looking` holds it until
   *  it is in. Looks are noted in the order they were asked for, so a slow
   *  one from the start never replaces what was there at the end. */
  private lookAt(
    batch: Batch,
    files: readonly string[],
    as: Map<string, Fingerprint | null>,
  ): void {
    const { look } = this.deps;
    if (!look) return;
    const before = batch.looking.at(-1);
    batch.looking.push(
      Promise.all(
        files.map(async (file) => {
          const found = await look(file).catch(() => null);
          await before;
          as.set(file, found ?? as.get(file) ?? null);
        }),
      ).then(() => undefined),
    );
  }

  /** A step's name: its choice's title, or its tool's action. */
  private stepTitle({ toolId, choice }: Step): string | null {
    const launch = this.deps.launchOf(toolId);
    if (!launch || !this.can(toolId)) return null;
    if (choice === undefined) return launch.action;
    return launch.choices?.find(({ id }) => id === choice)?.title ?? null;
  }

  /** Does what was asked to one, by names from the page, which is untrusted.
   *  Answers with the files it is about. A run that has gone on over a
   *  minute is cancelled only when asked twice. */
  act(id: unknown, action: unknown): QuickAct {
    // Only a card the panel shows now: nothing named in an earlier show
    // can be acted on once it has hidden.
    const batch = this.deps.visible()
      ? this.batches.find((one) => one.id === id && one.carded)
      : undefined;
    const shown = batch && show(batch);
    const asked = shown && quickJobAsks(shown).find((one) => one === action);
    if (!batch || !asked) throw new Error('That can’t be done now');
    if (asked === 'session') {
      if (!batch.session) throw new Error('That can’t be done now');
      return {
        action: asked,
        files: [],
        session: { toolId: batch.toolId, id: batch.session },
      };
    }
    // Tried again by `retry`, or opened: the caller says which, as one
    // whose toolkit is missing opens, where that is installed.
    if (asked === 'retry' || asked === 'settings') {
      return { action: asked, files: [], settings: this.settingsOf(batch.id) };
    }
    if (asked === 'cancel') {
      const ran = (this.deps.now ?? Date.now)() - batch.startedAt;
      if (ran > CANCEL_ASKS_MS && !this.confirm.ask(`cancel ${batch.id}`)) {
        return {
          action: asked,
          files: [],
          ask: cancelQuestion(shown.title, ran),
        };
      }
      batch.cancelled = true;
      for (const jobId of batch.waiting) {
        if (batch.chain) this.deps.chains?.cancel(jobId);
        else this.deps.queue.cancel(jobId);
      }
    } else if (asked !== 'background' && asked !== 'copy') {
      // Opened, shown or put away: no more to say of it. Its text copied,
      // it stays, to be opened or shown too.
      this.drop(batch);
    }
    return { action: asked, files: [...batch.outputs] };
  }

  /** At most KEPT_RUNS: the oldest that have ended go first. */
  private keepFew(): void {
    while (this.batches.length > KEPT_RUNS) {
      const at = this.batches.findLastIndex(({ ended }) => ended);
      if (at === -1) return;
      this.batches.splice(at, 1);
    }
  }

  private batchOf(jobId: string): Batch | undefined {
    return this.batches.find(({ waiting }) => waiting.has(jobId));
  }

  private drop(batch: Batch): void {
    this.batches = this.batches.filter((one) => one !== batch);
    this.deps.changed();
  }

  private update(job: ToolJob): void {
    this.starting?.set(job.id, job);
    const batch = this.batchOf(job.id);
    if (!batch) return;
    batch.jobs.set(job.id, job);
    if (job.status === 'queued' || job.status === 'running') {
      this.deps.changed();
      return;
    }
    const outputs = this.deps.queue.outputsOf(job.id);
    batch.outputs.push(...outputs);
    batch.madeBy.set(job.id, [...outputs]);
    // Every output of a job is saved in the one place its job chose.
    const place: SavedPlace | undefined = job.savedTo && {
      savedTo: job.savedTo,
      ...(job.savedWhy && { savedWhy: job.savedWhy }),
    };
    batch.saved.push(...outputs.map(() => place));
    batch.folders.push(...(this.deps.queue.foldersOf?.(job.id) ?? []));
    const owned = this.deps.queue.ownedFoldersOf?.(job.id) ?? [];
    batch.owned.push(...owned);
    // What each is as it ends, so Undo can tell it is still the run's own.
    this.lookAt(batch, outputs, batch.made);
    if (owned.length > 0) this.lookAt(batch, owned, batch.ownedMade);
    this.leave(batch, job.id);
  }

  /**
   * ⌘Z: undoes the newest run, if it ended within the last ten seconds;
   * after that, only its row in ⌘K can. Says what was done.
   */
  async undoLatest(): Promise<string> {
    return (await this.undoNewest()).said;
  }

  /** As undoLatest, with how many files went to the Trash, how many were
   *  left, and how many of those as another run's too, not changed: what
   *  the log says of it, which names no file. */
  async undoNewest(): Promise<{
    said: string;
    moved: number;
    left: number;
    theirs: number;
  }> {
    const newest = this.forKey();
    return newest
      ? this.undo(newest)
      : { said: undoNote(0, 0), moved: 0, left: 0, theirs: 0 };
  }

  /**
   * The run ⌘Z would undo now, by the id its card has, and the last moment
   * it would; null for none. The same run undoLatest takes, and only if
   * Undo would have something of it to move: not one being undone, nor one
   * that made nothing. Changes nothing.
   */
  undoable(): { runId: string; until: number } | null {
    const newest = this.forKey();
    if (
      !newest ||
      newest.endedAt === undefined ||
      newest.undone ||
      newest.outputs.length === 0 ||
      !this.deps.look ||
      !this.deps.trash
    ) {
      return null;
    }
    return { runId: newest.id, until: newest.endedAt + UNDO_KEY_MS };
  }

  /** The newest run to have ended, if it did within ⌘Z's ten seconds and
   *  the panel shows; null otherwise. */
  private forKey(): Batch | null {
    // Only for the person, with the panel there to say what was done.
    if (!this.deps.visible()) return null;
    const now = (this.deps.now ?? Date.now)();
    const newest = this.batches
      .filter(({ ended }) => ended)
      .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0];
    if (
      !newest ||
      newest.endedAt === undefined ||
      now - newest.endedAt > UNDO_KEY_MS
    ) {
      return null;
    }
    return newest;
  }

  /** Undo from the row of a run that ended lately, handed out this show:
   *  what was done, and whether it takes reading, as it says what was left
   *  and why. */
  undoRow(
    itemId: string,
  ): Promise<{ said: string; slow: boolean; whole: boolean }> {
    const row = this.rowOf(itemId);
    const batch = row && this.batches.find(({ id }) => id === row.id);
    if (!batch) throw new Error('That isn’t offered any more');
    // A note that says what was left and why is read to its end, as ⌘Z's
    // is: shown whole, and a little longer.
    return this.undo(batch).then(({ said, left }) => ({
      said,
      slow: left > 0,
      whole: left > 0,
    }));
  }

  /**
   * Moves to the Trash what a run made: only the files it recorded making,
   * unchanged since, never a file a run was run on nor one another run
   * made; the rest are left, and said. Once: a second Undo does nothing.
   * The run is then put away.
   */
  private async undo(
    batch: Batch,
  ): Promise<{ said: string; moved: number; left: number; theirs: number }> {
    const { look, trash } = this.deps;
    if (batch.undone || !look || !trash) {
      return { said: undoNote(0, 0), moved: 0, left: 0, theirs: 0 };
    }
    batch.undone = true;
    // One that ends from here on isn't waited for, so it is weighed as one
    // still under way: its last look may not be in.
    const ended = new Set(this.batches.filter((one) => one.ended));
    // Every run's look at what it was run on and at what it made, this
    // one's and the others', is in before their claims are weighed.
    await Promise.all(this.batches.flatMap(({ looking }) => looking));
    const now = new Map(
      await Promise.all(
        batch.outputs.map(
          async (file) => [file, await look(file).catch(() => null)] as const,
        ),
      ),
    );
    // Another run claims a file only while it is still as that run left
    // or took it, so a run saved under the names of an earlier one's
    // results or files, gone or replaced since, can be undone.
    const rest = this.batches.filter((one) => one !== batch);
    const originals = originalsOf({
      made: batch.outputs,
      now,
      own: batch.paths,
      others: rest.map((one) => takenBy(one.inputs, ended.has(one))),
    });
    const others = claimedByOthers({
      made: batch.outputs,
      now,
      others: rest.map(({ made }) => made),
    });
    const plan = undoPlan({
      made: batch.outputs,
      recorded: batch.made,
      now,
      originals,
      others,
    });
    let moved = 0;
    const gone = new Set<string>();
    for (const file of plan.trash) {
      try {
        await trash(file);
        moved += 1;
        gone.add(file);
      } catch (error) {
        console.warn('[launcher] Couldn’t move a file to the Trash:', error);
      }
    }
    // A folder the run owned whole (an HTML page's pictures) goes with its
    // files, whatever it holds; a folder it made for its files goes too,
    // once they have left it empty: never one that something else is in,
    // nor any it didn't make.
    if (moved > 0) {
      await this.trashOwned(batch);
      await this.trashEmptied(batch.folders);
    }
    // What is left is what is still there and wasn't moved: a file the
    // person put in the Trash or deleted since isn't left, and isn't said.
    // The one file left is named, as the person knows it.
    const leftFiles = [...new Set(batch.outputs)].filter(
      (file) => !gone.has(file) && now.get(file) !== null,
    );
    const left = leftFiles.length;
    // Those left as another run's are said so, never as changed: they
    // are as this run left them.
    const theirs = new Set(plan.theirs);
    const changedFiles = leftFiles.filter((file) => !theirs.has(file));
    const theirsFiles = leftFiles.filter((file) => theirs.has(file));
    const nameOf = (files: readonly string[]) =>
      files.length === 1 ? displayName(path.basename(files[0])) : undefined;
    const name = nameOf(changedFiles);
    const also = { count: theirsFiles.length, name: nameOf(theirsFiles) };
    // Nothing could go (its files are being run on, say): it stays, to be
    // undone later.
    if (moved === 0) {
      batch.undone = false;
      return {
        said: undoNote(0, left, name, also),
        moved,
        left,
        theirs: also.count,
      };
    }
    this.drop(batch);
    // History no longer says its tool's word of a job whose results are
    // gone; one with a result still there keeps saying what it made.
    const undone = undoneJobs(batch, leftFiles);
    if (batch.session && undone.length > 0) {
      try {
        this.deps.undone?.(undone);
      } catch (error) {
        console.error('[launcher] History wasn’t told of an undo:', error);
      }
    }
    this.tell({
      kind: 'undone',
      id: batch.id,
      moved,
      left,
      ...(also.count > 0 && { theirs: also.count }),
    });
    return {
      said: undoNote(moved, left, name, also),
      moved,
      left,
      theirs: also.count,
    };
  }

  /** Moves to the Trash the folders a run owned whole that are still the
   *  very ones it made: never a link, nor another folder, put in one's
   *  place. */
  private async trashOwned({ owned, ownedMade }: Batch): Promise<void> {
    const { look, realFolder, trash } = this.deps;
    if (!look || !realFolder || !trash) return;
    for (const folder of new Set(owned)) {
      try {
        const was = ownedMade.get(folder);
        const now = await look(folder);
        if (!was || !now || !stillMade(was, now)) continue;
        if (await realFolder(folder)) await trash(folder);
      } catch (error) {
        console.warn('[launcher] Couldn’t move a folder to the Trash:', error);
      }
    }
  }

  /** Moves to the Trash those of `folders` that are now empty. */
  private async trashEmptied(folders: readonly string[]): Promise<void> {
    const { emptyFolder, trash } = this.deps;
    if (!emptyFolder || !trash) return;
    for (const folder of new Set(folders)) {
      try {
        if (await emptyFolder(folder)) await trash(folder);
      } catch (error) {
        console.warn('[launcher] Couldn’t move a folder to the Trash:', error);
      }
    }
  }

  private leave(batch: Batch, jobId: string): void {
    batch.waiting.delete(jobId);
    if (batch.waiting.size > 0) return this.deps.changed();
    // Nothing left but what was cancelled, on purpose.
    if (endedOf(batch).length === 0) return this.drop(batch);
    // A job may have waited long for its turn, and its file been replaced
    // meanwhile: what the run took is what is there as it ends.
    this.lookAt(batch, batch.paths, batch.inputs);
    batch.ended = true;
    batch.endedAt = (this.deps.now ?? Date.now)();
    // Kept until something of it has worked, for a run that tries again.
    const { worked } = batch;
    if (worked && endedOf(batch).some(({ status }) => status === 'done')) {
      delete batch.worked;
      try {
        worked();
      } catch (error) {
        console.error('[launcher] A run’s use wasn’t learnt:', error);
      }
    }
    if (!this.deps.visible()) {
      const { title, detail } = show(batch);
      this.deps.notify({
        title,
        body: detail,
        outputs: [...batch.outputs],
        ms: batch.endedAt - batch.startedAt,
      });
    }
    this.deps.changed();
  }

  /** Tells whoever follows runs of one: a listener's mistake changes
   *  nothing of the run or of what the launcher shows. */
  private tell(event: QuickRunEvent): void {
    try {
      this.deps.told?.(event);
    } catch (error) {
      console.error('[launcher] A run’s news wasn’t passed on:', error);
    }
  }
}

/**
 * The jobs of a run that Undo took back, `left` being those of its results
 * still there afterwards: each job that made something, none of which is
 * left. A result the person had deleted already isn't there, so it holds
 * nothing back. A job that made nothing (it failed, was cancelled, or
 * saved nothing) has nothing to take back: it goes with the rest only
 * when every job that made something was undone, and so never makes a run
 * undone in part look undone whole.
 */
function undoneJobs(batch: Batch, left: readonly string[]): string[] {
  const still = new Set(left);
  const ids = [...batch.jobs.keys()];
  const made = ids.filter((id) => (batch.madeBy.get(id) ?? []).length > 0);
  const undone = made.filter((id) =>
    (batch.madeBy.get(id) ?? []).every((file) => !still.has(file)),
  );
  return undone.length === made.length ? ids : undone;
}

/**
 * A recipe's run as the one job a launcher card shows it as: how it stands,
 * what a step is doing while its progress can't move, what it saved and how
 * large, and why its results went where they did, then what failed. `job` is
 * that card's job as it was.
 */
export function recipeRunJob(run: RecipeRunView, job: ToolJob): ToolJob {
  const [failed] = run.failed;
  const status: ToolJob['status'] =
    run.state === 'running'
      ? 'running'
      : run.state === 'cancelled'
        ? 'cancelled'
        : run.results.length > 0 || !failed
          ? 'done'
          : 'failed';
  // Why the results were saved where they were, then what failed: where
  // they went is said first, so a line cut short still says it.
  const note =
    [
      status === 'done' ? run.note : undefined,
      failed && status === 'done'
        ? `${filesOf(run.failed.length)} failed. ${failed.file}: ${failed.error}`
        : undefined,
    ]
      .filter(Boolean)
      .join(' ') || undefined;
  // How large what it saved is, as a tool's own run says it.
  const sizes =
    run.sizes?.length === run.results.length && run.results.length > 0
      ? run.sizes
      : undefined;
  // What a step was doing goes once the run no longer says it.
  const { step: _passed, ...rest } = job;
  return {
    ...rest,
    status,
    progress: status === 'running' ? run.progress : null,
    ...(status === 'running' && run.doing && { step: run.doing }),
    outputs: run.results.map((file) => path.basename(file)),
    ...(sizes && {
      outputSize: sizes.reduce((total, size) => total + size, 0),
    }),
    ...(status === 'failed' && { error: failed?.error }),
    ...(note && { note }),
  };
}

/** A step as it was started, without its files. */
const stepOf = ({ toolId, choice, typed }: QuickStart): Step => ({
  toolId,
  ...(choice !== undefined && { choice }),
  ...(typed && { typed }),
});

/** The kind they all are, by their names, or "file". */
function kindsOfFiles(paths: readonly string[]): FileKind {
  const kinds = paths.map((file) => kindOf(path.basename(file)));
  return kinds.every((kind) => kind === kinds[0])
    ? (kinds[0] ?? 'file')
    : 'file';
}

/** What a run's row says of its results when some of them have gone since
 *  it ended: "1 of 2 files left". */
const keptSaid = (kept: number, made: number) =>
  `${kept} of ${filesOf(made)} left`;

/** A run as its row needs it. */
type FinishedRunOf = ReturnType<typeof asFinished>;

/**
 * A run as its row needs it, `kept` being those of its results still
 * there; what it made can be undone if `undoable`. A row whose results
 * have partly gone says how many are left, in place of what was saved,
 * unless something of it failed, which is said first.
 */
function asFinished(batch: Batch, kept: readonly string[], undoable = false) {
  const shown = show(batch);
  const { state, title } = shown;
  const made = Math.min(shown.made, kept.length);
  const failed = [...batch.jobs.values()].some(
    ({ status }) => status === 'failed',
  );
  const detail =
    made > 0 && made < batch.outputs.length && !failed
      ? keptSaid(made, batch.outputs.length)
      : shown.detail;
  return {
    id: batch.id,
    title,
    detail,
    state: state === 'failed' ? ('failed' as const) : ('done' as const),
    made,
    endedAt: batch.ended ? (batch.endedAt ?? 0) : Number.NEGATIVE_INFINITY,
    carded: batch.carded || !batch.ended,
    seen: batch.rowSeen,
    retry: canRetry(batch),
    undo: undoable && !batch.undone && batch.outputs.length > 0,
    // Worked, and had nothing to save: said so, never as failed.
    ...(state !== 'failed' &&
      batch.outputs.length === 0 && { nothing: true as const }),
  };
}

/** Whether what failed of a run can be tried again: once, after it ended. */
const canRetry = (batch: Batch) =>
  batch.ended &&
  !batch.retried &&
  [...batch.jobs.values()].some(({ status }) => status === 'failed');

const endedOf = ({ jobs }: Batch) =>
  [...jobs.values()].filter(
    ({ status }) => status === 'done' || status === 'failed',
  );

/** What a run is doing, for a tool without words of its own: "Trimming". */
function doingOf(action: string): string {
  const doing = action.includes(' ') ? 'Working' : progressive(action);
  return doing === 'Working' ? 'Working on' : doing;
}

const filesOf = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`;

function show(batch: Batch): QuickJob {
  const { id, toolId, label, outputs, ended, endedAt } = batch;
  const saved = batch.saved.filter((place) => place !== undefined);
  return {
    id,
    toolId,
    label,
    ...(ended ? showEnded(batch) : showRunning(batch)),
    made: ended ? outputs.length : 0,
    ...(ended &&
      saved.length > 0 &&
      saved.length === outputs.length && {
        saved: saved.map((place) => ({ ...place })),
      }),
    ...(endedAt !== undefined && { endedAt }),
    ...(batch.session && { opens: true as const }),
    ...(canRetry(batch) && { retry: true as const }),
    ...(ended && allText(outputs) && { copies: true as const }),
  };
}

type Shown = Omit<
  QuickJob,
  | 'id'
  | 'made'
  | 'toolId'
  | 'label'
  | 'endedAt'
  | 'retry'
  | 'opens'
  | 'copies'
  | 'saved'
>;

function showRunning({ words, jobs, waiting }: Batch): Shown {
  const { doing } = words;
  const all = [...jobs.values()];
  const [only] = all;
  // One unknown leaves the whole unknown only if it is all there is.
  const known = all.some(
    ({ status, progress }) => status !== 'running' || progress !== null,
  );
  const total = all.reduce(
    (sum, { status, progress }) =>
      sum +
      (status === 'queued' || status === 'running' ? (progress ?? 0) : 100),
    0,
  );
  const started = all.some(({ status }) => status !== 'queued');
  const progress =
    started && known && all.length > 0 ? Math.round(total / all.length) : null;
  return {
    title:
      all.length === 1
        ? `${doing} ${only.input}`
        : `${doing} ${filesOf(all.length)}`,
    // Under how far it is, what a job still going is doing while its
    // progress can't move, or else that it can take a while, once any of
    // its jobs still going has found work that can.
    detail: withLine(
      !started
        ? 'Waiting for other work to finish'
        : all.length > 1
          ? `${all.length - waiting.size} of ${all.length} done`
          : progress === null
            ? 'Starting…'
            : `${progress}%`,
      all.find(({ status, step }) => status === 'running' && step)?.step ??
        (all.some(({ status, slow }) => status === 'running' && slow)
          ? TAKES_MINUTES
          : null),
    ),
    state: 'running',
    progress,
  };
}

function showEnded(batch: Batch): Shown {
  const { words, action, named } = batch;
  const ended = endedOf(batch);
  const did = ended.filter(({ status }) => status === 'done');
  const failed = ended.length - did.length;
  const { state, detail } = endedDetail({
    jobs: ended,
    outputs: batch.outputs,
    saved: batch.saved,
    smaller: action === 'Compress',
  });
  if (did.length === 0) {
    return { title: `${action} failed`, detail, state, progress: null };
  }
  // The files that worked, by name, so two runs of one tool on different
  // files don't read alike.
  const files = namesSaid(did.map(({ input }) => input));
  const beside = failed > 0 ? `, ${failed} failed` : '';
  // A run that saved nothing did nothing its verb could claim (a file made
  // no smaller wasn't compressed): its title names its tool and its files,
  // and the line under it says why, once.
  const title =
    batch.outputs.length === 0
      ? `${named ? `${named}: ` : ''}${files}${beside}`
      : `${words.done} ${files}${beside}`;
  return { title, detail, state, progress: null };
}

/** Said of several files that all worked and saved nothing, where their
 *  notes don't share one reason to say instead. */
const NOTHING_NEEDED = 'Nothing needed saving.';

/**
 * Why the jobs of a run that worked saved nothing, said once: the one
 * job's own note; of several, the note they all share, as it is said of
 * several; NOTHING_NEEDED where they share none.
 */
function nothingSavedWhy(worked: readonly ToolJob[]): string {
  const [first] = worked;
  if (worked.length === 1) return first.note ?? '';
  const shared =
    first?.note && worked.every(({ note }) => note === first.note)
      ? first.note
      : null;
  return shared ? saidOfSeveral(shared) : NOTHING_NEEDED;
}

/** What a run had come to once every job of it ended: its jobs that were
 *  done or failed (none cancelled), what they made in order, where each
 *  was saved, and whether its tool makes files smaller. */
export interface RunEnd {
  jobs: readonly ToolJob[];
  outputs: readonly string[];
  saved: readonly (SavedPlace | undefined)[];
  smaller: boolean;
}

/**
 * The line said of a run that has ended, and whether it failed: what it
 * saved, how large, and where, or what went wrong. The launcher's card and
 * anything that follows the same jobs say it alike.
 */
export function endedDetail({ jobs, outputs, saved, smaller }: RunEnd): {
  state: 'done' | 'failed';
  detail: string;
} {
  const failed = jobs.filter(({ status }) => status === 'failed');
  const worked = jobs.length - failed.length;
  const [first] = failed;
  const why = first && failedSaid(first.input, first.error);
  if (worked === 0) {
    return {
      state: 'failed',
      detail: failed.length > 1 ? `${filesOf(failed.length)}. ${why}` : why,
    };
  }
  // What was saved, in size: "61 MB, 75% smaller" for one that makes files
  // smaller.
  const sizes =
    outputs.length > 0
      ? sizesSaid(
          jobs.filter(
            ({ status, outputs: made }) => status === 'done' && made.length > 0,
          ),
          { smaller },
        )
      : null;
  // Saved in the save folder because Save Results says so: the folder is
  // named, as nothing else says where the files went.
  const folderSaid = bySetting(saved) ? ` in the ${SAVE_FOLDER_NAME}` : '';
  // Saved away from the originals for a reason worth saying: where and why
  // come first, so a card cut short by a long name still says them.
  const away = savedAwaySaid(saved);
  if (jobs.length === 1) {
    const [only] = jobs;
    if (away && outputs.length > 0) {
      return {
        state: 'done',
        // Its note's own word of where they went is said by the line, once.
        detail: withLine(
          away,
          [
            `Saved as ${outputs.map((file) => path.basename(file)).join(', ')}${sizes ? ` (${sizes})` : ''}.`,
            withoutWhere(only.note),
          ]
            .filter(Boolean)
            .join(' '),
        ),
      };
    }
    return {
      state: 'done',
      // A run can end with nothing to save (already as small as it gets),
      // and its note says why. Where it went, if its note doesn't say so
      // already, on a line of its own.
      detail: withLine(
        outputs.length > 0
          ? savedWithNote(
              `Saved as ${outputs.map((file) => path.basename(file)).join(', ')}${sizes ? ` (${sizes})` : ''}${saysWhere(only.note) ? '' : folderSaid}`,
              only.note,
            )
          : (only.note ?? ''),
        saysWhere(only.note) ? null : away,
      ),
    };
  }
  // Where nothing was saved, why comes first: beside a failure too, as
  // nothing else says what became of the files that worked.
  const nothing =
    outputs.length === 0
      ? nothingSavedWhy(jobs.filter(({ status }) => status === 'done'))
      : '';
  const said = first
    ? [nothing, `${failed.length} failed. ${why}`].filter(Boolean).join(' ')
    : outputs.length > 0
      ? sizes
        ? `All saved${folderSaid}: ${sizes}.`
        : `All saved${folderSaid}.`
      : nothing;
  return {
    state: 'done',
    // No job's note is shown here, so where they went is always said, and
    // first, as a failure's name can be long.
    detail: away ? withLine(away, said) : said,
  };
}

/**
 * What is said of a file whose run failed: its error after its name, or
 * its error alone where that names the file already ("No text was found
 * in scan.png."), so the name isn't said twice.
 */
function failedSaid(input: string, error: string | undefined): string {
  const said = error ?? 'Something went wrong.';
  // The name as a word of its own: "a.png" isn't named by "data.png".
  const named = new RegExp(
    `(^|[\\s‘“"(])${input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[\\s.,:;!?’”")])`,
  );
  return input && named.test(said) ? said : `${input}: ${said}`;
}

/** `detail` with `line` under it, if there is one: part of the same text,
 *  so whatever reads the result reads it too. */
const withLine = (detail: string, line: string | null): string =>
  line ? (detail ? `${detail}\n${line}` : line) : detail;

/** Whether every result of a run is known to be in the save folder because
 *  Save Results says so: none where nothing was saved, or where any result
 *  went elsewhere or for another reason. */
const bySetting = (saved: readonly (SavedPlace | undefined)[]): boolean =>
  saved.length > 0 &&
  saved.every(
    (place) =>
      place?.savedTo === 'download-folder' && place.savedWhy === 'setting',
  );

/** What is said of a run whose results went to the save folder though Save
 *  Results says beside the original, for more than one reason. */
export const SOME_SAVED_AWAY = `Some were saved in your ${SAVE_FOLDER_NAME}, not beside their originals.`;

/**
 * The line said of where a run's results went, when that isn't beside
 * their originals and the person didn't choose it: the one reason's line
 * when every result shares it, else that some went to the save folder.
 * None when every result is where the person would look.
 */
function savedAwaySaid(
  saved: readonly (SavedPlace | undefined)[],
): string | null {
  const lines = saved.map((place) => (place ? savedAwayLine(place) : null));
  const said = new Set(lines.filter((line) => line !== null));
  if (said.size === 0) return null;
  const [only] = said;
  return said.size === 1 && lines.every((line) => line === only)
    ? only
    : SOME_SAVED_AWAY;
}
