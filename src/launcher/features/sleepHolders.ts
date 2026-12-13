// SPDX-License-Identifier: GPL-3.0-or-later
// What's Keeping My Mac Awake: each app or process holding the Mac or its
// screen awake, and for how long, read from macOS's power settings once
// the row is run. ⌘⌫ ends one, asked twice, through the one ender every
// list shares; macOS's own, another user's and Offlane's are listed but
// never ended. Offlane's own Don't Sleep is listed as itself, and ending
// it lets the Mac sleep again as its own row would. Each row is handed
// out for one show under a random id. Which holds count is decided in
// shared/system/sleepHolders.ts. No Electron import, so unit tests load it.
import { actionTitle } from '../../../shared/launcher/commands';
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { ViewSection } from '../../../shared/launcher/views';
import {
  type EndContext,
  type EndFrom,
  familyOf,
  mayEndFrom,
  NOT_BY_HAND,
  protectionOf,
} from '../../../shared/system/endProcess';
import {
  type ProcessInfo,
  runningFor,
  shownName,
} from '../../../shared/system/processes';
import {
  holdText,
  type SleepHolder,
} from '../../../shared/system/sleepHolders';
import type { Processes } from '../../system/processes';
import { EndedRows } from '../system/endedRows';
import type { Ending } from '../system/ending';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

export interface SleepHoldersDeps {
  /** What holds the Mac awake now, as macOS's power settings say. */
  readHolders: () => Promise<SleepHolder[]>;
  processes: Pick<Processes, 'list'>;
  ending: Pick<Ending, 'hand' | 'press' | 'forceOffered' | 'listen'>;
  endContext: () => EndContext;
  /** Whether Offlane's own Don't Sleep is keeping the Mac awake. */
  staysAwake: () => boolean;
  /** Lets the Mac sleep again, as Don't Sleep's own row does. */
  letSleep: () => Promise<RunResult>;
  copy: (text: string) => void;
  views: Pick<Views, 'push' | 'patch'>;
}

/** What a row stands for. */
type Row =
  | { kind: 'process'; process: ProcessInfo; enderId: string | null }
  | { kind: 'own' };

export class SleepHolders implements ProcessList {
  private readonly rows = new Map<string, Row>();
  /** Counts each open and each hide, so a read that ends after either is
   *  dropped rather than handed out. */
  private opened = 0;

  /** The list as it is shown, kept true as rows end. */
  private readonly ended: EndedRows;

  constructor(private readonly deps: SleepHoldersDeps) {
    this.ended = new EndedRows(deps.views);
    deps.ending.listen((news) => {
      for (const [id, row] of this.rows) {
        if ((row.kind === 'process' ? row.enderId : null) !== news.id) continue;
        this.ended.told(id, news, () => this.offers(row));
        if (news.kind !== 'still-running') this.rows.delete(id);
        return;
      }
    });
  }

  /** Reads what holds the Mac awake, and opens the list of it. */
  async open(): Promise<RunResult> {
    const opened = ++this.opened;
    let holders: SleepHolder[];
    let all: ProcessInfo[];
    try {
      [holders, all] = await Promise.all([
        this.deps.readHolders(),
        this.deps.processes.list({ scripts: false }),
      ]);
    } catch (error) {
      console.error(
        '[launcher] What keeps the Mac awake couldn’t be read:',
        error,
      );
      return note('What keeps the Mac awake couldn’t be read');
    }
    // Opened again, or the panel hid, while it read: nothing is handed out.
    if (opened !== this.opened) return { kind: 'done', hide: false };
    // Only the list open now runs.
    this.rows.clear();
    const context = this.deps.endContext();
    const yours: LauncherItem[] = [];
    const macos: LauncherItem[] = [];
    for (const holder of holders) {
      // One that has ended since is left out; so is one whose number has
      // gone to a process with another name.
      const process = all.find(({ pid }) => pid === holder.pid);
      if (!process || !samePmsetName(holder.name, process.name)) continue;
      const held = `${holdText(holder.kinds)} · for ${runningFor(holder.heldMs)}`;
      // Programs that only hold the Mac awake look alike, so what started
      // each is said: the app or the terminal it came from.
      const family = familyOf(process.pid, all, context);
      const by = family.length > 1 ? ` · started by ${family[0].name}` : '';
      const id = newProcessRowId();
      const protection = protectionOf(process, all, context);
      if (
        protection === 'offlane' &&
        process.name === 'caffeinate' &&
        this.deps.staysAwake()
      ) {
        this.rows.set(id, { kind: 'own' });
        yours.push({
          id,
          source: 'process',
          title: 'Don’t Sleep',
          subtitle: `Offlane · ${held}`,
          actions: ['end-process'],
        });
        continue;
      }
      const enderId =
        protection === null ? this.deps.ending.hand(process, all) : null;
      const row: Row = { kind: 'process', process, enderId };
      this.rows.set(id, row);
      const theirs = protection === 'macos' || protection === 'other-user';
      (theirs ? macos : yours).push({
        id,
        source: 'process',
        title: shownName(process),
        subtitle:
          protection === 'other-user'
            ? `Another user’s · ${held}`
            : `${held}${by}`,
        actions: this.offers(row),
      });
    }
    if (yours.length === 0 && macos.length === 0) {
      return note('Nothing is keeping your Mac awake');
    }
    const sections: ViewSection[] = [
      { title: 'Apps and Processes', items: yours },
      { title: 'macOS', items: macos },
    ].filter(({ items }) => items.length > 0);
    const pushed = this.deps.views.push({
      type: 'list',
      title: 'What’s Keeping My Mac Awake',
      searchPlaceholder: 'Search Apps and Processes…',
      sections,
    });
    this.ended.shown(pushed.viewId, sections);
    return pushed;
  }

  /** What a row may do now: Force End only once End Process didn't. */
  private offers(row: Row): ActionId[] {
    if (row.kind === 'own') return ['end-process'];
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
    return this.offers(row).map((id, index) => ({
      id,
      title:
        row.kind === 'own'
          ? 'Let the Mac Sleep Again'
          : row.process.isApp && id === 'end-process'
            ? 'Quit App'
            : row.process.isApp && id === 'force-end-process'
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
    if (run.action === 'copy-pid' && row.kind === 'process') {
      this.deps.copy(String(row.process.pid));
      return note('Process ID copied');
    }
    // Ending anything, Offlane's own Don't Sleep too, is only ever by
    // hand, from the panel.
    if (!mayEndFrom(from)) return note(NOT_BY_HAND);
    if (row.kind === 'own') {
      const done = await this.deps.letSleep();
      return done.kind === 'done' ? { ...done, pop: true } : done;
    }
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

/** Whether the name pmset gives a process is that process's: pmset may cut
 *  a long name short. */
const samePmsetName = (pmset: string, name: string) =>
  pmset.length > 0 && name.startsWith(pmset);

const note = (toast: string): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
});
