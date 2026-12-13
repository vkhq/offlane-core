// SPDX-License-Identifier: GPL-3.0-or-later
// Don't Sleep's Until Something Finishes: a list of the commands running
// in the person's terminals, newest first, and of the apps that are open;
// ↵ keeps the Mac awake until the one chosen ends (`caffeinate -w`). The
// processes are read once the list opens, never while the person types,
// and each row is handed out for one show under a random id. Just before
// the Mac is kept awake for one, it is read again: one that has ended, or
// whose number macOS has given to another, isn't waited for. Ports and Top
// keep the Mac awake for a process through the same check. Which processes
// are commands is decided in shared/system/untilFinished.ts. No Electron
// import, so unit tests load it.
import { actionTitle } from '../../../shared/launcher/commands';
import type {
  ActionDescriptor,
  LauncherItem,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import { sameProcess } from '../../../shared/system/endProcess';
import {
  type ProcessInfo,
  runningFor,
  shownName,
  startedAt,
} from '../../../shared/system/processes';
import {
  type OpenAppShown,
  openApps,
  terminalCommands,
} from '../../../shared/system/untilFinished';
import type { Processes } from '../../system/processes';
import type { AwakeRequest } from './awake';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

/** The terminal command the list stands for. */
export const UNTIL_COMMAND = 'caffeinate -di -w';

export interface UntilFinishedDeps {
  processes: Pick<Processes, 'list' | 'folders'>;
  /** The apps open now; null where they can't be listed. */
  runningApps: () => readonly OpenAppShown[] | null;
  ownBundleId: string;
  /** The person's user number. */
  uid: number;
  /** Keeps the Mac awake as asked, in place of how it was, and says so. */
  stayAwake: (request: AwakeRequest) => RunDone;
  views: Pick<Views, 'push'>;
  now?: () => number;
}

/** What a row keeps the Mac awake until. */
type Target =
  | { kind: 'command'; process: ProcessInfo }
  | { kind: 'app'; pid: number; name: string };

export class UntilFinished implements ProcessList {
  private readonly rows = new Map<string, Target>();
  /** Counts each open and each hide, so a read that ends after either is
   *  dropped rather than handed out. */
  private opened = 0;

  constructor(private readonly deps: UntilFinishedDeps) {}

  /** Reads what is running, and opens the list of it. */
  async open(): Promise<RunResult> {
    const opened = ++this.opened;
    let all: ProcessInfo[];
    try {
      all = await this.deps.processes.list();
    } catch (error) {
      console.error('[launcher] The processes couldn’t be read:', error);
      return note('What is running couldn’t be read');
    }
    const commands = terminalCommands(all, this.deps.uid);
    const folders = await this.deps.processes
      .folders(commands.map(({ pid }) => pid))
      .catch(() => new Map<number, string>());
    let apps: { pid: number; name: string }[] = [];
    try {
      apps = openApps(this.deps.runningApps() ?? [], this.deps.ownBundleId);
    } catch (error) {
      console.error('[launcher] The open apps couldn’t be listed:', error);
    }
    // Opened again, or the panel hid, while it read: what this read found
    // is handed out by neither.
    if (opened !== this.opened) return { kind: 'done', hide: false };
    // Only the list open now runs.
    this.rows.clear();
    if (commands.length === 0 && apps.length === 0) {
      return note('Nothing is running to wait for');
    }
    const now = (this.deps.now ?? Date.now)();
    const commandRows = commands.map((process): LauncherItem => {
      const id = newProcessRowId();
      const folder = folders.get(process.pid) ?? null;
      this.rows.set(id, {
        kind: 'command',
        process: { ...process, folder },
      });
      const started = startedAt(process.started);
      return {
        id,
        source: 'process',
        title: shownName(process),
        subtitle: [
          folder,
          started === null ? null : `running ${runningFor(now - started)}`,
        ]
          .filter((part): part is string => !!part)
          .join(' · '),
        command: `${UNTIL_COMMAND} ${process.pid}`,
        actions: ['stay-awake-until'],
      };
    });
    const appRows = apps.map((app): LauncherItem => {
      const id = newProcessRowId();
      this.rows.set(id, { kind: 'app', ...app });
      return {
        id,
        source: 'process',
        title: app.name,
        subtitle: 'App',
        command: `${UNTIL_COMMAND} ${app.pid}`,
        actions: ['stay-awake-until'],
      };
    });
    return this.deps.views.push({
      type: 'list',
      title: 'Don’t Sleep Until…',
      searchPlaceholder: 'Search Commands and Apps…',
      sections: [
        { title: 'Commands', items: commandRows },
        { title: 'Apps', items: appRows },
      ],
    });
  }

  /**
   * Keeps the Mac awake until a process ends: read again first, and only
   * if it is still the one listed, as macOS gives an ended process's
   * number to the next.
   */
  async stayAwakeUntil(process: ProcessInfo): Promise<RunDone> {
    let all: ProcessInfo[];
    try {
      all = await this.deps.processes.list({ scripts: false });
    } catch (error) {
      console.error('[launcher] The processes couldn’t be read:', error);
      return note('What is running couldn’t be read');
    }
    const now = all.find((one) => one.pid === process.pid);
    if (!now || !sameProcess(process, now)) {
      return note('That has ended already');
    }
    return this.deps.stayAwake({
      app: { pid: process.pid, name: shownName(process) },
    });
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return this.rows.has(itemId);
  }

  actions(itemId: string): ActionDescriptor[] {
    const target = this.rows.get(itemId);
    if (!target) throw new Error('Unknown item');
    return [
      {
        id: 'stay-awake-until',
        title:
          target.kind === 'app'
            ? 'Don’t Sleep Until It Quits'
            : actionTitle('stay-awake-until', 'process'),
        group: 'main',
        shortcut: '↵',
      },
    ];
  }

  async run(run: ProcessRun): Promise<RunResult> {
    const target = this.rows.get(run.itemId);
    if (!target || run.action !== 'stay-awake-until') {
      throw new Error('Not an action for this row');
    }
    if (target.kind === 'command') {
      const done = await this.stayAwakeUntil(target.process);
      return { ...done, pop: true };
    }
    // Only an app that is open now is waited for.
    let open: { pid: number; name: string }[] = [];
    try {
      open = openApps(this.deps.runningApps() ?? [], this.deps.ownBundleId);
    } catch (error) {
      console.error('[launcher] The open apps couldn’t be listed:', error);
    }
    if (!open.some(({ pid }) => pid === target.pid)) {
      return note(`${target.name} has quit`);
    }
    return {
      ...this.deps.stayAwake({ app: { pid: target.pid, name: target.name } }),
      pop: true,
    };
  }

  /** The panel has hidden: no row runs again. */
  clear(): void {
    this.opened += 1;
    this.rows.clear();
  }
}

const note = (toast: string): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
});
