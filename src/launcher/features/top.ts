// SPDX-License-Identifier: GPL-3.0-or-later
// Top in the launcher: "top", "htop", "cpu" and the like open a heat map
// of the apps, each block's size its memory and its colour its share of
// the processor; ⌘P gives a list by processor, memory or energy, or every
// process alone. It shares the Activity Board's two-second reading, which
// is taken only while something is looking: this view counts as a board
// while it is open, and stops counting when it closes, when the person is
// back in the main search, and when the panel hides. `ps` adds macOS's
// processes to each reading. The order holds still for a few seconds
// after any key, so nothing moves under the key that quits it. ↵ brings an
// app to the front; ⌘⌫ quits it (or ends a process), asked twice, through
// the one ender every list shares. What each block and row says is decided
// in shared/launcher/topView.ts. No Electron import, so unit tests load
// it.
import { actionTitle } from '../../../shared/launcher/commands';
import { Confirm } from '../../../shared/launcher/confirm';
import { OrderHold } from '../../../shared/launcher/holdOrder';
import {
  TOP_FILTER,
  TOP_LOOKS,
  topCell,
  topCells,
  topEndable,
  type TopMode,
  topModeOf,
  topOffers,
  topOrder,
} from '../../../shared/launcher/topView';
import type {
  ActionDescriptor,
  ActionId,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { GridSection, GridView } from '../../../shared/launcher/views';
import {
  type EndContext,
  type EndFrom,
  ENDED_ALREADY,
  mayEndFrom,
  NOT_BY_HAND,
} from '../../../shared/system/endProcess';
import {
  groupHold,
  type HoldMove,
  type HoldState,
  holdStateOf,
  holdTargets,
} from '../../../shared/system/holds';
import type { ProcessInfo } from '../../../shared/system/processes';
import {
  groupTop,
  type PsUsage,
  type TopGroup,
  type TopProcess,
  topProcesses,
} from '../../../shared/system/top';
import type { LiveProcesses } from '../../system/activity';
import type { Processes } from '../../system/processes';
import { type After, Asked } from '../system/asked';
import type { Holds } from '../system/holds';
import type { Ending } from '../system/ending';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

/** The key Top watches the Activity Board's reading under. */
export const TOP_WATCHER = 'launcher:top';

export interface TopListDeps {
  /** The Activity Board's reading: Top counts as a board while open. */
  board: {
    watch: (connection: string, on: boolean) => unknown;
    listen: (listener: (live: LiveProcesses) => void) => () => void;
  };
  /** What `ps` says each process uses; it rejects where it can't. */
  psUsage: () => Promise<PsUsage[]>;
  /** Every process, read again just before one is ended. */
  processes: Pick<Processes, 'list'>;
  ending: Pick<Ending, 'hand' | 'press' | 'forceOffered'>;
  views: Pick<Views, 'pushGrid' | 'patch'>;
  uid: number;
  /** Offlane's own bundles. */
  ownApps: () => readonly string[];
  /** Brings an app to the front, by its bundle. */
  openApp: (path: string) => Promise<void>;
  hidePanel: () => Promise<void>;
  openBoard: () => Promise<RunResult>;
  copy: (text: string) => void;
  stayAwakeUntil: (process: ProcessInfo) => Promise<RunResult>;
  /** Slow Down and Pause: the one owner of what is held, and what may be
   *  held. Without both, neither is offered. */
  holds?: Pick<Holds, 'apply' | 'held'>;
  endContext?: () => EndContext;
  now?: () => number;
  /** Runs something once, later: a timer, unless a test says. */
  later?: After;
}

/** The open view. */
interface Session {
  viewId: string;
  mode: TopMode;
  query: string;
  /** The apps as last read, and every process apart. */
  groups: TopGroup[];
  apart: TopGroup[];
  hold: OrderHold;
  stop: () => void;
  /** Told once the first reading is in. */
  read: () => void;
  reading: boolean;
  /** How each group is held, by its key, as last read. */
  held: Map<string, HoldState>;
}

export class TopList implements ProcessList {
  /** Each group's row this show, and each row's group as last read. */
  private readonly ids = new Map<string, string>();
  private readonly rows = new Map<string, TopGroup>();
  /** What each row's ending goes by, once it was asked for. */
  private readonly enderIds = new Map<string, string>();
  /** The cell that stands for the small blocks joined. */
  private othersId = newProcessRowId();
  private session: Session | null = null;
  private readonly asked: Asked;
  private readonly confirm: Confirm;
  /** Counts each hide, so a press that ends after one leaves nothing. */
  private shows = 0;

  constructor(private readonly deps: TopListDeps) {
    this.asked = new Asked(deps.later);
    this.confirm = new Confirm(deps.now);
  }

  /** Opens the map, and starts sharing the board's reading. */
  open(): RunResult {
    this.stop();
    const session: Session = {
      viewId: '',
      mode: 'map',
      query: '',
      groups: [],
      apart: [],
      hold: new OrderHold(this.deps.now),
      stop: () => {},
      read: () => {},
      reading: false,
      held: new Map(),
    };
    const view = (empty: string): GridView => ({
      type: 'grid',
      title: 'Top',
      columns: TOP_LOOKS.map.columns,
      look: TOP_LOOKS.map.look,
      looks: TOP_LOOKS,
      filter: TOP_FILTER,
      search: 'main',
      searchPlaceholder: 'Search Apps…',
      keys: [
        { keys: ['↵'], action: 'switch-to-app', label: 'Show App' },
        { keys: ['⌘', '⌫'], action: 'end-process', label: 'Quit' },
      ],
      empty,
      sections: [],
    });
    const pushed = this.deps.views.pushGrid(
      view('Reading what each app uses…'),
      (query, filter) => {
        session.query = query;
        const mode = topModeOf(filter);
        // Another order was asked for, so the one shown isn't held.
        if (mode === session.mode) session.hold.key();
        else session.hold.clear();
        session.mode = mode;
        return this.sections(session);
      },
    );
    session.viewId = pushed.viewId;
    session.read = () => {
      // From here an empty view means that nothing has the name typed.
      session.read = () => {};
      this.deps.views.patch(session.viewId, {
        op: 'replace',
        payload: view('Nothing running has that name'),
      });
    };
    const unlisten = this.deps.board.listen((live) => {
      this.round(session, live).catch((error: unknown) => {
        console.error('[launcher] Top couldn’t be shown:', error);
      });
    });
    session.stop = () => {
      unlisten();
      this.deps.board.watch(TOP_WATCHER, false);
    };
    this.session = session;
    this.deps.board.watch(TOP_WATCHER, true);
    return pushed;
  }

  /** A reading of the board's: `ps` adds the rest, and it is shown. */
  private async round(session: Session, live: LiveProcesses): Promise<void> {
    if (session.reading || this.session !== session) return;
    session.reading = true;
    try {
      const ps = await this.deps.psUsage().catch((error: unknown) => {
        console.error('[launcher] The processes couldn’t be read:', error);
        return [] as PsUsage[];
      });
      if (this.session !== session) return;
      const processes = topProcesses({
        ...live,
        ps,
        uid: this.deps.uid,
        ownApps: this.deps.ownApps(),
      });
      session.groups = groupTop(processes);
      session.apart = groupTop(processes, true);
      session.held = this.heldByKey(processes);
      this.forgetGone(session);
      session.read();
      this.redraw(session);
    } finally {
      session.reading = false;
    }
  }

  /** How each group is held, by its key, from the processes in it: an app
   *  is paused if any of its processes is. Matched by number only, for
   *  what is shown; a hold made checks each process again. */
  private heldByKey(
    processes: readonly Pick<TopProcess, 'pid' | 'app'>[],
  ): Map<string, HoldState> {
    const held = new Map<string, HoldState>();
    const kept = this.deps.holds?.held() ?? [];
    if (kept.length === 0) return held;
    for (const one of processes) {
      const found = kept.find(({ pid }) => pid === one.pid);
      if (!found) continue;
      for (const key of [
        `pid:${one.pid}`,
        ...(one.app !== null ? [`app:${one.app}`] : []),
      ]) {
        const was = held.get(key);
        held.set(key, {
          paused: was?.paused === true || found.paused === true,
          slowed: was?.slowed === true || found.slowed === true,
        });
      }
    }
    return held;
  }

  /** How a group is held, where holds can be made at all. */
  private holdOf(group: TopGroup): HoldState | undefined {
    if (!this.deps.holds || !this.deps.endContext) return undefined;
    return (
      this.session?.held.get(group.key) ?? { paused: false, slowed: false }
    );
  }

  /** Whether a row was asked to end, and is still there. */
  private stayed(id: string): boolean {
    const enderId = this.enderIds.get(id);
    return enderId !== undefined && this.deps.ending.forceOffered(enderId);
  }

  /** Lets go of the rows of what this reading no longer has, so ended
   *  processes neither run nor pile up while the panel shows. */
  private forgetGone(session: Session): void {
    const keys = new Set(
      [...session.groups, ...session.apart].map(({ key }) => key),
    );
    for (const [key, id] of this.ids) {
      if (keys.has(key)) continue;
      this.ids.delete(key);
      this.rows.delete(id);
      this.enderIds.delete(id);
      this.asked.forget(id);
    }
  }

  /** A group's row id this show. */
  private idOf(group: TopGroup): string {
    let id = this.ids.get(group.key);
    if (id === undefined) {
      id = newProcessRowId();
      this.ids.set(group.key, id);
    }
    this.rows.set(id, group);
    return id;
  }

  private sections(session: Session): GridSection[] {
    const { mode } = session;
    const typed = session.query.trim().toLowerCase();
    const groups = topOrder(
      mode === 'all' ? session.apart : session.groups,
      mode,
      typed,
    );
    const most = Math.max(
      0,
      ...groups.map((group) =>
        mode === 'memory' || mode === 'map'
          ? group.memory
          : mode === 'energy'
            ? (group.energy ?? 0)
            : group.cpu,
      ),
    );
    const made = groups.map((group) => {
      const id = this.idOf(group);
      const asks = this.asked.of(id);
      return {
        group,
        id,
        cell: topCell(group, {
          id,
          mode,
          offers: topOffers(group, topEndable(group), this.holdOf(group)),
          most,
          ...(asks !== undefined && { asks }),
          ...(this.stayed(id) && { stayed: true }),
          ...(this.holdOf(group) && { held: this.holdOf(group) }),
        }),
      };
    });
    const held = session.hold.order(made);
    const cells = topCells(held, mode, this.othersId);
    return cells.length === 0 ? [] : [{ cells }];
  }

  /** Shows the open view as last read; it stops once the view is gone. */
  private redraw(session: Session): void {
    const open = this.deps.views.patch(session.viewId, {
      op: 'set-cells',
      payload: this.sections(session),
    });
    if (!open) this.stopSession(session);
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return itemId === this.othersId || this.rows.has(itemId);
  }

  private offers(itemId: string): ActionId[] {
    if (itemId === this.othersId) return ['open-activity-board'];
    const group = this.rows.get(itemId);
    return group ? topOffers(group, topEndable(group), this.holdOf(group)) : [];
  }

  actions(itemId: string): ActionDescriptor[] {
    const offers = this.offers(itemId);
    if (offers.length === 0) throw new Error('Unknown item');
    this.session?.hold.key();
    const group = this.rows.get(itemId);
    const app = group?.appPath != null;
    const slowed = group ? this.holdOf(group)?.slowed === true : false;
    return offers.map((id, index) => ({
      id,
      title:
        id === 'adjust'
          ? slowed
            ? 'Back to Full Speed'
            : 'Slow Down'
          : id === 'hold'
            ? 'Pause'
            : id === 'undo'
              ? 'Resume'
              : app && id === 'end-process'
                ? 'Quit App'
                : app && id === 'force-end-process'
                  ? 'Force Quit'
                  : app && id === 'stay-awake-until'
                    ? 'Don’t Sleep Until It Quits'
                    : actionTitle(id, 'process'),
      group: id === 'force-end-process' ? 'danger' : 'main',
      ...(index === 0 && { shortcut: '↵' }),
      ...(id === 'end-process' && { shortcut: '⌘⌫' }),
    }));
  }

  async run(run: ProcessRun, from: EndFrom): Promise<RunResult> {
    if (!this.offers(run.itemId).includes(run.action)) {
      throw new Error('Not an action for this row');
    }
    this.session?.hold.key();
    this.asked.forget();
    if (run.action === 'open-activity-board') return this.deps.openBoard();
    const group = this.rows.get(run.itemId);
    if (!group) throw new Error('Not an action for this row');
    switch (run.action) {
      case 'switch-to-app':
        if (!group.appPath) throw new Error('Not an action for this row');
        await this.deps.hidePanel();
        await this.deps.openApp(group.appPath);
        return { kind: 'done', hide: true };
      case 'copy-pid':
        if (group.mainPid === null)
          throw new Error('Not an action for this row');
        this.deps.copy(String(group.mainPid));
        return note('Process ID copied');
      case 'stay-awake-until': {
        const found = await this.processOf(group);
        return 'kind' in found
          ? found
          : this.deps.stayAwakeUntil(found.process);
      }
      case 'end-process':
      case 'force-end-process':
        return this.end(
          run.itemId,
          group,
          from,
          run.action === 'force-end-process',
        );
      case 'adjust':
      case 'hold':
      case 'undo':
        return this.holdGroup(run.itemId, group, from, run.action);
      default:
        throw new Error('Not an action for this row');
    }
  }

  /** The process a group's ending ends, as it is now. */
  private async processOf(
    group: TopGroup,
  ): Promise<{ process: ProcessInfo; all: ProcessInfo[] } | RunDone> {
    let all: ProcessInfo[];
    try {
      all = await this.deps.processes.list({ scripts: false });
    } catch (error) {
      console.error('[launcher] The processes couldn’t be read:', error);
      return note('What is running couldn’t be read');
    }
    const process = all.find((one) => one.pid === group.mainPid);
    return process ? { process, all } : note(ENDED_ALREADY);
  }

  /** A press of Quit or Force Quit: only from the panel, and asked twice,
   *  naming it. The second press counts only for the row the first was. */
  private async end(
    id: string,
    group: TopGroup,
    from: EndFrom,
    force: boolean,
  ): Promise<RunDone> {
    if (!mayEndFrom(from)) return note(NOT_BY_HAND);
    const found = await this.processOf(group);
    if ('kind' in found) return found;
    const enderId = this.deps.ending.hand(found.process, found.all);
    if (enderId === null) return note(CANT_END);
    this.enderIds.set(id, enderId);
    const show = this.shows;
    const { answer, said } = await this.deps.ending.press(enderId, {
      from,
      force,
    });
    if (show !== this.shows) return said;
    if (answer.kind === 'ask') {
      this.asked.note(id, answer.question, () => {
        if (this.session) this.redraw(this.session);
      });
    }
    if (this.session) this.redraw(this.session);
    return said;
  }

  /**
   * A press of Slow Down, Pause, Resume or Back to Full Speed: only from
   * the panel, and only for what may be ended. Slowing down and pausing
   * are asked twice, naming it; putting either back is not.
   */
  private async holdGroup(
    id: string,
    group: TopGroup,
    from: EndFrom,
    action: 'adjust' | 'hold' | 'undo',
  ): Promise<RunDone> {
    const { holds, endContext } = this.deps;
    if (!holds || !endContext) throw new Error('Not an action for this row');
    if (!mayEndFrom(from)) return note(HOLD_BY_HAND);
    let all: ProcessInfo[];
    try {
      all = await this.deps.processes.list({ scripts: false });
    } catch (error) {
      console.error('[launcher] The processes couldn’t be read:', error);
      return note('What is running couldn’t be read');
    }
    const targets = holdTargets(group.key, all, endContext());
    if (targets.length === 0) return note(CANT_HOLD);
    const now = groupHold(holds.held(), targets);
    const move: HoldMove =
      action === 'hold'
        ? 'pause'
        : action === 'undo'
          ? 'resume'
          : now.slowed
            ? 'full-speed'
            : 'slow';
    if (
      (move === 'pause' || move === 'slow') &&
      !this.confirm.ask(`${move}\n${id}`)
    ) {
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast:
          move === 'pause'
            ? `Press again to pause ${group.name} until you resume it`
            : `Press again to slow ${group.name} down`,
      };
    }
    // Only what Offlane itself paused or slowed is put back: a process
    // the person stopped in a terminal stays as they left it.
    const reach =
      move === 'resume' || move === 'full-speed'
        ? targets.filter((one) => {
            const state = holdStateOf(holds.held(), one);
            return move === 'resume' ? state.paused : state.slowed;
          })
        : targets;
    if (reach.length === 0)
      return note(`${group.name} is ${HELD[move]} already`);
    const reached = await holds.apply(reach, move);
    if (this.session) {
      this.session.hold.key();
      this.session.held = this.heldByKey(all);
      this.redraw(this.session);
    }
    if (reached === 0) return note(`${group.name} couldn’t be ${HELD[move]}`);
    return note(`${group.name} is ${HELD[move]}`);
  }

  // ---- Ending

  private stopSession(session: Session): void {
    session.stop();
    session.hold.clear();
    if (this.session === session) this.session = null;
  }

  /** The view is no longer seen: the board's reading is no longer shared,
   *  and stops if nothing else looks. */
  stop(): void {
    if (this.session) this.stopSession(this.session);
  }

  /** The panel has hidden: nothing is read, and no row runs again. */
  clear(): void {
    this.stop();
    this.shows += 1;
    this.ids.clear();
    this.rows.clear();
    this.enderIds.clear();
    this.asked.forget();
    this.othersId = newProcessRowId();
  }
}

/** What the person is told of a hold asked for anywhere but the panel. */
export const HOLD_BY_HAND = 'Apps can only be paused from the launcher';

/** Each move, as what is said of it. */
const HELD: Record<HoldMove, string> = {
  pause: 'paused',
  resume: 'resumed',
  slow: 'slowed down',
  'full-speed': 'back to full speed',
};

/** Said of what may never be held, for the same reason. */
const CANT_HOLD = 'That can’t be paused or slowed down here';

/** Said of what may never be ended: macOS's, another user's, Offlane's. */
const CANT_END = 'That can’t be ended here';

const note = (toast: string): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
});
