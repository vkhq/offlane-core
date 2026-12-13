// SPDX-License-Identifier: GPL-3.0-or-later
// What's Using This: the apps and processes that have a file, a folder or
// a disk open, found with `lsof` once a row is run, most often when a disk
// won't eject. The view opens at once and fills in once `lsof` is done; a
// read that ends after the view has gone, or the panel has hidden, is
// dropped. Each may be quit or ended with ↵, asked twice, through the one
// ender every list shares; macOS's own, another user's and Offlane's are
// listed but never ended. Only the person's own processes can be seen
// without an administrator, and the view says so. Each cell is handed out
// for one show under a random id. What `lsof` is asked is decided in
// shared/system/inUse.ts. No Electron import, so unit tests load it.
import { actionTitle } from '../../../shared/launcher/commands';
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type {
  GridCell,
  GridSection,
  GridView,
} from '../../../shared/launcher/views';
import {
  type EndContext,
  type EndFrom,
  mayEndFrom,
  NOT_BY_HAND,
  type Protection,
  protectionOf,
} from '../../../shared/system/endProcess';
import {
  inUseArgs,
  inUseCommand,
  type InUseKind,
  inUseKindOf,
  inUseTitle,
  IN_USE_LIMIT_MS,
  IN_USE_MAX_BYTES,
  LSOF_FILE,
  nameOfPath,
  readInUse,
} from '../../../shared/system/inUse';
import {
  type ProcessInfo,
  runningFor,
  shownName,
  startedAt,
} from '../../../shared/system/processes';
import type { Processes, RunProgram } from '../../system/processes';
import type { Ending } from '../system/ending';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

export interface WhatsUsingDeps {
  /** Runs a program by its full path, with a time limit, a limit on what
   *  it prints, and a signal that stops it. */
  run: RunProgram;
  /** Every process, for what each found is called. */
  processes: Pick<Processes, 'list'>;
  ending: Pick<Ending, 'hand' | 'press' | 'forceOffered' | 'listen'>;
  endContext: () => EndContext;
  /** The disks other than the Mac's own, by their full paths. */
  disks: () => Promise<string[]>;
  /** Whether a path is a folder; null where it is gone. */
  isFolder: (path: string) => Promise<boolean | null>;
  copy: (text: string) => void;
  views: Pick<Views, 'push' | 'pushGrid' | 'patch'>;
  now?: () => number;
}

/** What a cell stands for: a process, and its ender id, or null for one
 *  that may never be ended. */
interface Row {
  process: ProcessInfo;
  enderId: string | null;
}

/** Said beside a process that may never be ended. */
const PROTECTED: Record<Protection, string> = {
  macos: 'Part of macOS',
  'other-user': 'Another user’s',
  offlane: 'Offlane’s own',
};

/** The view, as it opens. */
const view = (path: string, empty: string): GridView => ({
  type: 'grid',
  title: inUseTitle(path),
  columns: 1,
  look: 'bars',
  search: 'main',
  searchPlaceholder: 'Search Apps and Processes…',
  keys: [{ keys: ['↵'], action: 'end-process', label: 'Quit' }],
  empty,
  sections: [],
});

/** What is said where nothing was found. */
const NOTHING = 'Nothing of yours has it open';

export class WhatsUsing implements ProcessList {
  /** The disks offered this show, by row id. */
  private readonly disks = new Map<string, string>();
  private readonly rows = new Map<string, Row>();
  private cells: GridCell[] = [];
  /** Stops the read under way, if any. */
  private reading: AbortController | null = null;
  /** Counts each open and each hide, so a read that ends after either is
   *  dropped rather than handed out. */
  private opened = 0;
  /** Shows the open view's cells again; nothing while none is open. */
  private redraw: () => void = () => {};

  constructor(private readonly deps: WhatsUsingDeps) {
    deps.ending.listen((news) => {
      for (const [id, row] of this.rows) {
        if (row.enderId !== news.id) continue;
        // One still running keeps its cell, and ⌘K offers Force End.
        if (news.kind === 'still-running') return;
        this.rows.delete(id);
        this.cells = this.cells.filter((cell) => cell.id !== id);
        this.redraw();
        return;
      }
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Lists the disks other than the Mac's own, to choose one. */
  async openDisks(): Promise<RunResult> {
    const opened = ++this.opened;
    let disks: string[];
    try {
      disks = await this.deps.disks();
    } catch (error) {
      console.error('[launcher] The disks couldn’t be read:', error);
      disks = [];
    }
    if (opened !== this.opened) return { kind: 'done', hide: false };
    if (disks.length === 0) return note('No other disk is connected');
    this.disks.clear();
    const items = disks.map((disk): LauncherItem => {
      const id = newProcessRowId();
      this.disks.set(id, disk);
      return {
        id,
        source: 'process',
        title: nameOfPath(disk),
        subtitle: 'What has it open, so it won’t eject',
        command: inUseCommand('disk', disk),
        enter: 'Find What’s Using It',
        label: 'Disk',
        actions: ['run'],
      };
    });
    return this.deps.views.push({
      type: 'list',
      title: 'What’s Using a Disk',
      sections: [{ title: 'Disks', items }],
    });
  }

  /** Opens the list for a file or folder, or a disk, by its path. */
  async openPath(path: string): Promise<RunResult> {
    const folder = await this.deps.isFolder(path).catch(() => null);
    if (folder === null)
      return note(`${nameOfPath(path)} isn’t there any more`);
    return this.openFor(inUseKindOf(path, folder), path);
  }

  /** Opens the view at once, and fills it once `lsof` is done. */
  openFor(kind: InUseKind, path: string): RunResult {
    this.stop();
    const opened = ++this.opened;
    const args = inUseArgs(kind, path);
    if (!args) throw new Error('Not something to look at');
    this.rows.clear();
    this.cells = [];
    let query = '';
    const pushed = this.deps.views.pushGrid(
      view(path, 'Looking for what has it open…'),
      (typed) => {
        query = typed.trim().toLowerCase();
        return this.sections(query);
      },
    );
    const reading = new AbortController();
    this.reading = reading;
    this.redraw = () =>
      void this.deps.views.patch(
        pushed.viewId,
        this.cells.length === 0
          ? { op: 'replace', payload: view(path, NOTHING) }
          : { op: 'set-cells', payload: this.sections(query) },
      );
    this.read(args, reading.signal)
      .then((found) => {
        if (opened !== this.opened || reading.signal.aborted) return;
        if (found === null) {
          this.deps.views.patch(pushed.viewId, {
            op: 'replace',
            payload: view(path, `What has it open couldn’t be read`),
          });
          return;
        }
        this.cells = this.cellsOf(
          found.named,
          found.all,
          inUseCommand(kind, path),
        );
        this.redraw();
      })
      .catch((error: unknown) => {
        console.error('[launcher] What has it open couldn’t be shown:', error);
      })
      .finally(() => {
        if (this.reading === reading) this.reading = null;
      });
    return pushed;
  }

  /** The processes that have it open, and every process; null where
   *  `lsof` couldn't be run. */
  private async read(
    args: string[],
    signal: AbortSignal,
  ): Promise<{ named: ProcessInfo[]; all: ProcessInfo[] } | null> {
    let pids: number[];
    try {
      const out = await this.deps.run(LSOF_FILE, args, {
        timeoutMs: IN_USE_LIMIT_MS,
        maxBytes: IN_USE_MAX_BYTES,
        signal,
      });
      // lsof ends with 1 where it found nothing.
      if (out.code !== 0 && out.code !== 1) return null;
      pids = readInUse(out.stdout);
    } catch (error) {
      if (!signal.aborted) {
        console.error('[launcher] lsof didn’t finish:', error);
      }
      return null;
    }
    if (pids.length === 0) return { named: [], all: [] };
    let all: ProcessInfo[];
    try {
      all = await this.deps.processes.list();
    } catch (error) {
      console.error('[launcher] The processes couldn’t be read:', error);
      return null;
    }
    const found = new Set(pids);
    return { named: all.filter(({ pid }) => found.has(pid)), all };
  }

  private cellsOf(
    named: ProcessInfo[],
    all: ProcessInfo[],
    command: string,
  ): GridCell[] {
    const context = this.deps.endContext();
    const sorted = [...named].sort(
      (a, b) =>
        Number(b.isApp) - Number(a.isApp) ||
        shownName(a).localeCompare(shownName(b), 'en') ||
        a.pid - b.pid,
    );
    return sorted.map((process) => {
      const protection = protectionOf(process, all, context);
      const enderId =
        protection === null ? this.deps.ending.hand(process, all) : null;
      const row: Row = { process, enderId };
      const id = newProcessRowId();
      this.rows.set(id, row);
      const twin = sorted.some(
        (one) => one !== process && shownName(one) === shownName(process),
      );
      const offers = this.offers(row);
      return {
        id,
        title: shownName(process),
        command,
        glyph: shownName(process).slice(0, 1).toUpperCase() || '?',
        keys:
          offers[0] === 'end-process'
            ? [
                {
                  keys: ['↵'],
                  action: 'end-process',
                  label: process.isApp ? 'Quit' : 'End',
                },
              ]
            : [{ keys: ['↵'], action: 'copy-pid', label: 'Copy Process ID' }],
        bar: {
          share: 0,
          columns: [this.textOf(process, protection, twin)],
        },
      };
    });
  }

  /** What a cell says beside its name: what it is, where it runs, for how
   *  long, and its number where another has the same name. */
  private textOf(
    process: ProcessInfo,
    protection: Protection | null,
    twin: boolean,
  ): string {
    const started = startedAt(process.started);
    return [
      process.isApp ? 'App' : 'Process',
      ...(started === null ? [] : [runningFor(this.now() - started)]),
      ...(twin ? [`Number ${process.pid}`] : []),
      ...(protection === null ? [] : [PROTECTED[protection]]),
    ].join(' · ');
  }

  private sections(query: string): GridSection[] {
    const cells = this.cells.filter(({ title }) =>
      title.toLowerCase().includes(query),
    );
    return cells.length === 0 ? [] : [{ cells }];
  }

  /** What a row may do now: Force End only once End Process didn't. */
  private offers(row: Row): ActionId[] {
    if (row.enderId === null) return ['copy-pid'];
    return this.deps.ending.forceOffered(row.enderId)
      ? ['end-process', 'force-end-process', 'copy-pid']
      : ['end-process', 'copy-pid'];
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return this.rows.has(itemId) || this.disks.has(itemId);
  }

  actions(itemId: string): ActionDescriptor[] {
    if (this.disks.has(itemId)) {
      return [
        {
          id: 'run',
          title: 'Find What’s Using It',
          group: 'main',
          shortcut: '↵',
        },
      ];
    }
    const row = this.rows.get(itemId);
    if (!row) throw new Error('Unknown item');
    const app = row.process.isApp;
    return this.offers(row).map((id, index) => ({
      id,
      title:
        app && id === 'end-process'
          ? 'Quit App'
          : app && id === 'force-end-process'
            ? 'Force Quit'
            : actionTitle(id, 'process'),
      group: id === 'force-end-process' ? 'danger' : 'main',
      ...(index === 0 && { shortcut: '↵' }),
      ...(id === 'end-process' && { shortcut: '⌘⌫' }),
    }));
  }

  async run(run: ProcessRun, from: EndFrom): Promise<RunResult> {
    const disk = this.disks.get(run.itemId);
    if (disk !== undefined) {
      if (run.action !== 'run') throw new Error('Not an action for this row');
      return this.openFor('disk', disk);
    }
    const row = this.rows.get(run.itemId);
    if (!row || !this.offers(row).includes(run.action)) {
      throw new Error('Not an action for this row');
    }
    if (run.action === 'copy-pid') {
      this.deps.copy(String(row.process.pid));
      return note('Process ID copied');
    }
    // Ending is only ever by hand, from the panel.
    if (!mayEndFrom(from)) return note(NOT_BY_HAND);
    if (row.enderId === null) throw new Error('Not an action for this row');
    const { said } = await this.deps.ending.press(row.enderId, {
      from,
      force: run.action === 'force-end-process',
    });
    return said;
  }

  /** The view is no longer seen: a read under way is stopped. */
  stop(): void {
    this.reading?.abort();
    this.reading = null;
  }

  /** The panel has hidden: nothing is read, and no row runs again. */
  clear(): void {
    this.stop();
    this.opened += 1;
    this.rows.clear();
    this.disks.clear();
    this.cells = [];
    this.redraw = () => {};
  }
}

const note = (toast: string): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
});
