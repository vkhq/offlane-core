// SPDX-License-Identifier: GPL-3.0-or-later
// Quick Add in the launcher: a view whose search field is one line, with a
// row under it saying what the line would become as it is typed: a
// reminder, an event or a note. Its filter chooses which (⇥ steps through
// them in a face that knows it); ↵ adds it, and the row for what was added
// then takes it back, as ⌘Z does for a few seconds.
//
// Nothing is made until ↵. The text selected in the app in front is read
// as the view opens, only where macOS lets Offlane ask, and kept only as
// long as the view; the page in front is asked of the browser only when
// the person picks the row that attaches it. The core's Quick Add
// (src/agenda/quickAdd.ts) reads the line and adds it. No Electron import:
// what reaches outside is passed in, so unit tests can load it.
import {
  MAX_QUICK_ADD,
  type QuickAddChoice,
  isQuickAddChoice,
  kindOf,
} from '../../../shared/agenda/quickAdd';
import {
  checkReminderLink,
  REMINDER_LIMITS,
} from '../../../shared/agenda/reminders';
import type {
  CheckedItem,
  CheckedRun,
} from '../../../shared/launcher/commands';
import {
  addedNote,
  attachmentOf,
  kindName,
  QUICK_ADD_ID,
  QUICK_ADD_PAGE_ID,
  QUICK_ADD_SELECTION_ID,
  QUICK_ADD_UNDO_ID,
  quickAddFilter,
  quickAddSections,
  undoneNote,
} from '../../../shared/launcher/quickAdd';
import type {
  ActionDescriptor,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { ViewSection } from '../../../shared/launcher/views';
import {
  type QuickAdd,
  type QuickAdded,
  type QuickAddPreview,
  QuickAddError,
} from '../../agenda/quickAdd';
import type { Views } from '../views';

/** The page in front, as the browser answered: its link, or that macOS
 *  won't let Offlane ask that browser, by its name. */
export type PageAnswer =
  | { kind: 'link'; link: string }
  | { kind: 'refused'; browser: string };

/** What the view needs from outside. */
export interface QuickAddUse {
  /** Whether macOS lets Offlane ask the app in front what is selected. */
  pasteReady(): boolean;
  /** What is selected in the app in front, or null. */
  selectedText(): Promise<string | null>;
  /** Whether a browser that can be asked is in front. Asks nothing. */
  browserInFront(): boolean;
  /** The page in front, asked of its browser, which may make macOS ask
   *  the person the first time. Throws, in plain words, where there is
   *  none. */
  readPage(): Promise<PageAnswer>;
}

export interface QuickAddViewDeps {
  quickAdd: Pick<QuickAdd, 'preview' | 'add' | 'undo' | 'latest'>;
  views: Pick<Views, 'push' | 'patch'>;
  use: QuickAddUse;
  now?: () => number;
  timeZone?: () => string;
  locale?: () => string;
}

/** One open view. */
interface Session {
  viewId: string;
  text: string;
  choice: QuickAddChoice;
  /** What was selected as it opened; null for nothing. */
  selection: string | null;
  /** A browser was in front as it opened. */
  page: boolean;
  /** What the line typed last would become. */
  preview: QuickAddPreview | null;
  /** What this view added last, while it can be undone. */
  added: QuickAdded | null;
  /** Counts what was typed, so an older preview never replaces a newer. */
  typed: number;
  closed: boolean;
}

/** What the person is told where Reminders isn't allowed. */
export const REMINDERS_REFUSED =
  'Allow Offlane in System Settings › Privacy & Security › Reminders';

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export class QuickAddView {
  /** The view acted on: the one opened or typed in last. */
  private current: Session | null = null;
  private readonly sessions = new Set<Session>();

  constructor(private readonly deps: QuickAddViewDeps) {}

  private context() {
    return {
      now: (this.deps.now ?? Date.now)(),
      timeZone: (this.deps.timeZone ?? localZone)(),
      locale: this.deps.locale?.(),
    };
  }

  // ---- The view

  /** Opens the view, empty, with what is selected in the app in front
   *  kept to attach, where macOS lets Offlane read it. */
  async open(): Promise<RunResult> {
    const { use } = this.deps;
    const selected = use.pasteReady()
      ? ((await use.selectedText().catch(() => null)) ?? '').trim()
      : '';
    const session: Session = {
      viewId: '',
      text: '',
      choice: 'auto',
      selection:
        selected !== '' && selected.length <= 4 * REMINDER_LIMITS.notes
          ? selected
          : null,
      page: use.browserInFront(),
      preview: null,
      added: null,
      typed: 0,
      closed: false,
    };
    const pushed = this.deps.views.push(
      {
        type: 'list',
        title: 'Quick Add',
        searchPlaceholder: 'Call Priya tomorrow 4pm…',
        search: 'main',
        detail: 'side',
        filter: quickAddFilter('auto'),
        maxLength: MAX_QUICK_ADD,
        sections: this.sections(session),
      },
      (query, filter) => this.typed(session, query, filter),
      { maxQuery: MAX_QUICK_ADD },
    );
    session.viewId = pushed.viewId;
    this.sessions.add(session);
    this.current = session;
    return pushed;
  }

  /** The line or what it is to become has changed: its rows, once what it
   *  would become is known. Nothing is added. */
  private async typed(
    session: Session,
    query: string,
    filter: string | undefined,
  ): Promise<ViewSection[]> {
    if (session.closed) return [];
    this.current = session;
    session.text = query;
    if (filter !== undefined && isQuickAddChoice(filter)) {
      session.choice = filter;
    }
    session.typed += 1;
    const typed = session.typed;
    const preview = await this.deps.quickAdd
      .preview(query, session.choice)
      .catch(() => null);
    if (!session.closed && typed === session.typed) session.preview = preview;
    return this.sections(session, preview);
  }

  /** The view's rows: what the line would become, and what was added. */
  private sections(
    session: Session,
    preview: QuickAddPreview | null = session.preview,
  ): ViewSection[] {
    const reading = preview?.reading ?? null;
    const kind = reading ? kindOf(reading, session.choice) : null;
    const blocked =
      reading === null ||
      (kind === 'event' && reading.event === null) ||
      (kind === 'note' && preview?.problem !== null) ||
      (kind === 'reminder' && preview?.access === 'unavailable');
    return quickAddSections({
      choice: session.choice,
      reading,
      access: preview?.access ?? null,
      list: preview?.list ?? null,
      problem: preview?.problem ?? null,
      blocked,
      ctx: this.context(),
      page: session.page,
      selection: session.selection !== null,
      added: session.added,
    });
  }

  /** Shows the view's rows as they are now. */
  private show(session: Session): void {
    if (session.closed) return;
    const open = this.deps.views.patch(session.viewId, {
      op: 'set-items',
      payload: this.sections(session),
    });
    if (!open) this.close(session);
  }

  // ---- What the page asks

  /** Whether a row is one main has out now, in the view open. */
  has(itemId: string): boolean {
    const session = this.current;
    if (!session || session.closed) return false;
    switch (itemId) {
      case QUICK_ADD_ID:
        return true;
      case QUICK_ADD_PAGE_ID:
        return session.page;
      case QUICK_ADD_SELECTION_ID:
        return session.selection !== null;
      case QUICK_ADD_UNDO_ID:
        return session.added !== null;
      default:
        return false;
    }
  }

  /** A row's actions, as the ⌘K panel lists them: only those it has. */
  actions(
    item: Extract<CheckedItem, { kind: 'quick-add' }>,
  ): ActionDescriptor[] {
    const session = this.current;
    if (!session || session.closed || !this.has(item.itemId)) return [];
    if (item.itemId === QUICK_ADD_UNDO_ID) {
      return [{ id: 'undo', title: 'Undo', group: 'main', shortcut: '↵' }];
    }
    const reading = session.preview?.reading ?? null;
    if (!reading) return [];
    const name = kindName(kindOf(reading, session.choice));
    const attached = attachmentOf(item.itemId);
    return [
      {
        id: 'add',
        title:
          attached === 'page'
            ? `Add ${name} with This Page`
            : attached === 'selection'
              ? `Add ${name} with Selected Text`
              : `Add ${name}`,
        group: 'main',
        shortcut: '↵',
      },
    ];
  }

  /** Does what the page asked to one of the view's rows. */
  async run(run: Extract<CheckedRun, { kind: 'quick-add' }>): Promise<RunDone> {
    const session = this.current;
    if (!session || session.closed) throw new Error('Open Quick Add first');
    if (run.action === 'undo' && run.itemId === QUICK_ADD_UNDO_ID) {
      return this.undo(session);
    }
    if (run.action !== 'add' || run.itemId === QUICK_ADD_UNDO_ID) {
      throw new Error('Not an action for Quick Add');
    }
    return this.add(session, attachmentOf(run.itemId));
  }

  /** Adds what the view holds, with what the row attaches. */
  private async add(
    session: Session,
    attached: 'page' | 'selection' | null,
  ): Promise<RunDone> {
    let link: string | null = null;
    if (attached === 'page') {
      if (!session.page) throw new Error('No browser was in front');
      const page = await this.deps.use.readPage();
      if (page.kind === 'refused') {
        return {
          kind: 'done',
          hide: false,
          refused: `Allow Offlane to control ${page.browser}`,
        };
      }
      // A browser can be showing a file or its own pages; only a web
      // address is kept with a reminder, and Reminders would refuse others.
      link = checkReminderLink(page.link);
      if (link === null) throw new Error('That page has no web address');
    }
    const text = attached === 'selection' ? session.selection : null;
    if (attached === 'selection' && text === null) {
      throw new Error('Nothing was selected');
    }
    let added: QuickAdded;
    try {
      added = await this.deps.quickAdd.add(session.text, session.choice, {
        text,
        link,
      });
    } catch (error) {
      if (
        error instanceof QuickAddError &&
        error.reason === 'reminders-not-allowed'
      ) {
        return { kind: 'done', hide: false, refused: REMINDERS_REFUSED };
      }
      throw error;
    }
    if (session.closed) {
      return {
        kind: 'done',
        hide: false,
        toast: addedNote(added.kind, added.where),
      };
    }
    // Ready for the next line, with what was added there to take back.
    session.added = added;
    session.text = '';
    session.choice = 'auto';
    session.preview = null;
    session.typed += 1;
    this.deps.views.patch(session.viewId, {
      op: 'set-search',
      payload: { query: '', filter: 'auto' },
    });
    this.show(session);
    return {
      kind: 'done',
      hide: false,
      toast: addedNote(added.kind, added.where),
    };
  }

  /** Takes back what the view added last. */
  private async undo(session: Session): Promise<RunDone> {
    const added = session.added;
    if (!added) throw new Error('Nothing to undo');
    const undone = await this.deps.quickAdd.undo(added.token);
    if (session.added?.token === added.token) session.added = null;
    this.show(session);
    return { kind: 'done', hide: false, toast: undoneNote(undone.kind) };
  }

  /** Whether ⌘Z would take back something added now, and the last moment
   *  it would: the same newest thing undoLatest takes. */
  undoable(): { until: number } | null {
    const latest = this.deps.quickAdd.latest();
    return latest && { until: latest.until };
  }

  /** ⌘Z with nothing typed: what Quick Add added in the last few seconds
   *  is taken back, and what was done said; null where nothing was. */
  async undoLatest(): Promise<string | null> {
    const latest = this.deps.quickAdd.latest();
    if (!latest) return null;
    const undone = await this.deps.quickAdd.undo(latest.token);
    for (const session of this.sessions) {
      if (session.added?.token === latest.token) {
        session.added = null;
        this.show(session);
      }
    }
    return undoneNote(undone.kind);
  }

  // ---- Ending

  private close(session: Session): void {
    session.closed = true;
    session.text = '';
    session.selection = null;
    session.preview = null;
    session.added = null;
    this.sessions.delete(session);
    if (this.current === session) this.current = null;
  }

  /** The panel has hidden: its views are gone, and what they held with
   *  them. What was added stays added. */
  clear(): void {
    for (const session of this.sessions) this.close(session);
  }
}
