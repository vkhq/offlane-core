// SPDX-License-Identifier: GPL-3.0-or-later
// Ending a process from one of the launcher's lists (Ports, Top, What's
// Keeping My Mac Awake), as the panel sees it: a press is passed to the one
// ProcessEnder, which owns every rule (src/system/endProcess.ts), and what
// it answers is said as the panel says anything. How each ending went is
// told later, to whichever list asked for it. Only a press in the panel
// ends anything: a list passes on where a press came from, and the ender
// refuses any other. No Electron import, so unit tests load it.
import type { RunningApp } from '../../../shared/launcher/appActions';
import type { RunDone } from '../../../shared/launcher/types';
import type { EndFrom } from '../../../shared/system/endProcess';
import type { ProcessInfo } from '../../../shared/system/processes';
import type {
  EndAnswer,
  EndNews,
  ProcessEnder,
  QuitAnswer,
} from '../../system/endProcess';

export type Ender = Pick<ProcessEnder, 'hand' | 'end' | 'forceOffered'>;

/** What the panel says of an answer to a press. */
export function saidOf(answer: EndAnswer): RunDone {
  switch (answer.kind) {
    case 'ask':
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: answer.question,
      };
    case 'ending':
      return { kind: 'done', hide: false, toast: `Ending ${answer.name}…` };
    case 'refused':
      return { kind: 'done', hide: false, toast: answer.why, slow: true };
  }
}

/** The ender, shared by every list, with how each ending went told to the
 *  list that asked. */
export class Ending {
  private readonly listeners = new Set<(news: EndNews) => void>();
  private ender: Ender | null = null;

  /** The ender, once it is made: it is told its news through `told`. */
  use(ender: Ender): void {
    this.ender = ender;
  }

  private get(): Ender {
    if (!this.ender) throw new Error('Processes can’t be ended here');
    return this.ender;
  }

  /** Hands out a process for this show; its ender id, or null for one
   *  that may never be ended. */
  hand(
    process: ProcessInfo,
    all: readonly ProcessInfo[],
    port?: number,
  ): string | null {
    return this.ender ? this.ender.hand(process, all, port) : null;
  }

  /** Whether Force End is offered on an ender id without asking again. */
  forceOffered(id: string): boolean {
    return this.ender?.forceOffered(id) ?? false;
  }

  /** A press of End Process or Force End. */
  async press(
    id: string,
    options: { from: EndFrom; force?: boolean },
  ): Promise<{ answer: EndAnswer; said: RunDone }> {
    const answer = await this.get().end(id, options);
    return { answer, said: saidOf(answer) };
  }

  /** Listens for how endings go, until what it answers is called. */
  listen(listener: (news: EndNews) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The ender's news, for every list listening. */
  told(news: EndNews): void {
    for (const listener of this.listeners) {
      try {
        listener(news);
      } catch (error) {
        console.error('[launcher] An ending couldn’t be shown:', error);
      }
    }
  }
}

/** What the native part offers for quitting an app. */
export interface AppQuitter {
  runningApps?(): RunningApp[];
  quitApp?(pid: number, force: boolean): boolean;
}

/**
 * Asks an app to quit through the native part, as the ender needs it:
 * `not-an-app` only for a process macOS doesn't list among its open apps;
 * `refused` for one it lists that couldn't be asked, and wherever the
 * native part is missing, so an app is never sent a signal in place of
 * being asked, which would lose its unsaved work.
 */
export function quitAppWith(
  native: () => AppQuitter | null,
): (pid: number, force: boolean) => QuitAnswer {
  return (pid, force) => {
    const part = native();
    if (!part?.runningApps || !part.quitApp) return 'refused';
    try {
      const listed = part.runningApps().some((app) => app.pid === pid);
      if (!listed) return 'not-an-app';
      return part.quitApp(pid, force) ? 'asked' : 'refused';
    } catch (error) {
      console.error('[launcher] An app couldn’t be asked to quit:', error);
      return 'refused';
    }
  };
}
