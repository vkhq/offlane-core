// SPDX-License-Identifier: GPL-3.0-or-later
// Kill by Name: "kill node", "killall chrome" and the like list the apps and
// processes running with that name, once the row is run. Each may be ended
// with ↵ or ⌘⌫, asked twice, through the one ender every list shares;
// macOS's own, another user's and Offlane's are listed but never ended.
// Nothing is ended by the name itself, even where it names only one: the
// person picks the row. Each row is handed out for one show under a random
// id. Which processes a name names is decided in shared/system/killByName.ts.
// No Electron import, so unit tests load it.
import { actionTitle } from '../../../shared/launcher/commands';
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { ViewSection } from '../../../shared/launcher/views';
import { isNamed, namedProcesses } from '../../../shared/system/killByName';
import {
  type EndContext,
  type EndFrom,
  mayEndFrom,
  NOT_BY_HAND,
  type Protection,
  protectionOf,
} from '../../../shared/system/endProcess';
import {
  type ProcessInfo,
  runningFor,
  shownName,
  startedAt,
} from '../../../shared/system/processes';
import type { Processes } from '../../system/processes';
import { EndedRows } from '../system/endedRows';
import type { Ending } from '../system/ending';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

export interface KillByNameDeps {
  /** Every process, with the folders of those `wanted` says. */
  processes: Pick<Processes, 'withFolders'>;
  ending: Pick<Ending, 'hand' | 'press' | 'forceOffered' | 'listen'>;
  endContext: () => EndContext;
  copy: (text: string) => void;
  views: Pick<Views, 'push' | 'patch'>;
  now?: () => number;
}

/** What a row stands for: a process, and its ender id, or null for one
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

export class KillByName implements ProcessList {
  private readonly rows = new Map<string, Row>();
  /** Counts each open and each hide, so a read that ends after either is
   *  dropped rather than handed out. */
  private opened = 0;

  /** The list as it is shown, kept true as rows end. */
  private readonly ended: EndedRows;

  constructor(private readonly deps: KillByNameDeps) {
    this.ended = new EndedRows(deps.views);
    deps.ending.listen((news) => {
      for (const [id, row] of this.rows) {
        if (row.enderId !== news.id) continue;
        this.ended.told(id, news, () => this.offers(row));
        if (news.kind !== 'still-running') this.rows.delete(id);
        return;
      }
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Reads what runs with a name, and opens the list of it. */
  async open(name: string): Promise<RunResult> {
    const opened = ++this.opened;
    let all: ProcessInfo[];
    try {
      // Folders by name only, and only of the person's own processes that
      // are named: they tell two of the same program apart.
      all = await this.deps.processes.withFolders(
        (one) => isNamed(one, name) && !one.isApp && !one.system,
      );
    } catch (error) {
      console.error('[launcher] What is running couldn’t be read:', error);
      return note('What is running couldn’t be read');
    }
    // Opened again, or the panel hid, while it read: nothing is handed out.
    if (opened !== this.opened) return { kind: 'done', hide: false };
    this.rows.clear();
    const named = namedProcesses(all, name);
    if (named.length === 0) return note(`Nothing called ${name} is running`);
    const context = this.deps.endContext();
    const yours: LauncherItem[] = [];
    const theirs: LauncherItem[] = [];
    for (const process of named) {
      const protection = protectionOf(process, all, context);
      const enderId =
        protection === null ? this.deps.ending.hand(process, all) : null;
      const row: Row = { process, enderId };
      const id = newProcessRowId();
      this.rows.set(id, row);
      const mine = protection === null || protection === 'offlane';
      (mine ? yours : theirs).push({
        id,
        source: 'process',
        title: shownName(process),
        subtitle: this.subtitleOf(process, protection),
        ...(process.isApp && {
          label: 'App',
          ...(enderId !== null && { enter: 'Quit App' }),
        }),
        actions: this.offers(row),
      });
    }
    const sections: ViewSection[] = [
      { title: 'Apps and Processes', items: yours },
      { title: 'macOS and Other Users', items: theirs },
    ].filter(({ items }) => items.length > 0);
    const pushed = this.deps.views.push({
      type: 'list',
      title: 'Kill by Name',
      searchPlaceholder: 'Search Apps and Processes…',
      sections,
    });
    this.ended.shown(pushed.viewId, sections);
    return pushed;
  }

  /** What a row says under its name: what it is, where it runs, and for
   *  how long. */
  private subtitleOf(
    process: ProcessInfo,
    protection: Protection | null,
  ): string {
    const started = startedAt(process.started);
    const parts = [
      process.isApp ? 'App' : process.name,
      ...(process.folder ? [`in ${process.folder}`] : []),
      ...(started === null ? [] : [runningFor(this.now() - started)]),
      ...(protection === null ? [] : [PROTECTED[protection]]),
    ];
    // The program is said only where the name shown isn't it already.
    if (!process.isApp && parts[0] === shownName(process)) parts.shift();
    return parts.join(' · ');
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
    return this.rows.has(itemId);
  }

  actions(itemId: string): ActionDescriptor[] {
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

  /** The panel has hidden: no row runs again. */
  clear(): void {
    this.opened += 1;
    this.rows.clear();
    this.ended.clear();
  }
}

const note = (toast: string): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
});
