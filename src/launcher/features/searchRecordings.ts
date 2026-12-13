// SPDX-License-Identifier: GPL-3.0-or-later
// Search Recordings in the launcher: what was said in the Recordings
// Library's recordings, meetings among them, and in files transcribed in
// History, searched as it is typed. ↵ opens the recording at the moment the
// words were said; Leave Out of Search deletes a recording's words, and it
// is never searched again until it is put back in Settings. Show More lists
// the next page.
//
// The words are the index's (../../recordings/saidIndex.ts), which this
// only reads, and asks to look at the recordings again as the list opens.
// A row is handed out by a number given while its view is open, never by
// what it is, so nothing can name a recording it wasn't handed. What is
// shown is decided in shared/recordings/said.ts. No Electron import, so
// unit tests can load it.
import {
  type CheckedItem,
  type CheckedRun,
  describeActions,
} from '../../../shared/launcher/commands';
import type {
  ActionDescriptor,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { ViewSection } from '../../../shared/launcher/views';
import {
  SAID_MORE_ID,
  SAID_WORDS,
  type SaidMoment,
  saidItemId,
  saidRowActions,
  saidSections,
  SEARCH_RECORDINGS_COMMAND,
} from '../../../shared/recordings/said';
import type { FoundSaid, SaidIndex } from '../../recordings/saidIndex';
import type { Views } from '../views';

export interface SearchRecordingsDeps {
  index: Pick<SaidIndex, 'get' | 'find' | 'hasAny' | 'changed' | 'leaveOut'>;
  /** Where a passage found is opened: its recording now, or null where it
   *  is gone. */
  momentOf: (key: string, at: number | null) => Promise<SaidMoment | null>;
  /** Opens the recording at that moment, in the main window. */
  open: (moment: SaidMoment) => RunResult;
  views: Pick<Views, 'push' | 'patch'>;
}

/** The open list, with what is typed in it and how many pages show. */
interface Session {
  viewId: string;
  query: string;
  more: number;
}

const note = (toast: string): RunDone => ({ kind: 'done', hide: false, toast });

const notOffered = () => new Error('That isn’t offered');

export class SearchRecordings {
  private session: Session | null = null;
  /** The passages handed out while the list is open, by row id. */
  private readonly handed = new Map<string, FoundSaid>();
  private counter = 0;

  constructor(private readonly deps: SearchRecordingsDeps) {}

  /** Opens the list; the recordings are looked at again meanwhile. */
  async open(): Promise<RunResult> {
    if (!this.deps.index.get().on) return note(SAID_WORDS.off);
    this.deps.index.changed().catch(() => {});
    const session: Session = { viewId: '', query: '', more: 0 };
    const empty = !(await this.deps.index.hasAny().catch(() => false));
    const pushed = this.deps.views.push(
      {
        type: 'list',
        title: SEARCH_RECORDINGS_COMMAND.title,
        searchPlaceholder: empty ? SAID_WORDS.empty : SAID_WORDS.placeholder,
        search: 'main',
        sections: [],
      },
      async (query) => {
        session.query = query;
        session.more = 0;
        return this.sections(session);
      },
    );
    session.viewId = pushed.viewId;
    this.session = session;
    this.handed.clear();
    return pushed;
  }

  /** The rows for what is typed, each passage handed out afresh. */
  private async sections(session: Session): Promise<ViewSection[]> {
    const found = await this.deps.index.find(session.query);
    if (this.session !== session) return [];
    this.handed.clear();
    return saidSections(found, session.more, (hit) => {
      this.counter += 1;
      const id = saidItemId(this.counter);
      this.handed.set(id, hit as FoundSaid);
      return id;
    });
  }

  /** Shows the list as it is now, after Show More or a recording left
   *  out. */
  private async refresh(session: Session): Promise<void> {
    const payload = await this.sections(session);
    if (!this.deps.views.patch(session.viewId, { op: 'set-items', payload })) {
      if (this.session === session) this.session = null;
    }
  }

  // ---- What the page asks

  /** Whether a row is one handed out while the list is open. */
  has(itemId: string): boolean {
    if (itemId === SAID_MORE_ID) return this.session !== null;
    return this.handed.has(itemId);
  }

  /** A row's actions, as the ⌘K panel lists them. */
  actions(item: Extract<CheckedItem, { kind: 'said' }>): ActionDescriptor[] {
    const offered: readonly string[] = saidRowActions(item.itemId);
    return describeActions(item)
      .filter((action) => offered.includes(action.id))
      .map((action) =>
        action.id === 'leave-out'
          ? { ...action, group: 'danger' as const }
          : { ...action, group: 'main' as const, shortcut: '↵' },
      );
  }

  /** Does what the page asked to a row. */
  async run(run: Extract<CheckedRun, { kind: 'said' }>): Promise<RunResult> {
    const offered: readonly string[] = saidRowActions(run.itemId);
    if (!offered.includes(run.action)) throw notOffered();
    if (run.itemId === SAID_MORE_ID) {
      const session = this.session;
      if (!session) throw notOffered();
      session.more += 1;
      await this.refresh(session);
      return { kind: 'done', hide: false };
    }
    const hit = this.handed.get(run.itemId);
    if (!hit) throw notOffered();
    if (run.action === 'leave-out') {
      const left = await this.deps.index.leaveOut(hit.key);
      if (this.session) await this.refresh(this.session);
      return note(left ? SAID_WORDS.leftOut : SAID_WORDS.gone);
    }
    const moment = await this.deps.momentOf(hit.key, hit.at);
    if (!moment) {
      // Gone since it was kept: the index is told to look again.
      this.deps.index.changed().catch(() => {});
      return note(SAID_WORDS.gone);
    }
    return this.deps.open(moment);
  }

  /** The panel has hidden: its list is gone, and so are the rows handed
   *  out. */
  clear(): void {
    this.session = null;
    this.handed.clear();
  }
}
