// SPDX-License-Identifier: GPL-3.0-or-later
// My Mac Is Slow: once its row is run, the Mac is read as the Activity
// Board reads it (the processor over two readings, memory, the startup
// disk and heat), with how long it has been on, and what is wrong is said
// in one sentence above a row for each thing measured. Each row opens what
// helps: Top, Disk Tidy, the Activity Board, or Restart, which asks twice
// itself and runs only for a press in the panel. Rows are handed out for
// one show under random ids. What is wrong is decided in
// shared/system/slow.ts. No Electron import, so unit tests load it.
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { ActivityLive } from '../../../shared/system/activity';
import { type EndFrom, mayEndFrom } from '../../../shared/system/endProcess';
import {
  type SlowHelp,
  type SlowReading,
  slowReport,
} from '../../../shared/system/slow';
import type { LiveProcesses } from '../../system/activity';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

/** The key the Activity Board is watched under while the Mac is read. */
export const SLOW_WATCHER = 'launcher:slow';
/** The longest the board's reading is waited for. */
export const SLOW_READ_MS = 6000;

/** What a press that wasn't in the panel is told of Restart. */
export const RESTART_BY_HAND =
  'Your Mac can only be restarted from the launcher';

export interface MacSlowDeps {
  /** Reads the Mac; it rejects where it can't. */
  read: () => Promise<SlowReading>;
  openTop: () => RunResult | Promise<RunResult>;
  openTidy: () => Promise<RunResult>;
  openBoard: () => Promise<RunResult>;
  /** Restarts the Mac as its own command does, asked twice there. No
   *  default: a test must give a fake. */
  restart: () => Promise<RunResult>;
  views: Pick<Views, 'push'>;
}

/** What each help is offered as. */
const OFFERS: Record<SlowHelp, { action: ActionId; title: string }> = {
  top: { action: 'open', title: 'Open Top' },
  tidy: { action: 'open', title: 'Open Disk Tidy' },
  board: { action: 'open-activity-board', title: 'Open Activity Board' },
  restart: { action: 'restart-app', title: 'Restart Your Mac' },
};

export class MacSlow implements ProcessList {
  /** Each row handed out this show, and what it opens. */
  private readonly rows = new Map<string, SlowHelp>();
  /** Counts each open and each hide, so a read that ends after either is
   *  dropped rather than handed out. */
  private opened = 0;

  constructor(private readonly deps: MacSlowDeps) {}

  /** Reads the Mac, and opens what it says. */
  async open(): Promise<RunResult> {
    const opened = ++this.opened;
    let reading: SlowReading;
    try {
      reading = await this.deps.read();
    } catch (error) {
      console.error('[launcher] The Mac couldn’t be read:', error);
      return note('Your Mac couldn’t be read just now', true);
    }
    if (opened !== this.opened) return { kind: 'done', hide: false };
    this.rows.clear();
    const report = slowReport(reading);
    const row = (
      help: SlowHelp,
      title: string,
      subtitle?: string,
    ): LauncherItem => {
      const id = newProcessRowId();
      this.rows.set(id, help);
      return {
        id,
        source: 'process',
        title,
        ...(subtitle && { subtitle }),
        enter: OFFERS[help].title,
        label: 'Reading',
        actions: [OFFERS[help].action],
      };
    };
    return this.deps.views.push({
      type: 'list',
      title: 'My Mac Is Slow',
      sections: [
        {
          items: [row(report.help, report.sentence, OFFERS[report.help].title)],
        },
        {
          title: 'What Was Measured',
          items: report.lines.map((line) =>
            row(line.help, line.title, line.note),
          ),
        },
      ],
    });
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return this.rows.has(itemId);
  }

  actions(itemId: string): ActionDescriptor[] {
    const help = this.rows.get(itemId);
    if (!help) throw new Error('Unknown item');
    const { action, title } = OFFERS[help];
    return [{ id: action, title, group: 'main', shortcut: '↵' }];
  }

  async run(run: ProcessRun, from: EndFrom): Promise<RunResult> {
    const help = this.rows.get(run.itemId);
    if (!help || OFFERS[help].action !== run.action) {
      throw new Error('Not an action for this row');
    }
    switch (help) {
      case 'top':
        return this.deps.openTop();
      case 'tidy':
        return this.deps.openTidy();
      case 'board':
        return this.deps.openBoard();
      case 'restart':
        // Restarting the Mac is only ever by hand, from the panel.
        return mayEndFrom(from)
          ? this.deps.restart()
          : note(RESTART_BY_HAND, true);
    }
  }

  /** The panel has hidden: no row runs again. */
  clear(): void {
    this.opened += 1;
    this.rows.clear();
  }
}

/** The Activity Board, as one reading of it needs it. */
export interface Board {
  watch: (connection: string, on: boolean) => ActivityLive | null;
  listen: (listener: (live: LiveProcesses) => void) => () => void;
}

/**
 * One reading of the board that tells the processor's use, which takes
 * two readings: this counts as a board until it comes, or until `ms` has
 * passed, when the latest is answered whatever it holds. The board stops
 * reading once nothing else is looking.
 */
export function readBoardOnce(
  board: Board,
  ms: number = SLOW_READ_MS,
): Promise<ActivityLive | null> {
  return new Promise((resolve) => {
    let done = false;
    let stopListening = () => {};
    const finish = (live: ActivityLive | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stopListening();
      board.watch(SLOW_WATCHER, false);
      resolve(live);
    };
    const timer = setTimeout(() => finish(board.watch(SLOW_WATCHER, true)), ms);
    // Each reading is told to listeners once it is the latest.
    stopListening = board.listen(() => {
      const latest = board.watch(SLOW_WATCHER, true);
      if (latest?.cpu) finish(latest);
    });
    const now = board.watch(SLOW_WATCHER, true);
    if (now?.cpu) finish(now);
  });
}

const note = (toast: string, slow = false): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
  ...(slow && { slow: true }),
});
