// SPDX-License-Identifier: GPL-3.0-or-later
// Apps Using the Network: each app's traffic, live, as rows with bars. It
// is read with macOS's `nettop` only while its view is open: a reading
// takes a second, and the next follows a moment after it is shown. It
// stops when the view closes, when the person is back in the main search
// and when the panel hides. The order holds still for a few seconds after
// any key, as Top's does. ↵ copies a row's process number. Each row is
// handed out for one show under a random id. What each row says is decided
// in shared/system/networkUse.ts. No Electron import, so unit tests load
// it.
import { actionTitle } from '../../../shared/launcher/commands';
import { OrderHold } from '../../../shared/launcher/holdOrder';
import type {
  ActionDescriptor,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { GridSection, GridView } from '../../../shared/launcher/views';
import { readNettop } from '../../../shared/system/network';
import {
  NETTOP_ARGS,
  NETTOP_FILE,
  NETTOP_LIMIT_MS,
  NETTOP_MAX_BYTES,
  networkCell,
  type NetworkUse,
  networkUse,
} from '../../../shared/system/networkUse';
import type { ProcessInfo } from '../../../shared/system/processes';
import type { Processes, RunProgram } from '../../system/processes';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

/** How long after a reading is shown the next is begun. */
export const NETWORK_GAP_MS = 1000;

export interface NetworkUseDeps {
  /** Runs a program by its full path, with a time limit and a limit on
   *  what it prints. */
  run: RunProgram;
  /** Every process, for the apps they are part of. */
  processes: Pick<Processes, 'list'>;
  views: Pick<Views, 'pushGrid' | 'patch'>;
  copy: (text: string) => void;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** The view, as it opens. */
const VIEW: GridView = {
  type: 'grid',
  title: 'Apps Using the Network',
  columns: 1,
  look: 'bars',
  search: 'main',
  searchPlaceholder: 'Search Apps…',
  keys: [{ keys: ['↵'], action: 'copy-pid', label: 'Copy Process ID' }],
  empty: 'Reading what each app moves…',
  sections: [],
};

/** The open view. */
interface Session {
  viewId: string;
  query: string;
  uses: NetworkUse[];
  /** Whether a reading has come in yet. */
  read: boolean;
  hold: OrderHold;
  stopped: boolean;
}

export class NetworkUseList implements ProcessList {
  /** Each row's id this show, by its key, and each id's row as last read. */
  private readonly ids = new Map<string, string>();
  private readonly rows = new Map<string, NetworkUse>();
  private session: Session | null = null;

  constructor(private readonly deps: NetworkUseDeps) {}

  /** Opens the view, and starts reading. */
  open(): RunResult {
    this.stop();
    const session: Session = {
      viewId: '',
      query: '',
      uses: [],
      read: false,
      hold: new OrderHold(this.deps.now),
      stopped: false,
    };
    const pushed = this.deps.views.pushGrid(
      { ...VIEW, sections: [] },
      (query) => {
        session.query = query;
        session.hold.key();
        return this.sections(session);
      },
    );
    session.viewId = pushed.viewId;
    this.session = session;
    this.loop(session).catch((error: unknown) => {
      console.error('[launcher] The network couldn’t be read:', error);
    });
    return pushed;
  }

  /** Reads, shows and waits, while the view is open. */
  private async loop(session: Session): Promise<void> {
    while (!session.stopped) {
      let uses: NetworkUse[];
      try {
        uses = await this.read();
      } catch (error) {
        console.error('[launcher] The network couldn’t be read:', error);
        if (!session.stopped) {
          this.deps.views.patch(session.viewId, {
            op: 'replace',
            payload: {
              ...VIEW,
              empty: 'What each app moves couldn’t be read',
              sections: [],
            },
          });
        }
        this.stopSession(session);
        return;
      }
      if (session.stopped) return;
      const first = !session.read;
      session.uses = uses;
      session.read = true;
      this.forgetGone(session);
      // From here an empty list means that nothing moves anything.
      if (first && session.query === '') {
        this.deps.views.patch(session.viewId, {
          op: 'replace',
          payload: {
            ...VIEW,
            empty: 'No app is using the network now',
            sections: this.sections(session),
          },
        });
      }
      this.redraw(session);
      if (session.stopped) return;
      await this.wait(NETWORK_GAP_MS);
    }
  }

  private async read(): Promise<NetworkUse[]> {
    const [out, processes] = await Promise.all([
      this.deps.run(NETTOP_FILE, NETTOP_ARGS, {
        timeoutMs: NETTOP_LIMIT_MS,
        maxBytes: NETTOP_MAX_BYTES,
      }),
      this.deps.processes
        .list({ scripts: false })
        .catch((): ProcessInfo[] => []),
    ]);
    if (out.code !== 0) throw new Error(`nettop ended with ${out.code}`);
    return networkUse(readNettop(out.stdout), processes);
  }

  private wait(ms: number): Promise<void> {
    return (
      this.deps.wait ??
      ((n: number) =>
        new Promise<void>((done) => {
          setTimeout(done, n).unref();
        }))
    )(ms);
  }

  /** Lets go of the rows this reading no longer has. */
  private forgetGone(session: Session): void {
    const keys = new Set(session.uses.map(({ key }) => key));
    for (const [key, id] of this.ids) {
      if (keys.has(key)) continue;
      this.ids.delete(key);
      this.rows.delete(id);
    }
  }

  /** A row's id this show. */
  private idOf(use: NetworkUse): string {
    let id = this.ids.get(use.key);
    if (id === undefined) {
      id = newProcessRowId();
      this.ids.set(use.key, id);
    }
    this.rows.set(id, use);
    return id;
  }

  private sections(session: Session): GridSection[] {
    const typed = session.query.trim().toLowerCase();
    const uses = session.uses.filter((use) =>
      use.name.toLowerCase().includes(typed),
    );
    const most = Math.max(0, ...uses.map(({ down, up }) => down + up));
    const cells = session.hold.order(
      uses.map((use) => networkCell(use, this.idOf(use), most)),
    );
    return cells.length === 0 ? [] : [{ cells }];
  }

  /** Shows the view as last read; it stops once the view is gone. */
  private redraw(session: Session): void {
    const sections = this.sections(session);
    const open = this.deps.views.patch(session.viewId, {
      op: 'set-cells',
      payload: sections,
    });
    if (!open) this.stopSession(session);
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return this.rows.has(itemId);
  }

  actions(itemId: string): ActionDescriptor[] {
    if (!this.rows.has(itemId)) throw new Error('Unknown item');
    this.session?.hold.key();
    return [
      {
        id: 'copy-pid',
        title: actionTitle('copy-pid', 'process'),
        group: 'main',
        shortcut: '↵',
      },
    ];
  }

  run(run: ProcessRun): RunResult {
    const use = this.rows.get(run.itemId);
    if (!use || run.action !== 'copy-pid') {
      throw new Error('Not an action for this row');
    }
    this.session?.hold.key();
    this.deps.copy(String(use.mainPid));
    return note('Process ID copied');
  }

  // ---- Ending

  private stopSession(session: Session): void {
    session.stopped = true;
    session.hold.clear();
    if (this.session === session) this.session = null;
  }

  /** The view is no longer seen: nothing more is read. */
  stop(): void {
    if (this.session) this.stopSession(this.session);
  }

  /** The panel has hidden: nothing is read, and no row runs again. */
  clear(): void {
    this.stop();
    this.ids.clear();
    this.rows.clear();
  }
}

const note = (toast: string): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
});
