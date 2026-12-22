// SPDX-License-Identifier: GPL-3.0-or-later
// The capture cards, as the core keeps them: a card for each capture as it
// is taken, which goes by itself unless the pointer or the keyboard is on
// it, and the pictures pinned over other windows. The one owner of the
// stack, which is kept in memory only: a core that stops shows no cards
// when it starts again, and the captures themselves are kept as ever.
//
// What a card does is answered as effects for the face that draws it to
// carry out (a drag, a copy, a page opened), as the launcher's are: they
// hold paths, so they only ever reach the app's own process, never a page.
// The face is told the stack on CARDS_TOPIC, by the captures' ids alone.
// Nothing here shows a window. The rules are in shared/capture/card.ts.
//
// No Electron import: the captures, the launcher, the text reader, the
// clock and the disk are passed in, so tests run under plain Node.
import { realpathSync } from 'node:fs';
import { copyFile, constants, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';

import {
  addCard,
  CARD_WORDS,
  type CardAction,
  type CardSent,
  type CardStack,
  dropCards,
  dueCards,
  emptyStack,
  freeSaveName,
  holdCard,
  LEAVES,
  moveKeys,
  nextDue,
  offeredOn,
  pinCard,
  sentCard,
} from '../../shared/capture/card';
import type { Capture } from '../../shared/capture/types';
import type { Effect } from '../../shared/launcher/effects';
import { displayName } from '../../shared/launcher/held';
import type { RunResult } from '../../shared/launcher/types';
import type { RecipeRunView } from '../../shared/recipes/run';
import { isRecipeId } from '../../shared/recipes/types';
import type { SavedPlace } from '../../shared/saveTargets';
import type { ToolJob } from '../../shared/tools';
import {
  endedDetail,
  type QuickFollow,
  type QuickRunEvent,
  recipeRunJob,
} from '../launcher/features/quickrun';
import type { ReadPicture } from '../launcher/screenshots/queue';
import type { Captures } from './captures';

/** Where a card sends a capture on to, in the launcher: Mark Up Image, the
 *  launcher holding it for its tools, or a recipe. */
export type CardSend =
  | { to: 'markup' }
  | { to: 'tool' }
  | { to: 'recipe'; recipe: string };

/** What the launcher does with a capture sent on: what the face must then
 *  do, and for a recipe, how it went. */
export interface CardLauncher {
  send(
    how: CardSend,
    file: string,
  ): Promise<{ value: RunResult | void; effects: Effect[] }>;
}

/** A clock that can wait: what it answers stops the wait. */
export interface CardClock {
  now(): number;
  wait(ms: number, then: () => void): () => void;
}

export interface CaptureCardsDeps {
  captures: Pick<Captures, 'namedPathOf' | 'remove'>;
  /** Tells the faces the stack as it is now. */
  publish: (stack: CardStack) => void;
  /** The launcher, while it is on; without it, a card sends nothing on. */
  launcher: () => CardLauncher | null;
  /** Reads the text in a picture, on the first engine that can. */
  readText: ReadPicture;
  /** The folder captures are saved in: where the Mac saves screenshots. */
  saveFolder: () => Promise<string>;
  /** Where a run on a capture goes on, as it stands now: the tool queue's
   *  jobs, with the paths of what each saved, and the recipe runner's
   *  runs. Without it, a card says which run it went to, not how it
   *  ended. */
  runs?: {
    job(id: string): ToolJob | undefined;
    outputsOf(id: string): string[];
    recipe(id: string): RecipeRunView | undefined;
    /** The files a queue job runs on. */
    inputsOf(id: string): readonly string[];
    /** The files a recipe's run was started on. */
    recipeInputsOf(id: string): readonly string[];
    /** Whether a queue job is a step of a recipe's run, which the card
     *  follows as the run. */
    stepOfRecipe(id: string): boolean;
    /** A tool's title, and whether it makes files smaller, as the line
     *  said of its run then says by how much. */
    tool(toolId: string): { title: string; smaller: boolean } | undefined;
  };
  clock?: CardClock;
}

/** How a run a card follows ended: what it saved, in order, where each
 *  was saved and why, and the line said of it. */
interface RunEnded {
  outcome: 'done' | 'failed' | 'cancelled';
  outputs: readonly string[];
  saved: readonly (SavedPlace | undefined)[];
  detail: string;
}

/** A run a card follows where it runs, not in the launcher, which may
 *  forget it while it goes on: by the launcher's id for it (the card's
 *  `job`, which Undo names too), its file's name for what is said of it,
 *  and what it is made of, with each queue job or the recipe's run as it
 *  last stood. */
interface Followed {
  run: string;
  label: string;
  tool?: { id: string; title: string };
  follow: QuickFollow;
  jobs: Map<string, ToolJob | undefined>;
  /** The recipe's run as it last stood. */
  lastRun?: RecipeRunView;
  ended: boolean;
}

/** What an action did: a note for the person, and what the face does. */
export interface CardActed {
  value: { note?: string };
  effects: Effect[];
}

/** What a card's action did, and where it sent the capture, if it did. */
interface Doing extends CardActed {
  sent?: CardSent;
}

/** How long reading a card's text may take. */
const TEXT_MS = 60_000;

const realClock: CardClock = {
  now: () => Date.now(),
  wait: (ms, then) => {
    // A card going never keeps the process from ending.
    const timer = setTimeout(then, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

/** A card's `sent` once a run on its capture has ended: how, the names of
 *  what it saved (never their folder, as the cards reach a face by ids
 *  alone), where they were saved and why where every one shares that, and
 *  the line said of it, as the launcher says it. */
export function sentOnEnd(sent: CardSent, ended: RunEnded): CardSent {
  const { outputs, saved } = ended;
  const [first] = saved;
  const shared =
    first !== undefined &&
    saved.length === outputs.length &&
    saved.every(
      (place) =>
        place?.savedTo === first.savedTo && place.savedWhy === first.savedWhy,
    );
  return {
    ...sent,
    outcome: ended.outcome,
    ...(outputs.length > 0 && {
      results: outputs.map((file) => path.basename(file)),
    }),
    ...(shared && { savedTo: first.savedTo }),
    ...(shared && first.savedWhy && { savedWhy: first.savedWhy }),
    ...(ended.detail && { note: ended.detail }),
  };
}

/** The paths a file may be named by in a run: as given, and with its
 *  links followed (the temporary folder is reached through one on macOS). */
function pathsOf(file: string): Set<string> {
  const paths = new Set([file]);
  try {
    paths.add(realpathSync(file));
  } catch {
    // Gone meanwhile: it is named as given, or not at all.
  }
  return paths;
}

/** Where a queue job saved what it made, as it says. */
const placeOf = (job: ToolJob): SavedPlace | undefined =>
  job.savedTo && {
    savedTo: job.savedTo,
    ...(job.savedWhy && { savedWhy: job.savedWhy }),
  };

const finished = (job: ToolJob | undefined) =>
  job?.status === 'done' ||
  job?.status === 'failed' ||
  job?.status === 'cancelled';

/** What the face does once a recipe was asked for: shows the form of what
 *  it asks at each run, or the launcher with its card. A recipe that
 *  couldn't start says why, as an error. */
function recipeEffects(result: RunResult | void): Effect[] {
  if (result?.kind === 'push') {
    return [{ kind: 'pushView', viewId: result.viewId, view: result.view }];
  }
  if (result?.kind === 'done' && result.toast && !result.job) {
    throw new Error(result.toast);
  }
  return [{ kind: 'show' }];
}

export class CaptureCards {
  private stack: CardStack = emptyStack();
  private stopWait: (() => void) | null = null;
  private readonly clock: CardClock;
  /** Whether a face has asked for the cards: until one has, none draws
   *  them, and a capture is told of by a note instead. */
  private asked = false;
  /** Readings of text under way, which `stop` ends. */
  private readonly reading = new Set<AbortController>();
  /** The file each card's capture was sent on as, by the capture's id: a
   *  run started on that file, from the card or later in the launcher, is
   *  the card's to follow. Kept only while its card is. */
  private readonly sentFiles = new Map<string, string>();
  /** The run each card follows, by the capture's id; kept, once it has
   *  ended, for Undo. Kept only while its card is. */
  private readonly followed = new Map<string, Followed>();
  /** Every path each card's capture may be named by in a run, by the
   *  capture's id: the one it was sent on as, and that path with its links
   *  followed. */
  private readonly sentPaths = new Map<string, Set<string>>();
  /** Cards being sent on now, by the capture's id, with how many sends are
   *  under way: their `sent` is the send's to set, so nothing else changes
   *  it meanwhile, and how a run ended is said once it has. */
  private readonly sending = new Map<string, number>();
  /** Queue jobs and recipe runs already looked at for a card to take up,
   *  while any card follows a capture. */
  private readonly considered = new Set<string>();

  constructor(private readonly deps: CaptureCardsDeps) {
    this.clock = deps.clock ?? realClock;
  }

  /** The stack as it is now; asked by a face that draws it. */
  state(): CardStack {
    this.asked = true;
    return this.stack;
  }

  /** Whether a face draws the cards. */
  get drawn(): boolean {
    return this.asked;
  }

  /** A capture was taken: its card goes on top. */
  taken(capture: Capture): void {
    this.change(addCard(this.stack, capture, this.clock.now()).stack);
  }

  /** Captures were deleted: their cards and pins go. */
  forget(ids: readonly string[]): void {
    this.change(dropCards(this.stack, ids));
  }

  /** The pointer or the keyboard came onto a card, or left it. */
  hold(id: string, on: boolean): CardStack {
    this.change(holdCard(this.stack, id, on, this.clock.now()));
    return this.stack;
  }

  /** Tab, or ⇧Tab: the keyboard moves to another card. */
  moveKeys(back: boolean): CardStack {
    this.change(moveKeys(this.stack, back));
    return this.stack;
  }

  /** Every card and pin goes, and the waits and readings end: the core is
   *  stopping. */
  stop(): void {
    this.stopWait?.();
    this.stopWait = null;
    for (const controller of this.reading) controller.abort();
    this.reading.clear();
    this.sentFiles.clear();
    this.sentPaths.clear();
    this.followed.clear();
    this.sending.clear();
    this.considered.clear();
    this.stack = emptyStack();
  }

  /**
   * A run in the launcher started, or what it saved was undone. One started
   * on the file a card sent on becomes the card's run, with its tool where
   * it has one, and is followed where it runs (see `jobUpdated` and
   * `recipeUpdated`), whatever the launcher then forgets. One undone says so
   * on the card. Whoever started it, and whether or not anything shows the
   * card or the run.
   */
  ran(event: QuickRunEvent): void {
    if (event.kind === 'started') {
      for (const card of this.stack.cards) {
        const file = this.sentFiles.get(card.id);
        if (file === undefined || !this.isOurs(card.id, event.paths)) continue;
        this.follow(card.id, {
          run: event.id,
          label: displayName(path.basename(file)),
          ...(event.tool && { tool: { ...event.tool } }),
          follow: event.follow,
        });
      }
      // What has happened to it already, as it stands where it runs.
      this.lookAgain();
      return;
    }
    let next = this.stack;
    for (const card of this.stack.cards) {
      const { sent } = card;
      if (
        event.moved > 0 &&
        sent?.job === event.id &&
        sent.outcome === 'done' &&
        !this.sending.has(card.id)
      ) {
        next = sentCard(next, card.id, {
          ...sent,
          undone: true,
          note: CARD_WORDS.undone(event.moved, event.left, event.theirs),
        });
      }
    }
    this.change(next);
  }

  /** Whether any of `paths` names the file a card's capture was sent on
   *  as. */
  private isOurs(id: string, paths: readonly string[]): boolean {
    const ours = this.sentPaths.get(id);
    return !!ours && paths.some((one) => ours.has(one));
  }

  /** A card takes up a run: it says so, unless it is being sent on, when
   *  the send says where it went. */
  private follow(
    id: string,
    run: Omit<Followed, 'jobs' | 'ended' | 'lastRun'>,
  ): void {
    this.followed.set(id, {
      ...run,
      jobs: new Map(
        'jobs' in run.follow
          ? run.follow.jobs.map((jobId) => [jobId, undefined])
          : [],
      ),
      ended: false,
    });
    const card = this.stack.cards.find((one) => one.id === id);
    if (!card?.sent || this.sending.has(id)) return;
    this.change(
      sentCard(this.stack, id, {
        to: card.sent.to,
        job: run.run,
        ...(run.tool && { tool: { ...run.tool } }),
      }),
    );
  }

  /**
   * A queue job or a recipe's run seen for the first time: once what
   * started it has had its say (the launcher names its own runs as it
   * starts them, and a recipe its steps), one on a card's capture that no
   * card follows yet is taken up, however it was started: from a tool's
   * page in the app, say.
   */
  private consider(id: string, recipe: boolean): void {
    if (this.sentPaths.size === 0 || this.considered.has(id)) return;
    this.considered.add(id);
    queueMicrotask(() => {
      try {
        this.takeUp(id, recipe);
      } catch (error) {
        console.error('[capture] A run on a capture wasn’t followed:', error);
      }
    });
  }

  private takeUp(id: string, recipe: boolean): void {
    const runs = this.deps.runs;
    if (!runs) return;
    for (const one of this.followed.values()) {
      if (
        'recipe' in one.follow ? one.follow.recipe === id : one.jobs.has(id)
      ) {
        return;
      }
    }
    if (!recipe && runs.stepOfRecipe(id)) return;
    // Each input as given and with its links followed, as a page may name
    // the capture by either.
    const inputs = [
      ...(recipe ? runs.recipeInputsOf(id) : runs.inputsOf(id)),
    ].flatMap((one) => (path.isAbsolute(one) ? [...pathsOf(one)] : []));
    const job = recipe ? undefined : runs.job(id);
    const tool = job && runs.tool(job.toolId);
    for (const card of this.stack.cards) {
      const file = this.sentFiles.get(card.id);
      if (file === undefined || !this.isOurs(card.id, inputs)) continue;
      this.follow(card.id, {
        run: id,
        label: displayName(path.basename(file)),
        ...(job && tool && { tool: { id: job.toolId, title: tool.title } }),
        follow: recipe
          ? { recipe: id }
          : { jobs: [id], smaller: tool?.smaller ?? false },
      });
    }
    this.lookAgain();
  }

  /** A job of the tool queue moved on: a card whose run it is learns how
   *  the run ended, once each of its jobs has. */
  jobUpdated(job: ToolJob): void {
    this.consider(job.id, false);
    for (const [id, one] of this.followed) {
      if (one.ended || !one.jobs.has(job.id)) continue;
      one.jobs.set(job.id, job);
      this.endIfDone(id, one);
    }
  }

  /** A recipe's run moved on: a card whose run it is learns how it
   *  ended, once it has. */
  recipeUpdated(run: RecipeRunView): void {
    this.consider(run.id, true);
    for (const [id, one] of this.followed) {
      if (one.ended || !('recipe' in one.follow)) continue;
      if (one.follow.recipe !== run.id) continue;
      one.lastRun = run;
      this.endIfDone(id, one);
    }
  }

  /** Each run followed, as it stands now where it runs: one that ended
   *  before it was followed is said to have. */
  private lookAgain(): void {
    for (const [id, one] of this.followed) {
      if (one.ended) continue;
      this.refresh(one);
      this.endIfDone(id, one);
    }
  }

  /** A run followed, as it stands now where it runs. */
  private refresh(one: Followed): void {
    const runs = this.deps.runs;
    if ('recipe' in one.follow) {
      one.lastRun = runs?.recipe(one.follow.recipe) ?? one.lastRun;
      return;
    }
    for (const jobId of one.jobs.keys()) {
      const job = runs?.job(jobId);
      if (job) one.jobs.set(jobId, job);
    }
  }

  /** Says on a card how its run ended, if it has. */
  private endIfDone(id: string, one: Followed): void {
    const ended =
      'recipe' in one.follow ? this.recipeEnd(one) : this.jobsEnd(one);
    if (!ended) return;
    // A card being sent on is told once the send has set its `sent`.
    if (this.sending.has(id)) return;
    const card = this.stack.cards.find((each) => each.id === id);
    if (!card?.sent || card.sent.job !== one.run) return;
    one.ended = true;
    this.change(sentCard(this.stack, id, sentOnEnd(card.sent, ended)));
  }

  /** How a run of the tool queue's jobs ended, once each has: what the
   *  launcher would say of it. */
  private jobsEnd(one: Followed): RunEnded | null {
    const jobs = [...one.jobs.values()];
    if (!jobs.every(finished)) return null;
    const ended = (jobs as ToolJob[]).filter(
      ({ status }) => status === 'done' || status === 'failed',
    );
    if (ended.length === 0) {
      return {
        outcome: 'cancelled',
        outputs: [],
        saved: [],
        detail: CARD_WORDS.cancelled,
      };
    }
    const outputs: string[] = [];
    const saved: (SavedPlace | undefined)[] = [];
    for (const job of ended) {
      if (job.status !== 'done') continue;
      const made = this.deps.runs?.outputsOf(job.id) ?? [];
      outputs.push(...made);
      saved.push(...made.map(() => placeOf(job)));
    }
    const smaller = 'jobs' in one.follow && one.follow.smaller;
    const { state, detail } = endedDetail({
      jobs: ended,
      outputs,
      saved,
      smaller,
    });
    return { outcome: state, outputs, saved, detail };
  }

  /** How a recipe's run ended, once it has. */
  private recipeEnd(one: Followed): RunEnded | null {
    const run = one.lastRun;
    if (!run || run.state === 'running') return null;
    if (run.state === 'cancelled') {
      return {
        outcome: 'cancelled',
        outputs: [],
        saved: [],
        detail: CARD_WORDS.cancelled,
      };
    }
    const job = recipeRunJob(run, {
      id: run.id,
      toolId: '',
      input: one.label,
      status: 'running',
      progress: null,
      outputs: [],
      createdAt: run.startedAt,
    });
    const outputs = run.results;
    const saved = outputs.map((_, at) => run.saved?.[at]);
    const { state, detail } = endedDetail({
      jobs: [job],
      outputs,
      saved,
      smaller: false,
    });
    return { outcome: state, outputs, saved, detail };
  }

  /**
   * Does something with a card or a pinned picture, by its capture's id:
   * what the face must then do, as effects, with a note for the person.
   * Throws, in words for the person, where it can't be done: the capture
   * is gone, the action isn't offered there, or what it needs failed.
   */
  async act(
    id: string,
    action: CardAction,
    recipe?: string,
    signal?: AbortSignal,
  ): Promise<CardActed> {
    const place = this.placeOf(id);
    if (!place) throw new Error('That capture isn’t there any more');
    if (!offeredOn(action, place)) throw new Error(CARD_WORDS.notOffered);
    // A recipe is named only to be run, and only by its id.
    if ((action === 'recipe') !== (recipe !== undefined)) {
      throw new Error(CARD_WORDS.notOffered);
    }
    if (action === 'recipe' && !isRecipeId(recipe)) {
      throw new Error(CARD_WORDS.noRecipe);
    }
    // Sent on, the card's `sent` is the send's to set: a run that starts
    // or ends meanwhile is said once it has.
    const sends = action === 'tool' || action === 'recipe';
    if (sends) this.sending.set(id, (this.sending.get(id) ?? 0) + 1);
    try {
      return await this.acting(id, action, recipe, signal);
    } finally {
      if (sends) {
        const left = (this.sending.get(id) ?? 1) - 1;
        if (left > 0) this.sending.set(id, left);
        else this.sending.delete(id);
        this.lookAgain();
      }
    }
  }

  private async acting(
    id: string,
    action: CardAction,
    recipe: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<CardActed> {
    const { sent, ...acted } = await this.doing(id, action, recipe, signal);
    // Gone while it was done (deleted, say): nothing more to change.
    if (!this.placeOf(id)) return acted;
    if (action === 'pin') {
      const pinned = pinCard(this.stack, id);
      if (!pinned) throw new Error(CARD_WORDS.pinsFull);
      this.change(pinned);
    } else if (LEAVES[action]) {
      this.change(dropCards(this.stack, [id]));
    } else if (sent) {
      // Sent on, it stays for Delete, saying where it went. A run it
      // followed before is followed no more, unless it is this one, whose
      // tool it keeps; how that ended, if it has, is said with it, so the
      // faces are never told it runs once it has ended. With another send
      // of the card still under way, that send says it.
      const one = this.followed.get(id);
      const kept = one && sent.job !== undefined && one.run === sent.job;
      if (one && !kept) this.followed.delete(id);
      let said: CardSent = {
        ...sent,
        ...(kept && one.tool && { tool: { ...one.tool } }),
      };
      if (kept && !one.ended && this.sending.get(id) === 1) {
        this.refresh(one);
        const ended =
          'recipe' in one.follow ? this.recipeEnd(one) : this.jobsEnd(one);
        if (ended) {
          one.ended = true;
          said = sentOnEnd(said, ended);
        }
      }
      this.change(sentCard(this.stack, id, said));
    }
    return acted;
  }

  private placeOf(id: string): 'card' | 'pin' | null {
    if (this.stack.cards.some((one) => one.id === id)) return 'card';
    if (this.stack.pins.some((one) => one.id === id)) return 'pin';
    return null;
  }

  private async doing(
    id: string,
    action: CardAction,
    recipe: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Doing> {
    const none: CardActed = { value: {}, effects: [] };
    switch (action) {
      case 'pin':
      case 'unpin':
      case 'close':
        return none;
      case 'delete':
        // Its card and pin go as the captures say it went.
        await this.deps.captures.remove(id);
        this.forget([id]);
        return none;
      default:
        break;
    }
    const file = await this.deps.captures.namedPathOf(id);
    if (!file) {
      this.forget([id]);
      throw new Error('That capture isn’t there any more');
    }
    switch (action) {
      case 'drag':
        return { value: {}, effects: [{ kind: 'dragOut', files: [file] }] };
      case 'copy':
        return {
          value: { note: CARD_WORDS.copied },
          effects: [{ kind: 'copy', files: [file] }],
        };
      case 'save':
        return { value: { note: await this.save(file) }, effects: [] };
      case 'text':
        return this.copyText(file, signal);
      case 'markup':
      case 'tool':
      case 'recipe': {
        const launcher = this.deps.launcher();
        if (!launcher) throw new Error(CARD_WORDS.notOffered);
        const how: CardSend =
          action === 'recipe'
            ? { to: 'recipe', recipe: recipe as string }
            : { to: action };
        // A run started on it from here on is the card's, a recipe's as it
        // is sent.
        // Not sent after all, it stays as it was.
        const before = this.sentFiles.get(id);
        const beforePaths = this.sentPaths.get(id);
        if (action !== 'markup') {
          this.sentFiles.set(id, file);
          this.sentPaths.set(id, pathsOf(file));
        }
        let sent: Awaited<ReturnType<CardLauncher['send']>>;
        try {
          sent = await launcher.send(how, file);
        } catch (error) {
          if (before === undefined) this.sentFiles.delete(id);
          else this.sentFiles.set(id, before);
          if (beforePaths === undefined) this.sentPaths.delete(id);
          else this.sentPaths.set(id, beforePaths);
          throw error;
        }
        if (action === 'markup') return { value: {}, effects: sent.effects };
        if (action === 'tool') {
          return { value: {}, effects: sent.effects, sent: { to: 'tool' } };
        }
        const effects = [...sent.effects, ...recipeEffects(sent.value)];
        // The run it started, for the face to show how it goes; only a
        // run's own id is passed on, nothing else of what it answered.
        const job =
          sent.value?.kind === 'done' && typeof sent.value.job === 'string'
            ? sent.value.job
            : undefined;
        return {
          value: {},
          effects,
          sent: { to: 'recipe', ...(job !== undefined && { job }) },
        };
      }
    }
  }

  /** Saves a copy where the Mac saves screenshots, under a name of its
   *  own that nothing there has: what the person is told. */
  private async save(file: string): Promise<string> {
    let folder: string;
    try {
      folder = await this.deps.saveFolder();
      await mkdir(folder, { recursive: true });
    } catch {
      throw new Error(CARD_WORDS.saveFailed);
    }
    const name = path.basename(file);
    // A name taken between looking and copying is tried again further on:
    // a file already there is never written over.
    const taken = new Set(await readdir(folder).catch(() => [] as string[]));
    for (let tries = 0; tries < 20; tries++) {
      const free = freeSaveName(name, taken);
      try {
        await copyFile(file, path.join(folder, free), constants.COPYFILE_EXCL);
        return CARD_WORDS.saved(path.basename(folder) || folder);
      } catch (error) {
        if ((error as { code?: unknown }).code !== 'EEXIST') {
          throw new Error(CARD_WORDS.saveFailed);
        }
        taken.add(free);
      }
    }
    throw new Error(CARD_WORDS.saveFailed);
  }

  /** Reads the text in the picture, and copies it. The caller going ends
   *  the reading. */
  private async copyText(
    file: string,
    signal: AbortSignal | undefined,
  ): Promise<CardActed> {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal?.aborted) controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    this.reading.add(controller);
    const stopWait = this.clock.wait(TEXT_MS, () => controller.abort());
    try {
      // Cancelled before it began: nothing is read.
      if (controller.signal.aborted) throw new Error(CARD_WORDS.textFailed);
      const read = await this.deps.readText(file, controller.signal);
      if (!read.ok) throw new Error(CARD_WORDS.textFailed);
      const text = read.text.trim();
      if (text === '')
        return { value: { note: CARD_WORDS.noText }, effects: [] };
      return {
        value: { note: CARD_WORDS.textCopied },
        effects: [{ kind: 'copy', text }],
      };
    } finally {
      stopWait();
      signal?.removeEventListener('abort', cancel);
      this.reading.delete(controller);
    }
  }

  /** Keeps the stack, tells the faces if it changed, and waits for the next
   *  card to go. */
  private change(next: CardStack): void {
    const changed = next !== this.stack;
    this.stack = next;
    // A card gone, or pinned, follows no run.
    for (const id of [...this.sentFiles.keys(), ...this.followed.keys()]) {
      if (!next.cards.some((card) => card.id === id)) {
        this.sentFiles.delete(id);
        this.sentPaths.delete(id);
        this.followed.delete(id);
      }
    }
    // With no card following a capture, nothing need be remembered of what
    // was looked at.
    if (this.sentPaths.size === 0) this.considered.clear();
    this.stopWait?.();
    this.stopWait = null;
    const due = nextDue(next);
    if (due !== null) {
      this.stopWait = this.clock.wait(
        Math.max(0, due - this.clock.now()),
        () => {
          this.stopWait = null;
          this.change(dueCards(this.stack, this.clock.now()).stack);
        },
      );
    }
    if (!changed) return;
    try {
      this.deps.publish(next);
    } catch {
      // A face's mistake doesn't undo the change.
    }
  }
}
