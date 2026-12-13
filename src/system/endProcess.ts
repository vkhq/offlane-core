// SPDX-License-Identifier: GPL-3.0-or-later
// Ending a process from the launcher, for every list that offers it. A
// process is handed out for one show of the panel under a new id, which
// nothing outside the panel can know: the id is all a request names, and a
// request from anywhere but the panel is refused, so no link, hotkey,
// script or AI app can end one. Each is asked for twice, naming what it
// ends. Just before it is ended, the process is read again: one that has
// ended, or whose number macOS has given to another, is left alone, and
// one that may not be ended (macOS's, another user's, Offlane's) never is.
// An app is asked to quit, so it can offer to save; any other process gets
// the usual signal to end. One still there after a few seconds is offered
// Force End, and one whose port is taken again soon after is offered its
// parent, which ends it for good. Which processes may be ended, and how
// they are told apart, is decided in shared/system/endProcess.ts.
import { randomUUID } from 'node:crypto';

import { Confirm } from '../../shared/launcher/confirm';
import {
  CAME_BACK_MS,
  COULDNT_END,
  END_POLL_MS,
  END_WAIT_MS,
  ENDED_ALREADY,
  type EndContext,
  type EndFrom,
  endLabel,
  endQuestion,
  endsForGood,
  mayEndFrom,
  NOT_BY_HAND,
  PROTECTION_TEXT,
  protectionOf,
  sameProcess,
} from '../../shared/system/endProcess';
import { type ProcessInfo } from '../../shared/system/processes';
import type { Processes } from './processes';

/** What came of a press. */
export type EndAnswer =
  /** The first press: the second must name the same id. */
  | { kind: 'ask'; question: string }
  /** It has been asked to end; how it went is told later. */
  | { kind: 'ending'; name: string }
  | { kind: 'refused'; why: string };

/** How an ending went, told once it is known. */
export type EndNews =
  | { kind: 'ended'; id: string; name: string }
  /** Still there: Force End is offered on the same id, at once. */
  | { kind: 'still-running'; id: string; name: string }
  /** Its port was taken again. Where a parent can end it for good, it is
   *  handed out under `parentId`, while the panel still shows. */
  | {
      kind: 'came-back';
      id: string;
      name: string;
      parentId?: string;
      parentName?: string;
    };

export type EndSignal = 'SIGTERM' | 'SIGKILL';

/** What came of asking an app to quit. `not-an-app` is one macOS doesn't
 *  list among the open apps, which can only be sent a signal; one that is
 *  listed and couldn't be asked never is, as a signal skips its question
 *  about unsaved work. */
export type QuitAnswer = 'asked' | 'refused' | 'not-an-app';

export interface ProcessEnderDeps {
  processes: Pick<Processes, 'list'>;
  /** The person's user number. */
  uid: number;
  /** Offlane's own processes, the app's and the core's, by number. */
  ownPids: () => ReadonlySet<number>;
  /** Sends a process a signal (`sendSignal`); false where there is no such
   *  process. Always given, with no default: a test that forgot its fake
   *  would end something on the Mac it runs on. */
  signal: (pid: number, signal: EndSignal) => boolean;
  /** Whether a process of that number is there (`isAlive`). */
  alive: (pid: number) => boolean;
  /** Asks an app to quit, as ⌘Q does, or by force. Always given: without
   *  it an app would be sent a signal, and lose unsaved work. */
  quitApp: (pid: number, force: boolean) => QuitAnswer;
  /** The person's processes listening on a port now. */
  listeners?: (port: number) => Promise<number[]>;
  /** Told how each ending went. */
  tell?: (news: EndNews) => void;
  /** A new id for a process handed out. */
  newId?: () => string;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string, error: unknown) => void;
}

/** A process handed out this show, and how far ending it has gone. */
interface Handed {
  process: ProcessInfo;
  port?: number;
  /** Asked to end, and still there after the wait: Force End goes at
   *  once. */
  stillRunning: boolean;
  /** Being ended now: another press waits for how that goes. */
  ending: boolean;
}

/** Sends a signal; false where there is no such process. A process that
 *  isn't the person's is never sent one, as the rules check first. */
export function sendSignal(pid: number, signal: EndSignal): boolean {
  try {
    return process.kill(pid, signal);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ESRCH') return false;
    throw error;
  }
}

/** Whether a process of that number is there, the person's or not. */
export function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as { code?: unknown }).code === 'EPERM';
  }
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

export class ProcessEnder {
  readonly #deps: ProcessEnderDeps;
  readonly #confirm: Confirm;
  /** The processes handed out this show, by id. */
  readonly #handed = new Map<string, Handed>();
  /** Each process's id this show, so a list redrawn keeps its ids. */
  readonly #ids = new Map<string, string>();
  /** Which show it is: what is found after the panel hid isn't handed
   *  out. */
  #show = 0;
  readonly #following = new Set<Promise<void>>();

  constructor(deps: ProcessEnderDeps) {
    this.#deps = deps;
    this.#confirm = new Confirm(deps.now);
  }

  #context(): EndContext {
    return { uid: this.#deps.uid, ownPids: this.#deps.ownPids() };
  }

  /**
   * Hands out a process for this show, as `all` shows it: its id, the
   * same each time this show, or null for one that may never be ended.
   * `port` is the port it was listed for, said in what is asked and
   * looked at again once it has ended.
   */
  hand(
    process: ProcessInfo,
    all: readonly ProcessInfo[],
    port?: number,
  ): string | null {
    if (protectionOf(process, all, this.#context()) !== null) return null;
    const key = `${process.pid}\n${process.started}\n${port ?? ''}`;
    let id = this.#ids.get(key);
    if (id === undefined) {
      id = (this.#deps.newId ?? (() => `process:${randomUUID()}`))();
      this.#ids.set(key, id);
    }
    const was = this.#handed.get(id);
    this.#handed.set(id, {
      process,
      ...(port !== undefined ? { port } : {}),
      stillRunning: was?.stillRunning ?? false,
      ending: was?.ending ?? false,
    });
    return id;
  }

  /** Whether an id is one handed out this show. */
  has(id: unknown): boolean {
    return typeof id === 'string' && this.#handed.has(id);
  }

  /** Whether Force End is offered on an id without asking again: its
   *  process was asked to end, and is still there. */
  forceOffered(id: unknown): boolean {
    return (
      typeof id === 'string' && this.#handed.get(id)?.stillRunning === true
    );
  }

  /**
   * A press of End Process, or Force End, on a process handed out. Only
   * from the panel, only for an id handed out this show, and only once the
   * same is pressed again. The process is read again first: one gone, or
   * one that may not be ended, is refused.
   */
  async end(
    id: unknown,
    { from, force = false }: { from: EndFrom; force?: boolean },
  ): Promise<EndAnswer> {
    if (!mayEndFrom(from) || typeof id !== 'string')
      return refused(NOT_BY_HAND);
    const handed = this.#handed.get(id);
    if (!handed) return refused(NOT_BY_HAND);
    if (handed.ending) {
      return { kind: 'ending', name: endLabel(handed.process, handed.port) };
    }
    const show = this.#show;
    const all = await this.#deps.processes.list({ scripts: false });
    // The panel hid while it was read: nothing is ended.
    if (show !== this.#show || this.#handed.get(id) !== handed) {
      return refused(NOT_BY_HAND);
    }
    const now = all.find((one) => one.pid === handed.process.pid);
    if (!now || !sameProcess(handed.process, now)) {
      this.#forgetId(id);
      return refused(ENDED_ALREADY);
    }
    const protection = protectionOf(now, all, this.#context());
    if (protection !== null) return refused(PROTECTION_TEXT[protection]);
    // Force End after an end asked for twice, that didn't work, goes at
    // once; anything else is asked for twice.
    const ask = !(force && handed.stillRunning);
    if (ask && !this.#confirm.ask(`${force ? 'force' : 'end'}\n${id}`)) {
      return {
        kind: 'ask',
        question: endQuestion(handed.process, handed.port, force),
      };
    }
    let sent = false;
    try {
      sent = this.#send(handed.process, force);
    } catch (error) {
      this.#log('A process couldn’t be ended:', error);
    }
    if (!sent) {
      if (this.#deps.alive(handed.process.pid)) {
        return refused(COULDNT_END);
      }
      this.#forgetId(id);
      return refused(ENDED_ALREADY);
    }
    handed.ending = true;
    handed.stillRunning = false;
    const following = this.#follow(id, handed, show)
      .catch((error) => this.#log('An ending couldn’t be followed:', error))
      .finally(() => {
        handed.ending = false;
        this.#following.delete(following);
      });
    this.#following.add(following);
    return { kind: 'ending', name: endLabel(handed.process, handed.port) };
  }

  /** Asks the process to end, or makes it; whether it was there to. */
  #send(process: ProcessInfo, force: boolean): boolean {
    if (process.isApp) {
      const answer = this.#deps.quitApp(process.pid, force);
      if (answer !== 'not-an-app') return answer === 'asked';
    }
    return this.#deps.signal(process.pid, force ? 'SIGKILL' : 'SIGTERM');
  }

  /** Waits to see how an ending went, and tells it. */
  async #follow(id: string, handed: Handed, show: number): Promise<void> {
    const { process: ended, port } = handed;
    const name = endLabel(ended, port);
    const now = this.#deps.now ?? Date.now;
    const { alive } = this.#deps;
    const until = now() + END_WAIT_MS;
    let there = true;
    while (there && now() < until) {
      await this.#wait(END_POLL_MS);
      there = alive(ended.pid);
    }
    if (there) {
      // Its number may be another's by now.
      const all = await this.#deps.processes.list({ scripts: false });
      const still = all.find((one) => one.pid === ended.pid);
      there = still !== undefined && sameProcess(ended, still);
    }
    if (there) {
      handed.stillRunning = true;
      handed.ending = false;
      this.#tell({ kind: 'still-running', id, name });
      return;
    }
    // Ended: nothing is handed out for it again this show.
    if (show === this.#show) this.#forgetId(id);
    const listeners = this.#deps.listeners;
    if (port === undefined || !listeners) {
      this.#tell({ kind: 'ended', id, name });
      return;
    }
    await this.#wait(CAME_BACK_MS);
    const pids = (await listeners(port)).filter((pid) => pid !== ended.pid);
    if (pids.length === 0) {
      this.#tell({ kind: 'ended', id, name });
      return;
    }
    // Something listens there again: what started it, if that may be
    // ended, is offered while the panel still shows, named as it is listed.
    const all = await this.#deps.processes.list();
    const again = all.find((one) => pids.includes(one.pid));
    const parent = again ? endsForGood(again.pid, all, this.#context()) : null;
    const parentId =
      parent && again && parent.pid !== again.pid && show === this.#show
        ? this.hand(parent, all)
        : null;
    this.#tell({
      kind: 'came-back',
      id,
      name,
      ...(parentId !== null && parent
        ? { parentId, parentName: endLabel(parent) }
        : {}),
    });
  }

  #forgetId(id: string): void {
    this.#handed.delete(id);
    for (const [key, one] of this.#ids) {
      if (one === id) this.#ids.delete(key);
    }
  }

  #tell(news: EndNews): void {
    try {
      this.#deps.tell?.(news);
    } catch (error) {
      this.#log('How an ending went couldn’t be told:', error);
    }
  }

  #wait(ms: number): Promise<void> {
    return (this.#deps.wait ?? sleep)(ms);
  }

  #log(message: string, error: unknown): void {
    (this.#deps.log ?? console.error)(`[system] ${message}`, error);
  }

  /** Settles once every ending under way has been followed: for tests,
   *  and for the core as it stops. */
  async idle(): Promise<void> {
    while (this.#following.size > 0) {
      await Promise.all(this.#following);
    }
  }

  /** The panel has hidden: every id handed out goes with it. Endings
   *  under way still finish, and are still told. */
  clear(): void {
    this.#show += 1;
    this.#handed.clear();
    this.#ids.clear();
  }
}

const refused = (why: string): EndAnswer => ({ kind: 'refused', why });
