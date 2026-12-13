// SPDX-License-Identifier: GPL-3.0-or-later
// Ports in the launcher: "ports" opens a switchboard of every server
// listening on this Mac; "port 3000" opens the one on that port; "kill
// 3000", or an error pasted whole, offers to free it, to see what is on it,
// or to use the next port instead. Nothing is read while the person types:
// `lsof`, `netstat` and `ps` run once a row is run, and again every few
// seconds while the view is open, and never after it closes or the panel
// hides. ↵ opens a server in the browser (or, for "kill 3000", ends it);
// ⌘⌫ ends it, asked twice, through the one ender every list shares. Each
// tile is handed out for one show under a random id. Which keys a tile has
// and what it says is decided in shared/launcher/portsView.ts. No Electron
// import, so unit tests load it.
import { localAddress } from '../../../shared/system/ports';
import {
  type EndContext,
  type EndFrom,
  familyOf,
  mayEndFrom,
  NOT_BY_HAND,
} from '../../../shared/system/endProcess';
import type { ProcessInfo } from '../../../shared/system/processes';
import { actionTitle } from '../../../shared/launcher/commands';
import { OrderHold } from '../../../shared/launcher/holdOrder';
import {
  ALL_PORTS_COMMAND,
  freePortCommand,
  nextFreePort,
  PORT_COLUMNS,
  PORT_FILTER,
  portCell,
  portCommand,
  portMatches,
  portName,
  portOffers,
  portSections,
  portSetting,
  type PortShown,
} from '../../../shared/launcher/portsView';
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { GridKey, GridSection } from '../../../shared/launcher/views';
import type { EndNews } from '../../system/endProcess';
import type { Ports } from '../../system/ports';
import { type After, Asked } from '../system/asked';
import type { Ending } from '../system/ending';
import type { PhraseFeature } from '../system/phrases';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

/** How often an open view reads the ports again. */
export const PORTS_EVERY_MS = 3000;

/** AirPlay Receiver's setting, which frees its ports. */
export const AIRPLAY_SETTING =
  'x-apple.systempreferences:com.apple.AirDrop-Handoff-Settings.extension';

export interface PortsListDeps {
  ports: Pick<Ports, 'read'>;
  ending: Pick<Ending, 'hand' | 'press' | 'listen' | 'forceOffered'>;
  /** Who the person is, and which processes are Offlane's own. */
  endContext: () => EndContext;
  views: Pick<Views, 'pushGrid' | 'patch'>;
  /** Opens a link: a server in the browser, or a setting. */
  open: (url: string) => Promise<void>;
  /** The panel goes, now. */
  hidePanel: () => Promise<void>;
  copy: (text: string) => void;
  /** Keeps the Mac awake until a process ends. */
  stayAwakeUntil: (process: ProcessInfo) => Promise<RunResult>;
  /** Says something once the panel has hidden. */
  tell: (title: string, body: string) => void;
  /** Calls `fn` every `ms` until what it answers is called. */
  every?: (fn: () => void, ms: number) => () => void;
  now?: () => number;
  /** Runs something once, later: a timer, unless a test says. */
  later?: After;
}

/** A tile handed out this show. */
interface Row {
  id: string;
  entry: PortShown;
  /** The ender's id for its process; null where it may not be ended. */
  enderId: string | null;
}

/** What has happened on a port this show, said on its tile, whichever
 *  process listens on it now: a server that came back is another. */
interface PortNews {
  text: string;
  /** What starts it again, offered once it came back. */
  parent?: { enderId: string; name: string };
}

/** The open view. */
interface Session {
  viewId: string;
  /** Only this port's, for "port 3000" and "kill 3000". */
  port?: number;
  /** Ending it is what ↵ does. */
  freeing: boolean;
  query: string;
  filter: string;
  /** The tiles as last read, in the order of the reading. */
  shown: Row[];
  processes: ProcessInfo[];
  hold: OrderHold;
  stop: () => void;
  reading: boolean;
}

const defaultEvery = (fn: () => void, ms: number) => {
  const timer = setInterval(fn, ms);
  timer.unref?.();
  return () => clearInterval(timer);
};

/** A row's key, so a process keeps its id while the view is redrawn. */
const keyOf = ({ port, process, hosts }: PortShown) =>
  process
    ? `${process.pid}\n${process.started}\n${port}`
    : `\n${port}\n${hosts.join(',')}`;

export class PortsList implements ProcessList {
  private readonly rows = new Map<string, Row>();
  private readonly ids = new Map<string, string>();
  /** What has happened on each port this show. */
  private readonly news = new Map<number, PortNews>();
  private session: Session | null = null;
  /** The tile whose first press of something asked twice is waiting. */
  private readonly asked: Asked;
  /** Each port being ended, by its ender id, kept past the panel hiding:
   *  how its ending went is told then as a notification. */
  private readonly ending = new Map<string, PortShown>();
  /** Counts each open and each hide, so a read that ends after either is
   *  dropped rather than handed out. */
  private opened = 0;

  constructor(private readonly deps: PortsListDeps) {
    this.asked = new Asked(deps.later);
    deps.ending.listen((news) => this.told(news));
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // ---- Phrases

  /** The rows for "ports". */
  readonly all: PhraseFeature = {
    rows: () => [
      {
        id: phraseItemId('ports', 'open'),
        source: 'phrase',
        title: 'Ports',
        subtitle: 'Every server listening on this Mac',
        command: ALL_PORTS_COMMAND,
        actions: ['run'],
      },
    ],
    run: () => this.open(),
  };

  /** The rows for "port 3000", ":3000" and "who's on 3000". */
  readonly one: PhraseFeature = {
    rows: ({ blanks: { port } }) =>
      port === undefined
        ? []
        : [
            {
              id: phraseItemId('port', 'open'),
              source: 'phrase',
              title: `Port ${port}`,
              subtitle: 'What is listening on it',
              command: portCommand(port),
              actions: ['run'],
            },
          ],
    run: (_run, { blanks: { port } }) => this.open(port),
  };

  /** The rows for "kill 3000", and for an error pasted that names a port
   *  in use: free it, see what is on it, or use the next one. */
  readonly free: PhraseFeature = {
    rows: ({ blanks: { port } }) => {
      if (port === undefined) return [];
      const rows: LauncherItem[] = [
        {
          id: phraseItemId('free-port', 'free'),
          source: 'phrase',
          title: `Free Port ${port}`,
          subtitle: 'Ends what is using it, asked twice',
          command: freePortCommand(port),
          actions: ['run'],
        },
        {
          id: phraseItemId('free-port', 'see'),
          source: 'phrase',
          title: `See What’s on Port ${port}`,
          subtitle: 'It may be the server you want',
          command: portCommand(port),
          actions: ['run'],
        },
      ];
      if (port < 65535) {
        rows.push({
          id: phraseItemId('free-port', 'other'),
          source: 'phrase',
          title: `Use Port ${port + 1} Instead`,
          subtitle: `Copies ${portSetting(port + 1)}`,
          actions: ['copy-free-port'],
        });
      }
      return rows;
    },
    run: (run, { blanks: { port } }, row) => {
      if (port === undefined) throw new Error('That isn’t a port');
      if (row.id === phraseItemId('free-port', 'other')) {
        return this.copyFreePort(port);
      }
      return this.open(port, row.id === phraseItemId('free-port', 'free'));
    },
  };

  /** Copies the first port after `port` that nothing listens on, as a
   *  server reads it. */
  private async copyFreePort(port: number): Promise<RunDone> {
    let taken: Set<number>;
    try {
      const { entries } = await this.deps.ports.read();
      taken = new Set(entries.map((one) => one.port));
    } catch (error) {
      console.error('[launcher] The ports couldn’t be read:', error);
      return note('The ports couldn’t be read');
    }
    const next = nextFreePort(port, taken);
    if (next === null) return note('There is no free port after it');
    this.deps.copy(portSetting(next));
    const said = `Copied ${portSetting(next)}`;
    return note(
      next === port + 1 ? said : `${said}: ${port + 1} is in use too`,
    );
  }

  // ---- The view

  /** Reads the ports and opens them: all, or one port's. */
  async open(port?: number, freeing = false): Promise<RunResult> {
    this.stop();
    const opened = ++this.opened;
    let read;
    try {
      read = await this.deps.ports.read();
    } catch (error) {
      console.error('[launcher] The ports couldn’t be read:', error);
      return note('The ports couldn’t be read');
    }
    // Opened again, or the panel hid, while it read: nothing is handed
    // out, and nothing is read for it again.
    if (opened !== this.opened) return { kind: 'done', hide: false };
    const entries = read.entries.filter(
      (one) => port === undefined || one.port === port,
    );
    if (port !== undefined && entries.length === 0) {
      return note(`Nothing is listening on port ${port}`);
    }
    const session: Session = {
      viewId: '',
      ...(port !== undefined && { port }),
      freeing,
      query: '',
      filter: 'all',
      shown: [],
      processes: read.processes,
      hold: new OrderHold(this.deps.now),
      stop: () => {},
      reading: false,
    };
    session.shown = this.handOut(session, entries);
    const pushed = this.deps.views.pushGrid(
      {
        type: 'grid',
        title:
          port === undefined
            ? 'Ports'
            : freeing
              ? `Free Port ${port}`
              : `Port ${port}`,
        columns: PORT_COLUMNS,
        look: 'tiles',
        detail: 'side',
        search: 'main',
        searchPlaceholder: 'Search Ports…',
        ...(port === undefined && { filter: PORT_FILTER }),
        keys: viewKeys(freeing),
        empty: 'Nothing is listening',
        sections: this.sections(session),
      },
      (query, filter) => {
        session.query = query;
        session.filter = filter ?? 'all';
        session.hold.key();
        return this.sections(session);
      },
    );
    session.viewId = pushed.viewId;
    session.stop = (this.deps.every ?? defaultEvery)(
      () => void this.readAgain(session),
      PORTS_EVERY_MS,
    );
    this.session = session;
    return pushed;
  }

  /** The rows for what was read, each under its id this show. */
  private handOut(session: Session, entries: readonly PortShown[]): Row[] {
    return entries.map((entry) => {
      const key = keyOf(entry);
      let id = this.ids.get(key);
      if (id === undefined) {
        id = newProcessRowId();
        this.ids.set(key, id);
      }
      // Only what lsof saw is the person's own, which may be ended; AirPlay
      // Receiver is freed by its setting.
      const enderId =
        entry.process && entry.seenBy === 'lsof' && !entry.airPlay
          ? this.deps.ending.hand(entry.process, session.processes, entry.port)
          : null;
      const row: Row = { id, entry, enderId };
      this.rows.set(id, row);
      return row;
    });
  }

  /** What a row offers now, in the view it is drawn in: one being opened
   *  is drawn before it is the open one. */
  private offers(row: Row, session = this.session): ActionId[] {
    const freeing =
      session?.freeing === true && session.port === row.entry.port;
    return portOffers(row.entry, {
      endable: row.enderId !== null,
      freeing,
      force: row.enderId !== null && this.deps.ending.forceOffered(row.enderId),
      parent: this.news.get(row.entry.port)?.parent !== undefined,
    });
  }

  private sections(session: Session): GridSection[] {
    const now = this.now();
    const context = this.deps.endContext();
    const tiles = session.hold
      .order(session.shown)
      .filter(({ entry }) => portMatches(entry, session.query))
      .map((row) => ({ row, asks: this.asked.of(row.id) }))
      .map(({ row, asks }) => ({
        entry: row.entry,
        cell: portCell(row.entry, {
          id: row.id,
          now,
          offers: this.offers(row, session),
          chain: row.entry.process
            ? familyOf(row.entry.process.pid, session.processes, context)
            : [],
          ...(asks !== undefined && { asks }),
          ...(this.news.has(row.entry.port) && {
            news: this.news.get(row.entry.port)?.text,
          }),
        }),
      }));
    return portSections(tiles, session.filter);
  }

  /** Shows the open view again as it was last read; false once it has
   *  closed. */
  private redraw(session: Session): boolean {
    const open = this.deps.views.patch(session.viewId, {
      op: 'set-cells',
      payload: this.sections(session),
    });
    if (!open) this.stopSession(session);
    return open;
  }

  /** Reads the ports again for the open view, and shows them. */
  private async readAgain(session: Session): Promise<void> {
    if (session.reading || this.session !== session) return;
    session.reading = true;
    try {
      const read = await this.deps.ports.read();
      // Closed while it read: nothing is handed out.
      if (this.session !== session) return;
      session.processes = read.processes;
      session.shown = this.handOut(
        session,
        read.entries.filter(
          (one) => session.port === undefined || one.port === session.port,
        ),
      );
      this.redraw(session);
    } catch (error) {
      console.error('[launcher] The ports couldn’t be read again:', error);
    } finally {
      session.reading = false;
    }
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return this.rows.has(itemId);
  }

  actions(itemId: string): ActionDescriptor[] {
    const row = this.rows.get(itemId);
    if (!row) throw new Error('Unknown item');
    this.session?.hold.key();
    return this.offers(row).map((id, index) => ({
      id,
      title: titleOf(id),
      group:
        id === 'end-process' ||
        id === 'force-end-process' ||
        id === 'end-parent'
          ? index === 0
            ? 'main'
            : 'danger'
          : 'main',
      ...(index === 0 && { shortcut: '↵' }),
    }));
  }

  async run(run: ProcessRun, from: EndFrom): Promise<RunResult> {
    const row = this.rows.get(run.itemId);
    if (!row || !this.offers(row).includes(run.action)) {
      throw new Error('Not an action for this row');
    }
    this.session?.hold.key();
    const { entry } = row;
    // Any other press puts back what the first press said.
    this.asked.forget();
    switch (run.action) {
      case 'open-local':
        await this.deps.hidePanel();
        await this.deps.open(localAddress(entry.port));
        return { kind: 'done', hide: true };
      case 'open-airplay-setting':
        await this.deps.hidePanel();
        await this.deps.open(AIRPLAY_SETTING);
        return { kind: 'done', hide: true };
      case 'copy-address':
        this.deps.copy(localAddress(entry.port));
        this.redrawOpen();
        return note('Address copied');
      case 'copy-pid':
        if (!entry.process) throw new Error('Not an action for this row');
        this.deps.copy(String(entry.process.pid));
        this.redrawOpen();
        return note('Process ID copied');
      case 'stay-awake-until':
        if (!entry.process) throw new Error('Not an action for this row');
        return this.deps.stayAwakeUntil(entry.process);
      case 'end-process':
      case 'force-end-process':
      case 'end-parent':
        return this.end(row, run.action, from);
      default:
        throw new Error('Not an action for this row');
    }
  }

  /** A press of End, Force End or End What Starts It: only from the
   *  panel, and asked twice. */
  private async end(
    row: Row,
    action: ActionId,
    from: EndFrom,
  ): Promise<RunDone> {
    if (!mayEndFrom(from)) return note(NOT_BY_HAND);
    const enderId =
      action === 'end-parent'
        ? this.news.get(row.entry.port)?.parent?.enderId
        : (row.enderId ?? undefined);
    if (enderId === undefined) throw new Error('Not an action for this row');
    const { answer, said } = await this.deps.ending.press(enderId, {
      from,
      force: action === 'force-end-process',
    });
    if (answer.kind === 'ask') {
      this.asked.note(row.id, answer.question, () => this.redrawOpen());
    } else if (answer.kind === 'ending') {
      this.news.delete(row.entry.port);
      this.ending.set(enderId, row.entry);
    }
    this.redrawOpen();
    return said;
  }

  private redrawOpen(): void {
    if (this.session) this.redraw(this.session);
  }

  /** How an ending went: the tile it was for says so, and the view is
   *  read again. With the panel hidden, what needs the person is told. */
  private told(news: EndNews): void {
    const entry =
      this.ending.get(news.id) ??
      [...this.rows.values()].find(
        (one) =>
          one.enderId === news.id ||
          this.news.get(one.entry.port)?.parent?.enderId === news.id,
      )?.entry;
    if (!entry) return;
    // An ending is told once it has gone one way or the other; one that
    // is still running is told again if asked again.
    this.ending.delete(news.id);
    const { port } = entry;
    // Once the panel has hidden, nothing of this show's is kept for the
    // next: what happened is only told.
    const shown = [...this.rows.values()].some(
      (one) => one.entry.port === port,
    );
    if (shown) this.keepNews(port, news);
    const session = this.session;
    if (session) {
      void this.readAgain(session);
      return;
    }
    if (news.kind === 'still-running') {
      this.deps.tell(
        `${news.name} Is Still Running`,
        'It didn’t end when asked.',
      );
    } else if (news.kind === 'came-back') {
      this.deps.tell(
        `Port ${port} Is in Use Again`,
        `${portName(entry)} was started again after it ended.`,
      );
    }
  }

  /** What happened on a port, for its tile while the panel shows. */
  private keepNews(port: number, news: EndNews): void {
    if (news.kind === 'still-running') {
      this.news.set(port, {
        text: 'It is still running: Force End ends it at once',
      });
    } else if (news.kind === 'came-back') {
      this.news.set(
        port,
        news.parentId && news.parentName
          ? {
              text: `It came back: ${news.parentName} started it again`,
              parent: { enderId: news.parentId, name: news.parentName },
            }
          : { text: 'It came back: something started it again' },
      );
    } else {
      this.news.delete(port);
    }
  }

  // ---- Ending

  private stopSession(session: Session): void {
    session.stop();
    session.hold.clear();
    if (this.session === session) this.session = null;
  }

  /** The view is no longer seen: nothing is read for it again. */
  stop(): void {
    if (this.session) this.stopSession(this.session);
  }

  /** The panel has hidden: nothing is read, and no tile runs again. */
  clear(): void {
    this.stop();
    this.opened += 1;
    this.rows.clear();
    this.ids.clear();
    this.news.clear();
    this.asked.forget();
  }
}

/** What a process is offered as in the ⌘K panel. */
const titleOf = (id: ActionId) => actionTitle(id, 'process');

/** The view's keys, for a face that draws no tile's own. */
function viewKeys(freeing: boolean): GridKey[] {
  const open: GridKey = {
    keys: ['↵'],
    action: 'open-local',
    label: 'Open in Browser',
  };
  const end: GridKey = {
    keys: ['⌘', '⌫'],
    action: 'end-process',
    label: 'End',
  };
  const copy: GridKey = {
    keys: ['⌘', 'C'],
    action: 'copy-address',
    label: 'Copy',
  };
  return freeing ? [{ ...end, keys: ['↵'] }, copy] : [open, end, copy];
}

const note = (toast: string): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
});
