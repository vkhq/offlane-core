// SPDX-License-Identifier: GPL-3.0-or-later
// Runs a recipe: each step through the tools' own queue, on what the step
// before it made, so every run is the same job a tool's page would start.
// Each file goes down the steps on its own, so one failing never stops the
// others; a step that joins files (Merge, Images to PDF, Create Archive)
// waits for all of them and takes them together. One progress covers every
// step and file.
//
// Everything a run makes along the way is written in a folder of its own
// under `workDir`, which only this writes: only the last step's files are
// moved out of it, to where the recipe says, never over a file that is
// there, and the folder is deleted once the run has ended, however it ended.
// A core stopped half-way leaves that folder behind, and the next one
// deletes it as it starts (clearLeftovers), so no stray file outlives a
// restart. Undo moves to the Trash only what the run saved, unchanged since.
//
// No Electron import, so unit tests load it.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { readdir, rm, unlink } from 'node:fs/promises';
import path from 'node:path';

import { fileKindOf } from '../../shared/fileKinds';
import { RECIPE_KEPT_OUT } from '../../shared/folder/keptOut';
import {
  claimedByOthers,
  type Fingerprint,
  originalsOf,
  takenBy,
  undoPlan,
} from '../../shared/launcher/undo';
import { checkRecipe, type RecipeTools } from '../../shared/recipes/check';
import {
  nextFreeName,
  type RecipeRunView,
  resultNames,
  runProgress,
} from '../../shared/recipes/run';
import { recipeUseOf } from '../../shared/recipes/tools';
import type { SavedPlace } from '../../shared/saveTargets';
import type {
  Recipe,
  RecipeEnd,
  RecipeStep,
  Values,
} from '../../shared/recipes/types';
import type { ToolJob } from '../../shared/tools';
import { placeNew } from '../files';
import {
  CLEARED_NOTE,
  canWrite as canWriteDir,
  type SavedAway,
  type SavePlace,
} from '../tools/outputFolder';
import { savedPlaceOf } from '../tools/saveWhy';

/** What it needs of the tools' queue. */
export interface RunnerQueue {
  run(
    toolId: string,
    request: {
      files: string[];
      links: string[];
      values: unknown;
      saveDir?: string;
      step?: boolean;
    },
  ): ToolJob[];
  cancel(jobId: string): void;
  /** Takes an ended job off the queue's list: its files are the run's. */
  remove(jobId: string): void;
  outputsOf(jobId: string): string[];
  on(event: 'job-updated', listener: (job: ToolJob) => void): unknown;
}

export interface RecipeRunnerDeps {
  queue: RunnerQueue;
  /** The tools this core runs, which a recipe is checked against again. */
  tools: RecipeTools;
  /** The folder runs work in, which nothing else writes. */
  workDir: string;
  /** The save folder, as Settings says now. */
  saveDir: () => string;
  /** Where results go when the recipe leaves it to Settings. */
  savePlace?: () => SavePlace;
  /** Whether results can be written in a folder; a fake in tests. */
  canWrite?: (dir: string) => boolean;
  /** Whether a folder is one Offlane deletes files from by itself (its
   *  captures): never saved beside, as a tool's own run isn't. */
  cleared?: (dir: string) => boolean;
  /** Whether a folder is where Offlane keeps what is pasted or recorded
   *  for a while: never saved beside, as a tool's own run isn't. */
  temporary?: (dir: string) => boolean;
  /** Whether a folder is in Offlane's own part of its folder, where no
   *  recipe saves. None is without it. */
  inOfflaneSupport?: (dir: string) => boolean;
  /**
   * Takes one use of a tool from today's free uses, for each step on each
   * file; false once none is left, and that file goes no further. Every
   * use is allowed without this.
   */
  take?: (toolId: string) => boolean;
  /** What a file is now, not following a link; null if it is gone. */
  look?: (file: string) => Promise<Fingerprint | null>;
  /** Moves a file to the Trash: Electron's, or a fake in tests. */
  trash?: (file: string) => Promise<void>;
  /** Moves a result from the run's folder to `to`, which must not be
   *  there; throws EEXIST if it is. A fake in tests, for a full disk. */
  place?: (from: string, to: string) => Promise<void>;
  /** Told of each file a run saves for the person, right as it is saved,
   *  and when the run was started: noted where tools' results are, so folder
   *  rules and Settings › Storage know it as they know those. */
  noteSaved?: (file: string, since: number) => void;
  /** A run has ended: for History, once. */
  record?: (run: RecipeRunView) => void;
  now?: () => number;
}

/** Why a recipe's results go to the save folder rather than beside their
 *  file (see SavedAway). */
export type RecipeSavedAway = Extract<
  SavedAway,
  'setting' | 'temporary' | 'cleared' | 'unwritable'
>;

/** Where a run's results would go, for one of its files (see savesTo):
 *  beside it, in the save folder, or in the recipe's own folder. */
export type RecipeSavesTo = {
  input: string;
  to: 'beside' | 'download-folder' | 'recipe-folder';
  why?: RecipeSavedAway;
};

/** What a run is asked with: the files, and the values asked for. */
export interface RecipeStart {
  paths: readonly string[];
  /** By step, values for the options the recipe asks at each run. */
  asked?: readonly (Values | undefined)[];
  /** The kept recipe's id, if it is one. */
  recipeId?: string;
  /** Whose run it is, for a caller that may follow only its own: an AI
   *  app's connection. Never shown. */
  owner?: string;
  /** Its results are only for the caller, which keeps them in a folder of
   *  Offlane's own and deletes them: never noted as saved for the person. */
  forCaller?: boolean;
}

/** The most files one run takes, as a tool's run does. */
export const MAX_RECIPE_FILES = 1000;

/** The most ended runs kept, to be shown and undone. */
const KEPT_RUNS = 20;

/** What a file whose free uses for today are gone is told. */
export const LIMIT_REACHED =
  'Today’s free uses of this tool are used up. It can run again tomorrow.';

/** A job under way: how far it is, and what it says it is doing while that
 *  can't move, if anything. Let go of as the job ends, words and all. */
type LiveJob = { progress: number | null; doing?: string };

/** One line of files going down the steps: a file run on, or, after a
 *  join, every file that reached it. */
interface Chain {
  originals: string[];
  /** What the step it is at works on. */
  files: string[];
  /** The step it is at, from 0. */
  step: number;
  /** Its jobs under way at that step, with how far each is. */
  live: Map<string, LiveJob>;
  /** What its jobs at that step have made so far. */
  made: string[];
  ended: boolean;
  /** It ended with nothing to save. */
  failed: boolean;
}

interface Run {
  id: string;
  recipeId?: string;
  owner?: string;
  forCaller: boolean;
  name: string;
  steps: RecipeStep[];
  end: Recipe['end'];
  dir: string;
  chains: Chain[];
  files: number;
  results: string[];
  /** Where each of `results` was saved, and why, in the same order. */
  saved: SavedPlace[];
  failed: RecipeRunView['failed'];
  state: RecipeRunView['state'];
  /** Said once on the run's result: see RecipeRunView. */
  note?: string;
  cancelled: boolean;
  finishing: boolean;
  startedAt: number;
  endedAt?: number;
  /** Each result as it was once saved: what Undo checks. */
  made: Map<string, Fingerprint | null>;
  /** Each file it was run on as it was when the run ended, or as it
   *  started for one gone by then, for another run's Undo to tell it from
   *  a file made since under its name; null for one that couldn't be
   *  looked at. */
  inputs: Map<string, Fingerprint | null>;
  /** Settled once those have been looked at. */
  looked: Promise<void>;
  undone: boolean;
  /** Settled once the run has ended and cleaned up after itself. */
  done: Promise<void>;
  settle: () => void;
}

const isAbsoluteFile = (file: string) => {
  try {
    return path.isAbsolute(file) && statSync(file).isFile();
  } catch {
    return false;
  }
};

/** An error's words, without anything that names where a file is. */
const plainError = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOSPC') return 'There isn’t enough space on the disk.';
  if (code === 'EACCES' || code === 'EPERM') {
    return 'Offlane isn’t allowed to save there.';
  }
  return 'The result couldn’t be saved.';
};

/** The size of each result as it was saved, for its view: none until one
 *  is saved, and none where any of them couldn't be looked at. */
function sizesOf(run: Run): { sizes?: number[] } {
  const sizes = run.results.map((file) => run.made.get(file)?.size);
  if (sizes.length === 0 || sizes.some((size) => size === undefined)) {
    return {};
  }
  return { sizes: sizes as number[] };
}

/**
 * Moves `from` to `to`, never over a file there: it is put there too, by a
 * hard link or, across disks, a copy, then the old name let go. If that
 * fails, a file that was at `to` is still there (see placeNew).
 */
export async function placeFile(from: string, to: string): Promise<void> {
  await placeNew(from, to);
  await unlink(from).catch(() => {});
}

export class RecipeRunner extends EventEmitter<{
  'run-updated': [RecipeRunView];
}> {
  private runs: Run[] = [];
  private readonly byJob = new Map<string, { run: Run; chain: Chain }>();
  /** What each job ran on, until it ends. */
  private readonly jobInputs = new Map<string, string[]>();

  constructor(private readonly deps: RecipeRunnerDeps) {
    super();
    deps.queue.on('job-updated', (job) => this.update(job));
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // ---- Starting

  /**
   * Starts a recipe on files, checked again as it is now with the values
   * asked for this run: only options it asks for may be given. Every file
   * must be one it takes. Answers with the run's id; throws what is wrong,
   * and then nothing has started.
   */
  start(recipe: Recipe, start: RecipeStart): string {
    const { paths, asked = [] } = start;
    for (const [at, values] of asked.entries()) {
      const ask = recipe.steps[at]?.ask ?? [];
      if (values && Object.keys(values).some((key) => !ask.includes(key))) {
        throw new Error('That setting isn’t asked for at each run');
      }
    }
    const checked = checkRecipe(recipe, this.deps.tools, asked);
    if (!checked.ok) throw new Error(checked.problem.message);
    if (paths.length === 0) throw new Error('Nothing to work on.');
    if (paths.length > MAX_RECIPE_FILES) {
      throw new Error(
        `A recipe runs on ${MAX_RECIPE_FILES.toLocaleString('en-GB')} files at most`,
      );
    }
    for (const file of paths) {
      const name = path.basename(file) || 'that file';
      if (!isAbsoluteFile(file)) throw new Error(`Can’t read ${name}.`);
      if (!checked.recipe.accepts.includes(fileKindOf(name))) {
        throw new Error(`${checked.recipe.name} doesn’t take ${name}.`);
      }
    }
    this.checkOwnFolder(checked.recipe.end.save);
    const id = randomUUID();
    const dir = path.join(this.deps.workDir, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let settle = () => {};
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const inputs = new Map<string, Fingerprint | null>(
      paths.map((file) => [file, null]),
    );
    const run: Run = {
      id,
      ...(start.recipeId && { recipeId: start.recipeId }),
      ...(start.owner && { owner: start.owner }),
      forCaller: start.forCaller ?? false,
      name: checked.recipe.name,
      // A step's values are the recipe's with those asked for this run.
      steps: checked.recipe.steps.map((step, at) => ({
        ...step,
        values: { ...step.values, ...asked[at] },
      })),
      end: checked.recipe.end,
      dir,
      chains: paths.map((file) => ({
        originals: [file],
        files: [file],
        step: 0,
        live: new Map(),
        made: [],
        ended: false,
        failed: false,
      })),
      files: paths.length,
      results: [],
      saved: [],
      failed: [],
      state: 'running',
      cancelled: false,
      finishing: false,
      startedAt: this.now(),
      made: new Map(),
      inputs,
      looked: this.lookAt(inputs),
      undone: false,
      done,
      settle,
    };
    this.runs = [run, ...this.runs];
    this.keepFew();
    // A joining first step makes them one as the first is started, so the
    // lines are gone through as they were before any started.
    for (const chain of run.chains.slice()) {
      if (run.chains.includes(chain)) this.advance(run, chain);
    }
    this.changed(run);
    return id;
  }

  /** Notes what each of a run's files is now, for Undo, keeping what was
   *  noted before of one that is gone. */
  private async lookAt(inputs: Map<string, Fingerprint | null>): Promise<void> {
    const { look } = this.deps;
    if (!look) return;
    await Promise.all(
      [...inputs.keys()].map(async (file) => {
        const found = await look(file).catch(() => null);
        inputs.set(file, found ?? inputs.get(file) ?? null);
      }),
    );
  }

  /** Throws where a recipe's own folder can't be saved in now: a run of
   *  it isn't started. */
  private checkOwnFolder(save: RecipeEnd['save']): void {
    if (typeof save === 'object' && this.keptOut(save.folder)) {
      throw new Error(RECIPE_KEPT_OUT);
    }
    if (typeof save === 'object' && !this.writable(save.folder)) {
      throw new Error('The recipe’s folder isn’t there, or can’t be saved in');
    }
  }

  /**
   * Where a run of `recipe` on `paths` would save the results made from
   * each, in order, and why not beside it: chosen as the run chooses once
   * its results are made, by the same code. A recipe that joins its files
   * saves them where the first one's would go. Throws, as a run's start
   * would, where the recipe's own folder can't be saved in. Only folders
   * are looked at: nothing is made or written.
   */
  savesTo(recipe: Recipe, paths: readonly string[]): RecipeSavesTo[] {
    const { save } = recipe.end;
    this.checkOwnFolder(save);
    // Only a file's own folder is looked at, never one a bare name would
    // find from wherever the core was started.
    for (const file of paths) {
      if (!path.isAbsolute(file)) {
        throw new Error(`Can’t read ${path.basename(file) || 'that file'}.`);
      }
    }
    const joins = recipe.steps.some((step) => {
      const use = recipeUseOf(step.toolId);
      return 'joins' in use && Boolean(use.joins);
    });
    return paths.map((input) => {
      const { to, why } = this.placeFor(save, joins ? paths[0] : input);
      return { input, to, ...(why && { why }) };
    });
  }

  /**
   * Where a result made from `origin` goes and where that is, said as
   * savesTo says it: one answer for a run saving its results and a caller
   * only asking, so what is said before a run and of it once done always
   * agree.
   */
  private placeFor(
    save: RecipeEnd['save'],
    origin: string,
  ): ReturnType<RecipeRunner['destination']> & Pick<RecipeSavesTo, 'to'> {
    const chosen = this.destination(save, origin);
    const { dir } = chosen;
    const saveDir = this.deps.saveDir();
    let saveReal = saveDir;
    try {
      saveReal = realpathSync(saveDir);
    } catch {
      // Not there yet: none of the files can be in it.
    }
    return {
      ...chosen,
      to:
        typeof save === 'object' && dir === save.folder
          ? 'recipe-folder'
          : dir === saveDir || dir === saveReal
            ? 'download-folder'
            : 'beside',
    };
  }

  /** Whether results may be written in `dir`. */
  private writable(dir: string): boolean {
    return (this.deps.canWrite ?? canWriteDir)(dir);
  }

  /** The folder a step's files are made in, inside the run's own. */
  private stepDir(run: Run, step: number): string {
    const dir = path.join(run.dir, String(step + 1));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Starts a chain's next step, or ends it once there is none. */
  private advance(run: Run, chain: Chain): void {
    if (run.cancelled || chain.ended) return this.settle(run);
    if (chain.step >= run.steps.length) {
      chain.ended = true;
      return this.settle(run);
    }
    const step = run.steps[chain.step];
    const use = recipeUseOf(step.toolId);
    if ('joins' in use && use.joins) return this.join(run, chain.step);
    const dir = this.stepDir(run, chain.step);
    // One job a file, so one failing leaves the others be.
    for (const file of chain.files) this.begin(run, chain, step, [file], dir);
    if (chain.live.size === 0) this.endChain(run, chain);
    this.settle(run);
  }

  /**
   * A joining step: once every line still going has reached it, they become
   * one, and its tool takes all their files together, in the order the
   * files were given.
   */
  private join(run: Run, at: number): void {
    const going = run.chains.filter(({ ended }) => !ended);
    if (going.length === 0) return;
    if (going.some(({ step, live }) => step !== at || live.size > 0)) return;
    const joined: Chain = {
      originals: going.flatMap(({ originals }) => originals),
      files: going.flatMap(({ files }) => files),
      step: at,
      live: new Map(),
      made: [],
      ended: false,
      failed: false,
    };
    run.chains = [...run.chains.filter((chain) => chain.ended), joined];
    this.begin(run, joined, run.steps[at], joined.files, this.stepDir(run, at));
    if (joined.live.size === 0) this.endChain(run, joined);
    this.settle(run);
  }

  /** Starts one job of a step on `files`; a file it can't start on fails
   *  there, and goes no further. */
  private begin(
    run: Run,
    chain: Chain,
    step: RecipeStep,
    files: string[],
    saveDir: string,
  ): void {
    const at = run.steps.indexOf(step);
    if (this.deps.take && !this.deps.take(step.toolId)) {
      for (const file of files) this.fail(run, file, at, LIMIT_REACHED);
      return;
    }
    let jobs: ToolJob[];
    try {
      jobs = this.deps.queue.run(step.toolId, {
        files,
        links: [],
        values: step.values,
        saveDir,
        step: true,
      });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      for (const file of files) this.fail(run, file, at, why);
      return;
    }
    for (const job of jobs) {
      this.byJob.set(job.id, { run, chain });
      this.jobInputs.set(job.id, files);
      chain.live.set(job.id, { progress: null });
    }
  }

  /** Notes that a file failed at a step. */
  private fail(run: Run, file: string, at: number, error: string): void {
    run.failed.push({
      file: path.basename(file),
      step: at + 1,
      error: error || 'Something went wrong.',
    });
  }

  /** A chain has nothing left to work on. */
  private endChain(run: Run, chain: Chain): void {
    chain.ended = true;
    chain.failed = true;
    chain.files = [];
    // A join may have been waiting only for this one.
    const waiting = run.chains.find((one) => !one.ended && one.live.size === 0);
    if (waiting) {
      const step = run.steps[waiting.step];
      const use = step && recipeUseOf(step.toolId);
      if (use && 'joins' in use && use.joins) this.join(run, waiting.step);
    }
  }

  // ---- Following

  private update(job: ToolJob): void {
    const found = this.byJob.get(job.id);
    if (!found) return;
    const { run, chain } = found;
    if (job.status === 'queued' || job.status === 'running') {
      chain.live.set(job.id, {
        progress: job.progress,
        ...(job.step && { doing: job.step }),
      });
      return this.changed(run);
    }
    this.byJob.delete(job.id);
    chain.live.delete(job.id);
    const inputs = this.jobInputs.get(job.id) ?? [];
    this.jobInputs.delete(job.id);
    if (job.status === 'done') {
      const outputs = this.deps.queue.outputsOf(job.id);
      // A step that had nothing to do to a file (one already as small as
      // it gets) passes it on as it was.
      chain.made.push(...(outputs.length > 0 ? outputs : inputs));
    } else if (job.status === 'failed') {
      for (const file of inputs) {
        this.fail(run, file, chain.step, job.error ?? '');
      }
    }
    // Its files are the run's now; off the queue's list once it is done
    // telling everyone of its end.
    queueMicrotask(() => this.deps.queue.remove(job.id));
    if (chain.live.size > 0) return this.changed(run);
    this.stepEnded(run, chain);
  }

  /** Every job of a chain's step has ended: on to the next with what they
   *  made, deleting what the step before had made along the way. */
  private stepEnded(run: Run, chain: Chain): void {
    const made = chain.made;
    const before = chain.files.filter(
      (file) => this.inRun(run, file) && !made.includes(file),
    );
    for (const file of before) void rm(file, { force: true }).catch(() => {});
    chain.made = [];
    if (run.cancelled || made.length === 0) {
      this.endChain(run, chain);
      return this.settle(run);
    }
    chain.files = made;
    chain.step += 1;
    this.advance(run, chain);
    this.changed(run);
  }

  /** Whether `file` is one the run made along the way. */
  private inRun(run: Run, file: string): boolean {
    return file.startsWith(`${run.dir}${path.sep}`);
  }

  /** Ends the run once every chain has, and no job is under way. */
  private settle(run: Run): void {
    if (run.finishing) return;
    const busy = run.chains.some(({ ended, live }) => !ended || live.size > 0);
    if (busy) return;
    run.finishing = true;
    this.finish(run)
      .catch((error) => console.error('[recipes] A run couldn’t end:', error))
      .finally(() => {
        run.settle();
        this.changed(run);
      });
  }

  /** Saves what the last step made where the recipe says, then deletes
   *  the run's folder with whatever else is in it. */
  private async finish(run: Run): Promise<void> {
    try {
      if (!run.cancelled) await this.saveResults(run);
    } finally {
      await rm(run.dir, { recursive: true, force: true }).catch((error) =>
        console.error('[recipes] A run’s folder couldn’t be deleted:', error),
      );
      // A step may have waited long for its turn, and its file been
      // replaced meanwhile: what the run took is what is there as it ends.
      run.looked = run.looked.then(() => this.lookAt(run.inputs));
      run.endedAt = this.now();
      run.state = run.cancelled
        ? 'cancelled'
        : run.results.length > 0 || run.failed.length === 0
          ? 'done'
          : 'failed';
    }
    if (!run.cancelled) {
      try {
        this.deps.record?.(this.view(run));
      } catch (error) {
        console.error('[recipes] A run couldn’t be put in History:', error);
      }
    }
  }

  private async saveResults(run: Run): Promise<void> {
    const finished = run.chains.filter(
      ({ failed, step }) => !failed && step >= run.steps.length,
    );
    // Only what the run made: a file no step changed is still the person's
    // own, where it was, and is never moved.
    const items = finished.flatMap((chain) =>
      chain.files
        .filter((file) => this.inRun(run, file))
        .map((file) => ({ file, origin: chain.originals[0] })),
    );
    const names = resultNames(
      items.map(({ file }) => path.basename(file)),
      run.end.name,
    );
    for (const [at, { file, origin }] of items.entries()) {
      try {
        const where = this.placeFor(run.end.save, origin);
        const saved = await this.place(file, where.dir, names[at]);
        this.note(run, saved);
        // Said only of a result that was saved, and only once.
        if (where.note) run.note ??= where.note;
        run.results.push(saved);
        run.saved.push(savedPlaceOf(where, origin));
        const look = this.deps.look;
        run.made.set(saved, look ? await look(saved).catch(() => null) : null);
      } catch (error) {
        this.fail(run, origin, run.steps.length - 1, plainError(error));
      }
    }
  }

  /** Tells of a file just saved. It is saved whether or not that can be
   *  noted, so failing to never fails the run. */
  private note(run: Run, file: string): void {
    if (run.forCaller) return;
    try {
      this.deps.noteSaved?.(file, run.startedAt);
    } catch (error) {
      console.error('[recipes] A result couldn’t be noted:', error);
    }
  }

  /** Where a result made from `origin` goes, what the run then says of
   *  it, if anything, and why it isn't beside `origin`, when it isn't and
   *  the recipe has no folder of its own. */
  private destination(
    save: RecipeEnd['save'],
    origin: string,
  ): { dir: string; note?: string; why?: RecipeSavedAway } {
    if (typeof save === 'object') {
      if (!this.keptOut(save.folder)) return { dir: save.folder };
      // A recipe's own folder that has become part of the Offlane folder's
      // own since the run started is passed over for the save folder, so
      // what was made is kept and nothing is put there.
      return { dir: this.deps.saveDir(), why: 'unwritable' };
    }
    const beside =
      save === 'beside' || (this.deps.savePlace?.() ?? 'folder') === 'beside';
    const dir = path.dirname(origin);
    // Beside a file only where that can be written in, and never beside a
    // capture, which would take the result with it when it is deleted, nor
    // in Offlane's own part of its folder; else in the save folder, as a
    // tool's own run does.
    if (!beside) return { dir: this.deps.saveDir(), why: 'setting' };
    // Kept only a while, and the result with it.
    if (this.deps.temporary?.(dir)) {
      return { dir: this.deps.saveDir(), why: 'temporary' };
    }
    // The person may look for it beside the capture: they are told, as a
    // tool's own run tells them.
    if (this.deps.cleared?.(dir)) {
      return { dir: this.deps.saveDir(), note: CLEARED_NOTE, why: 'cleared' };
    }
    return !this.keptOut(dir) && this.writable(dir)
      ? { dir }
      : { dir: this.deps.saveDir(), why: 'unwritable' };
  }

  /** Whether `dir` is in Offlane's own part of its folder. */
  private keptOut(dir: string): boolean {
    return this.deps.inOfflaneSupport?.(dir) ?? false;
  }

  /** Moves a result to `dir` under `name`, or "name (2)" and so on where
   *  that is taken; its new path. */
  private async place(from: string, dir: string, name: string) {
    const place = this.deps.place ?? placeFile;
    for (let tries = 1; tries < 1000; tries += 1) {
      const to = path.join(dir, nextFreeName(name, tries));
      try {
        await place(from, to);
        return to;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    throw new Error('No free name');
  }

  private changed(run: Run): void {
    this.emit('run-updated', this.view(run));
  }

  // ---- Asked of it

  /** The files a run was started on, as given: for those in the core
   *  that follow runs on a file, never for a page. */
  inputsOf(id: string): string[] {
    const run = this.runs.find((one) => one.id === id);
    return run ? run.chains.flatMap(({ originals }) => originals) : [];
  }

  /** Whether a job of the tool queue is a step of a run under way here. */
  ownsJob(jobId: string): boolean {
    return this.byJob.has(jobId);
  }

  /** A run as a face shows it, or null once it is gone. */
  get(id: string): RecipeRunView | null {
    const run = this.runs.find((one) => one.id === id);
    return run ? this.view(run) : null;
  }

  /** Whose a run is, as it was started; undefined for one started without
   *  an owner, or one no longer kept. */
  ownerOf(id: string): string | undefined {
    return this.runs.find((one) => one.id === id)?.owner;
  }

  /** Every run kept, newest first. */
  list(): RecipeRunView[] {
    return this.runs.map((run) => this.view(run));
  }

  /** Resolves once a run has ended and cleaned up after itself. */
  async ended(id: string): Promise<void> {
    await this.runs.find((one) => one.id === id)?.done;
  }

  /**
   * Cancels a run: its jobs under way are cancelled, nothing more starts,
   * and everything it made is deleted, its folder with it. One already
   * saving its results finishes.
   */
  cancel(id: string): void {
    const run = this.runs.find((one) => one.id === id);
    if (!run || run.finishing || run.cancelled) return;
    run.cancelled = true;
    for (const chain of run.chains) {
      for (const jobId of chain.live.keys()) this.deps.queue.cancel(jobId);
      if (chain.live.size === 0) chain.ended = true;
    }
    this.settle(run);
    this.changed(run);
  }

  /**
   * Moves to the Trash what a run saved: only those files, unchanged since,
   * never one it was run on nor one another run saved and still claims.
   * Once. Says how many went and how many were left, and how many of those
   * left are as the run left them, kept only as another run's too.
   */
  async undo(
    id: string,
  ): Promise<{ moved: number; left: number; theirs?: number }> {
    const run = this.runs.find((one) => one.id === id);
    const { look, trash } = this.deps;
    if (!run || !run.endedAt || run.undone || !look || !trash) {
      return { moved: 0, left: 0 };
    }
    run.undone = true;
    // One that ends from here on isn't waited for, so it is weighed as one
    // still under way: its last look may not be in.
    const ended = new Set(
      this.runs.filter(({ endedAt }) => endedAt !== undefined),
    );
    // Every run's look at what it was run on is in before their claims
    // are weighed.
    await Promise.all(this.runs.map(({ looked }) => looked));
    const now = new Map(
      await Promise.all(
        run.results.map(
          async (file) => [file, await look(file).catch(() => null)] as const,
        ),
      ),
    );
    const rest = this.runs.filter((one) => one !== run);
    const plan = undoPlan({
      made: run.results,
      recorded: run.made,
      now,
      // Another run claims a result only while it is still as that run
      // took or saved it: one whose file or result has gone or been
      // replaced since doesn't hold back a later run saved under the same
      // names.
      originals: originalsOf({
        made: run.results,
        now,
        own: run.inputs.keys(),
        others: rest.map((one) => takenBy(one.inputs, ended.has(one))),
      }),
      others: claimedByOthers({
        made: run.results,
        now,
        others: rest.map(({ made }) => made),
      }),
    });
    let moved = 0;
    for (const file of plan.trash) {
      try {
        await trash(file);
        moved += 1;
      } catch (error) {
        console.warn('[recipes] Couldn’t move a result to the Trash:', error);
      }
    }
    if (moved === 0) run.undone = false;
    // Those left as another run's haven't changed, and are told apart so
    // that a face never says they have.
    const theirs = plan.theirs.length;
    return {
      moved,
      left: run.results.length - moved,
      ...(theirs > 0 && { theirs }),
    };
  }

  /**
   * Deletes what runs of an earlier core left in the work folder, as it was
   * stopped before they ended. Called once this is the one core, as it
   * starts; the folders of runs under way here stay.
   */
  async clearLeftovers(): Promise<void> {
    const ours = new Set(this.runs.map(({ id }) => id));
    let names: string[];
    try {
      names = await readdir(this.deps.workDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (ours.has(name)) continue;
      await rm(path.join(this.deps.workDir, name), {
        recursive: true,
        force: true,
      }).catch((error) =>
        console.error('[recipes] What a run left couldn’t be deleted:', error),
      );
    }
  }

  /** At most KEPT_RUNS: the oldest that have ended go first. */
  private keepFew(): void {
    while (this.runs.length > KEPT_RUNS) {
      const at = this.runs.findLastIndex(
        ({ endedAt }) => endedAt !== undefined,
      );
      if (at === -1) return;
      this.runs.splice(at, 1);
    }
  }

  private view(run: Run): RecipeRunView {
    const going = run.chains.filter(({ ended }) => !ended);
    const step =
      going.length > 0
        ? Math.min(...going.map(({ step }) => step)) + 1
        : run.steps.length;
    const doing = run.chains
      .flatMap(({ live }) => [...live.values()])
      .find((job) => job.doing)?.doing;
    return {
      id: run.id,
      ...(run.recipeId && { recipeId: run.recipeId }),
      name: run.name,
      state: run.endedAt === undefined ? 'running' : run.state,
      progress:
        run.endedAt !== undefined
          ? 100
          : runProgress(
              run.chains.map((chain) => ({
                weight: chain.originals.length,
                step: chain.step,
                jobs: [...chain.live.values()].map(({ progress }) => progress),
                ended: chain.ended,
              })),
              run.steps.length,
            ),
      step,
      steps: run.steps.length,
      ...(doing && { doing }),
      files: run.files,
      results: [...run.results],
      ...(run.saved.length > 0 && {
        saved: run.saved.map((place) => ({ ...place })),
      }),
      ...sizesOf(run),
      failed: run.failed.map((one) => ({ ...one })),
      ...(run.note && { note: run.note }),
      // A list, never a function: nothing that awaits a run runs it.
      // oxlint-disable-next-line unicorn/no-thenable
      then: [...(run.end.then ?? [])],
      startedAt: run.startedAt,
      ...(run.endedAt !== undefined && { endedAt: run.endedAt }),
    };
  }
}
