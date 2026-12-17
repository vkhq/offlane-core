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
import type { RunResult } from '../../shared/launcher/types';
import { isRecipeId } from '../../shared/recipes/types';
import type { QuickRunEvent } from '../launcher/features/quickrun';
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
  clock?: CardClock;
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

/** A card's `sent` once a run on its capture has started or ended. Started,
 *  it is that run, with its tool where it has one, in place of any run
 *  before. Ended, it says how, the names of what it saved (never their
 *  folder, as the cards reach a face by ids alone), where they were saved
 *  and why where every one shares that, and the launcher's line of it. */
export function sentOnRun(sent: CardSent, event: QuickRunEvent): CardSent {
  const { to } = sent;
  if (event.kind === 'started') {
    return {
      to,
      job: event.id,
      ...(event.tool && { tool: { ...event.tool } }),
    };
  }
  const [first] = event.saved ?? [];
  const shared =
    first &&
    event.saved?.length === event.outputs.length &&
    event.saved.every(
      ({ savedTo, savedWhy }) =>
        savedTo === first.savedTo && savedWhy === first.savedWhy,
    );
  return {
    ...sent,
    outcome: event.state,
    ...(event.outputs.length > 0 && {
      results: event.outputs.map((file) => path.basename(file)),
    }),
    ...(shared && { savedTo: first.savedTo }),
    ...(shared && first.savedWhy && { savedWhy: first.savedWhy }),
    ...(event.detail && { note: event.detail }),
  };
}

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
    this.stack = emptyStack();
  }

  /**
   * A run in the launcher started or ended. One started on the file a card
   * sent on becomes the card's run, with its tool where it has one; one
   * that ended says on the card how, and where its results went. Whoever
   * started it, and whether or not anything shows the card or the run.
   */
  ran(event: QuickRunEvent): void {
    let next = this.stack;
    for (const card of this.stack.cards) {
      const { sent } = card;
      if (!sent) continue;
      const file = this.sentFiles.get(card.id);
      const ours =
        event.kind === 'started'
          ? file !== undefined && event.paths.includes(file)
          : sent.job === event.id;
      if (ours) next = sentCard(next, card.id, sentOnRun(sent, event));
    }
    this.change(next);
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
      // Sent on, it stays for Delete, saying where it went.
      this.change(sentCard(this.stack, id, sent));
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
        const sent = await launcher.send(how, file);
        if (action === 'markup') return { value: {}, effects: sent.effects };
        // A run started on it from here on is the card's.
        this.sentFiles.set(id, file);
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
    for (const id of this.sentFiles.keys()) {
      if (!next.cards.some((card) => card.id === id)) {
        this.sentFiles.delete(id);
      }
    }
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
