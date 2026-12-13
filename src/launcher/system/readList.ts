// SPDX-License-Identifier: GPL-3.0-or-later
// A list that reads the Mac only once it opens: it shows at once, with a
// row saying it is reading, and its rows follow when the read is done, so a
// read that takes a few seconds never holds the panel up. A read that ends
// after the list has been opened again, or after the panel has hidden, is
// dropped. Each row is handed out for one show under a random id, as every
// process row is, so no link, hotkey, script or AI app can name one; and
// what a row offers that changes the Mac runs only for a press in the
// panel, asked twice. A page of text that is read the same way is here
// too. No Electron import, so unit tests load it.
import { Confirm } from '../../../shared/launcher/confirm';
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { DetailView, ViewSection } from '../../../shared/launcher/views';
import { type EndFrom, mayEndFrom } from '../../../shared/system/endProcess';
import { escapeMarkdown } from '../../../shared/text/layout';
import type { Views } from '../views';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from './processLists';

/** One thing a row offers. */
export interface ListOffer {
  action: ActionId;
  title: string;
  /** Does it; `from` says where the press came from, for an offer that
   *  checks that for itself. */
  run: (from: EndFrom) => Promise<RunResult> | RunResult;
  /** It changes the Mac, so it is done only for a press in the panel,
   *  asked twice: what the first press says ("Press ↵ again to…"). */
  asks?: string;
  /** Drawn as something that can't be undone. */
  danger?: true;
}

/** One row of a list, as a read gives it. */
export interface ListRow {
  title: string;
  subtitle?: string;
  command?: string;
  /** Why it can't be done now; such a row is shown dimmed. */
  dimmed?: string;
  /** What it is, where the list's own name for its rows doesn't fit. */
  label?: string;
  /** What it offers, the first being what ↵ does. */
  offers: ListOffer[];
}

export interface ListSection {
  title?: string;
  rows: ListRow[];
}

/** What a read gives: its sections, and what is said when they are all
 *  empty. */
export interface ListRead {
  sections: ListSection[];
  empty: string;
}

/** How a list opens. */
export interface ReadListView {
  title: string;
  searchPlaceholder?: string;
  /** What its rows are, at the right of each: "Crash", "Device". */
  label: string;
  /** Said while it reads: "Reading crash reports…". */
  reading: string;
  /** Said where the read failed. */
  failed: string;
}

export interface ReadListDeps {
  views: Pick<Views, 'push' | 'patch'>;
  /** What a press that wasn't in the panel is told, of an offer that
   *  changes the Mac. */
  byHand: string;
  now?: () => number;
}

/** How long a page has to be drawn before its rows may follow: a read can
 *  be done before the page has heard that its list opened, and a page that
 *  isn't there yet drops what it is sent. */
export const DRAWN_MS = 40;

const drawn = () =>
  new Promise<void>((done) => {
    setTimeout(done, DRAWN_MS);
  });

/** The list open now. */
interface Session {
  viewId: string;
  view: ReadListView;
  read: () => Promise<ListRead>;
  opened: number;
}

export class ReadList implements ProcessList {
  /** Each row handed out this show. */
  private readonly rows = new Map<string, ListRow>();
  private session: Session | null = null;
  /** Counts each open and each hide, so a read that ends after either is
   *  dropped rather than handed out. */
  private opened = 0;
  /** The read under way, for tests to wait for. */
  private filling: Promise<void> = Promise.resolve();
  private readonly confirm: Confirm;

  constructor(private readonly deps: ReadListDeps) {
    this.confirm = new Confirm(deps.now);
  }

  /** Opens the list, saying it is reading, and reads. */
  open(view: ReadListView, read: () => Promise<ListRead>): RunResult {
    const opened = ++this.opened;
    this.rows.clear();
    const pushed = this.deps.views.push({
      type: 'list',
      title: view.title,
      // Without it, "Search" would go before the title, which may be a
      // question, or say what is done.
      searchPlaceholder: view.searchPlaceholder ?? 'Search…',
      sections: [this.said(view.reading)],
    });
    const session: Session = { viewId: pushed.viewId, view, read, opened };
    this.session = session;
    this.filling = this.fill(session, drawn());
    return pushed;
  }

  /** Reads the list again, and shows it if it is still open. */
  refresh(): Promise<void> {
    const session = this.session;
    if (!session || session.opened !== this.opened) return Promise.resolve();
    this.filling = this.fill(session);
    return this.filling;
  }

  /** Resolves once the read under way has been shown or dropped. */
  settled(): Promise<void> {
    return this.filling;
  }

  private async fill(session: Session, ready?: Promise<void>): Promise<void> {
    let read: ListRead;
    try {
      read = await session.read();
    } catch (error) {
      console.error(
        `[launcher] ${session.view.title} couldn’t be read:`,
        error,
      );
      read = { sections: [], empty: session.view.failed };
    }
    await ready;
    if (session.opened !== this.opened) return;
    this.rows.clear();
    const sections: ViewSection[] = read.sections
      .filter(({ rows }) => rows.length > 0)
      .map(({ title, rows }) => ({
        ...(title && { title }),
        items: rows.map((row) => this.hand(row, session.view.label)),
      }));
    this.deps.views.patch(session.viewId, {
      op: 'set-items',
      payload: sections.length > 0 ? sections : [this.said(read.empty)],
    });
  }

  /** A row handed out for this show, under a new id. */
  private hand(row: ListRow, label?: string): LauncherItem {
    const id = newProcessRowId();
    this.rows.set(id, row);
    return {
      id,
      source: 'process',
      title: row.title,
      // A row that can't be run now says why where it can be read.
      ...((row.subtitle ?? row.dimmed) && {
        subtitle: row.subtitle ?? row.dimmed,
      }),
      ...(row.command && { command: row.command }),
      ...(row.dimmed && { dimmed: row.dimmed }),
      ...(row.offers[0] && { enter: row.offers[0].title }),
      // A row that only says something is called nothing.
      label: row.label ?? label ?? '',
      actions: row.offers.map(({ action }) => action),
    };
  }

  /** A row that only says something, and offers nothing. */
  private said(text: string): ViewSection {
    return { items: [this.hand({ title: text, offers: [] })] };
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return this.rows.has(itemId);
  }

  actions(itemId: string): ActionDescriptor[] {
    const row = this.rows.get(itemId);
    if (!row) throw new Error('Unknown item');
    return row.offers.map((offer, index) => ({
      id: offer.action,
      title: offer.title,
      group: offer.danger ? 'danger' : 'main',
      ...(index === 0 && { shortcut: '↵' }),
      ...(offer.danger && { destructive: true }),
    }));
  }

  async run(run: ProcessRun, from: EndFrom): Promise<RunResult> {
    const offer = this.rows
      .get(run.itemId)
      ?.offers.find(({ action }) => action === run.action);
    if (!offer) throw new Error('Not an action for this row');
    if (offer.asks !== undefined) {
      // What changes the Mac is only ever done by hand, from the panel,
      // and asked twice.
      if (!mayEndFrom(from)) return note(this.deps.byHand, true);
      if (!this.confirm.ask(`${run.action}\n${run.itemId}`)) {
        return { kind: 'done', hide: false, confirm: true, toast: offer.asks };
      }
    }
    return offer.run(from);
  }

  /** The panel has hidden: no row runs again, and a read under way is
   *  dropped. */
  clear(): void {
    this.opened += 1;
    this.rows.clear();
    this.session = null;
  }
}

/** A note that leaves the panel open. */
export const note = (toast: string, slow = false): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
  ...(slow && { slow: true }),
});

/** A page of text as a read gives it. */
export type PageRead = Pick<DetailView, 'markdown' | 'text' | 'metadata'> & {
  /** In place of the title it opened with. */
  title?: string;
};

/** Words as a page's own text: nothing in them, such as a file's name, is
 *  read as Markdown. */
export const sentence = (text: string): Pick<PageRead, 'markdown'> => ({
  markdown: escapeMarkdown(text),
});

/**
 * Opens a page that says it is reading, and shows what is read once it
 * comes, if the panel is still showing it. `done` is told once the page
 * has been shown or dropped, for tests to wait for.
 */
export function readPage(
  views: Pick<Views, 'push' | 'patch'>,
  page: { title: string; reading: string; failed: string },
  read: () => Promise<PageRead>,
  done?: (shown: Promise<void>) => void,
): RunResult {
  const pushed = views.push({
    type: 'detail',
    title: page.title,
    ...sentence(page.reading),
  });
  const ready = drawn();
  const shown = read()
    .catch((error: unknown): PageRead => {
      console.error(`[launcher] ${page.title} couldn’t be read:`, error);
      return sentence(page.failed);
    })
    .then(async ({ title, ...rest }) => {
      await ready;
      // Once the panel has hidden, the page is gone, and this says so.
      views.patch(pushed.viewId, {
        op: 'replace',
        payload: { type: 'detail', title: title ?? page.title, ...rest },
      });
    });
  done?.(shown);
  return pushed;
}
