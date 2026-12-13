// SPDX-License-Identifier: GPL-3.0-or-later
// Biggest Folders: the folders in the home folder by size, as bars, one
// level at a time: ↵ opens a folder into its own folders, and ⌘K reveals
// it in Finder. The view opens at once, and each folder is measured with `du`
// in turn after it, so the biggest rise as they are found. Measuring stops
// when the view closes, when another folder is opened, when the person is
// back in the main search and when the panel hides. A folder macOS asks
// about before it is read is measured only once the person opens it, and
// no link is ever followed out of a folder. Each cell is handed out for
// one show under a random id. What each cell says is decided in
// shared/system/bigFolders.ts. No Electron import, so unit tests load it.
import { actionTitle } from '../../../shared/launcher/commands';
import type {
  ActionDescriptor,
  ActionId,
  RunResult,
} from '../../../shared/launcher/types';
import type { GridSection, GridView } from '../../../shared/launcher/views';
import {
  duArgs,
  DU_FILE,
  DU_LIMIT_MS,
  DU_MAX_BYTES,
  folderCell,
  type FolderEntry,
  type FolderRow,
  folderRows,
  folderTitle,
  isPartial,
  type Measure,
  mayMeasure,
  readDu,
} from '../../../shared/system/bigFolders';
import type { RunProgram } from '../../system/processes';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

export interface BigFoldersDeps {
  home: string;
  /** What is in a folder; it rejects where it can't be read. */
  entries: (folder: string) => Promise<FolderEntry[]>;
  /** Runs a program by its full path, with a time limit, a limit on what
   *  it prints, and a signal that stops it. */
  run: RunProgram;
  /** Shows a file or folder in Finder. */
  reveal: (path: string) => Promise<void>;
  views: Pick<Views, 'pushGrid' | 'patch'>;
}

/** The view, as it opens. */
const view = (title: string, empty: string): GridView => ({
  type: 'grid',
  title,
  columns: 1,
  look: 'bars',
  search: 'main',
  searchPlaceholder: 'Search Folders…',
  keys: [{ keys: ['↵'], action: 'open', label: 'Open' }],
  empty,
  sections: [],
});

/** The open view. */
interface Session {
  viewId: string;
  folder: string;
  name: string;
  entries: FolderEntry[];
  measures: Map<string, Measure>;
  query: string;
  stop: AbortController;
}

export class BigFolders implements ProcessList {
  /** Each row's id this show, by its key, and each id's row. */
  private readonly ids = new Map<string, string>();
  private readonly rows = new Map<string, FolderRow>();
  private session: Session | null = null;

  constructor(private readonly deps: BigFoldersDeps) {}

  /** Opens a folder's list at once, and measures it after. */
  open(folder: string = this.deps.home): RunResult {
    this.stop();
    const name =
      folder === this.deps.home
        ? 'Your Home Folder'
        : (folder.split('/').filter(Boolean).at(-1) ?? folder);
    const session: Session = {
      viewId: '',
      folder,
      name,
      entries: [],
      measures: new Map(),
      query: '',
      stop: new AbortController(),
    };
    const pushed = this.deps.views.pushGrid(
      view(folderTitle(name), 'Reading the folder…'),
      (query) => {
        session.query = query;
        return this.sections(session);
      },
    );
    session.viewId = pushed.viewId;
    this.session = session;
    this.measure(session).catch((error: unknown) => {
      console.error('[launcher] A folder couldn’t be measured:', error);
    });
    return pushed;
  }

  /** Reads the folder, then measures each folder in it in turn, showing
   *  each as it is found, until all are or the view has gone. */
  private async measure(session: Session): Promise<void> {
    try {
      session.entries = await this.deps.entries(session.folder);
    } catch (error) {
      console.error('[launcher] A folder couldn’t be read:', error);
      if (this.live(session)) {
        this.deps.views.patch(session.viewId, {
          op: 'replace',
          payload: view(
            folderTitle(session.name),
            'This folder couldn’t be read',
          ),
        });
      }
      this.end(session);
      return;
    }
    const folders = session.entries.filter(({ kind }) => kind === 'folder');
    for (const one of folders) {
      if (!mayMeasure(one.path, session.folder, this.deps.home)) {
        session.measures.set(one.path, { kind: 'asked' });
      }
    }
    if (!this.redraw(session)) return;
    for (const one of folders) {
      if (session.measures.has(one.path)) continue;
      const measured = await this.size(session, one.path);
      if (!this.live(session)) return;
      session.measures.set(
        one.path,
        measured === null
          ? { kind: 'failed' }
          : {
              kind: 'measured',
              bytes: measured,
              ...(isPartial(one.path, this.deps.home) && { atLeast: true }),
            },
      );
      if (!this.redraw(session)) return;
    }
    this.end(session);
  }

  /** One folder's size, or null where it couldn't be measured. */
  private async size(session: Session, folder: string): Promise<number | null> {
    const args = duArgs(folder, this.deps.home);
    if (!args) return null;
    try {
      const out = await this.deps.run(DU_FILE, args, {
        timeoutMs: DU_LIMIT_MS,
        maxBytes: DU_MAX_BYTES,
        signal: session.stop.signal,
      });
      // du ends with 1 where some of it couldn't be read, and still says
      // what could.
      return out.code === 0 || out.code === 1 ? readDu(out.stdout) : null;
    } catch (error) {
      if (!session.stop.signal.aborted) {
        console.error('[launcher] A folder couldn’t be measured:', error);
      }
      return null;
    }
  }

  private live(session: Session): boolean {
    return this.session === session && !session.stop.signal.aborted;
  }

  /** A row's id this show. */
  private idOf(row: FolderRow): string {
    const key = `${row.files ? 'files' : 'folder'}:${row.path}`;
    let id = this.ids.get(key);
    if (id === undefined) {
      id = newProcessRowId();
      this.ids.set(key, id);
    }
    this.rows.set(id, row);
    return id;
  }

  private sections(session: Session): GridSection[] {
    const typed = session.query.trim().toLowerCase();
    const rows = folderRows(
      session.entries,
      session.measures,
      session.folder,
    ).filter(({ name }) => name.toLowerCase().includes(typed));
    const most = Math.max(
      0,
      ...rows.map(({ measure }) =>
        measure.kind === 'measured' ? measure.bytes : 0,
      ),
    );
    const cells = rows.map((row) => folderCell(row, this.idOf(row), most));
    return cells.length === 0 ? [] : [{ cells }];
  }

  /** Shows the view as measured so far; false once it has gone. */
  private redraw(session: Session): boolean {
    if (!this.live(session)) return false;
    const open = this.deps.views.patch(session.viewId, {
      op: 'set-cells',
      payload: this.sections(session),
    });
    if (!open) this.end(session);
    return open;
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return this.rows.has(itemId);
  }

  private offers(row: FolderRow): ActionId[] {
    return row.files ? ['reveal'] : ['open', 'reveal'];
  }

  actions(itemId: string): ActionDescriptor[] {
    const row = this.rows.get(itemId);
    if (!row) throw new Error('Unknown item');
    return this.offers(row).map((id, index) => ({
      id,
      title: id === 'open' ? 'Open' : actionTitle(id, 'process'),
      group: 'main',
      ...(index === 0 && { shortcut: '↵' }),
    }));
  }

  async run(run: ProcessRun): Promise<RunResult> {
    const row = this.rows.get(run.itemId);
    if (!row || !this.offers(row).includes(run.action)) {
      throw new Error('Not an action for this row');
    }
    if (run.action === 'open') return this.open(row.path);
    await this.deps.reveal(row.path);
    return { kind: 'done', hide: true };
  }

  // ---- Ending

  private end(session: Session): void {
    session.stop.abort();
    if (this.session === session) this.session = null;
  }

  /** The view is no longer seen: nothing more is measured. */
  stop(): void {
    if (this.session) this.end(this.session);
  }

  /** The panel has hidden: nothing is measured, and no row runs again. */
  clear(): void {
    this.stop();
    this.ids.clear();
    this.rows.clear();
  }
}
