// SPDX-License-Identifier: GPL-3.0-or-later
// Back Up Now: whether Time Machine is backing up, how far it has got and
// where to, read with `tmutil` once its list opens and every two seconds
// while it shows. ↵ starts a backup, or stops the one under way, asked
// twice and only for a press in the panel: each row is handed out for one
// show under a random id, so no link, hotkey, script or AI app can name
// one. Reading stops when the list closes, when the person is back in the
// main search and when the panel hides. Running `tmutil` to start or stop
// is passed in with no default, so a test never changes the Mac it runs
// on. What each row says is decided in shared/system/timeMachine.ts. No
// Electron import.
import { Confirm } from '../../../shared/launcher/confirm';
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { ViewSection } from '../../../shared/launcher/views';
import { type EndFrom, mayEndFrom } from '../../../shared/system/endProcess';
import {
  backupMove,
  type BackupStatus,
  backupText,
  backupTitle,
  TM_POLL_MS,
  TM_SETTING,
  TM_START_ARGS,
  TM_STOP_ARGS,
} from '../../../shared/system/timeMachine';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

/** What the person is told of a press that wasn't in the panel. */
export const BACKUP_BY_HAND = 'A backup can only be started from the launcher';

export interface BackUpNowDeps {
  /** The backup as it is now; null where it can't be read. */
  status: () => Promise<BackupStatus | null>;
  /** The backup disks, by name. */
  destinations: () => Promise<string[]>;
  /** Runs `tmutil` with these arguments; whether it went through. No
   *  default: a test must give a fake. */
  tmutil: (args: readonly string[]) => Promise<boolean>;
  /** Opens a System Settings pane. */
  openSetting: (url: string) => Promise<RunResult>;
  views: Pick<Views, 'push' | 'patch'>;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

/** What ↵ does, in words. */
const MOVES = { start: 'Back Up Now', stop: 'Stop Backing Up' } as const;

/** The list open now. */
interface Session {
  viewId: string;
  status: BackupStatus | null;
  destinations: string[];
  backupId: string;
  settingsId: string;
  stopped: boolean;
}

export class BackUpNow implements ProcessList {
  private session: Session | null = null;
  private readonly confirm: Confirm;
  /** Counts each open and each hide, so a read that ends after either is
   *  dropped rather than handed out. */
  private opened = 0;

  constructor(private readonly deps: BackUpNowDeps) {
    this.confirm = new Confirm(deps.now);
  }

  private async read(): Promise<{
    status: BackupStatus | null;
    destinations: string[];
  }> {
    const [status, destinations] = await Promise.all([
      this.deps.status().catch(() => null),
      this.deps.destinations().catch((): string[] => []),
    ]);
    return { status, destinations };
  }

  /** Reads the backup, opens the list, and follows it while it shows. */
  async open(): Promise<RunResult> {
    const opened = ++this.opened;
    const { status, destinations } = await this.read();
    if (opened !== this.opened) return { kind: 'done', hide: false };
    this.stop();
    const session: Session = {
      viewId: '',
      status,
      destinations,
      backupId: newProcessRowId(),
      settingsId: newProcessRowId(),
      stopped: false,
    };
    this.session = session;
    const pushed = this.deps.views.push({
      type: 'list',
      title: 'Back Up Now',
      sections: this.sections(session),
    });
    session.viewId = pushed.viewId;
    this.follow(session).catch((error: unknown) => {
      console.error('[launcher] The backup couldn’t be followed:', error);
    });
    return pushed;
  }

  /** Reads the backup again every two seconds while the list shows. */
  private async follow(session: Session): Promise<void> {
    const wait =
      this.deps.wait ??
      ((ms: number) =>
        new Promise<void>((done) => {
          setTimeout(done, ms).unref();
        }));
    for (;;) {
      await wait(TM_POLL_MS);
      if (session.stopped) return;
      const { status, destinations } = await this.read();
      if (session.stopped) return;
      session.status = status;
      session.destinations = destinations;
      if (!this.redraw(session)) return;
    }
  }

  private redraw(session: Session): boolean {
    const open = this.deps.views.patch(session.viewId, {
      op: 'set-items',
      payload: this.sections(session),
    });
    if (!open) session.stopped = true;
    return open;
  }

  private offers(session: Session): ActionId[] {
    return backupMove(session.status, session.destinations) ? ['run'] : [];
  }

  private sections(session: Session): ViewSection[] {
    const move = backupMove(session.status, session.destinations);
    const backup: LauncherItem = {
      id: session.backupId,
      source: 'process',
      title: backupTitle(session.status),
      subtitle: backupText(session.status, session.destinations),
      command: 'tmutil status',
      ...(move && { enter: MOVES[move] }),
      label: 'Backup',
      actions: this.offers(session),
    };
    const settings: LauncherItem = {
      id: session.settingsId,
      source: 'process',
      title: 'Time Machine Settings',
      subtitle:
        session.destinations.length === 0
          ? 'Choose a disk to back up to'
          : 'Choose when and where to back up',
      enter: 'Open Time Machine Settings',
      label: 'Setting',
      actions: ['open'],
    };
    return [{ items: [backup] }, { title: 'Settings', items: [settings] }];
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    const session = this.session;
    return (
      session !== null &&
      (itemId === session.backupId || itemId === session.settingsId)
    );
  }

  actions(itemId: string): ActionDescriptor[] {
    const session = this.session;
    if (!session || !this.has(itemId)) throw new Error('Unknown item');
    if (itemId === session.settingsId) {
      return [
        {
          id: 'open',
          title: 'Open Time Machine Settings',
          group: 'main',
          shortcut: '↵',
        },
      ];
    }
    const move = backupMove(session.status, session.destinations);
    return move
      ? [
          {
            id: 'run',
            title: MOVES[move],
            group: 'main',
            shortcut: '↵',
          },
        ]
      : [];
  }

  async run(run: ProcessRun, from: EndFrom): Promise<RunResult> {
    const session = this.session;
    if (!session || !this.has(run.itemId)) {
      throw new Error('Not an action for this row');
    }
    if (run.itemId === session.settingsId) {
      if (run.action !== 'open') throw new Error('Not an action for this row');
      return this.deps.openSetting(TM_SETTING);
    }
    const move = backupMove(session.status, session.destinations);
    if (run.action !== 'run' || move === null) {
      throw new Error('Not an action for this row');
    }
    // Starting or stopping a backup is only ever by hand, from the panel,
    // and asked twice.
    if (!mayEndFrom(from)) return note(BACKUP_BY_HAND, true);
    if (!this.confirm.ask(`${move}\n${run.itemId}`)) {
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast:
          move === 'start'
            ? 'Press ↵ again to back up now'
            : 'Press ↵ again to stop the backup',
      };
    }
    let done = false;
    try {
      done = await this.deps.tmutil(
        move === 'start' ? TM_START_ARGS : TM_STOP_ARGS,
      );
    } catch (error) {
      console.error('[launcher] Time Machine couldn’t be asked:', error);
    }
    if (!done) {
      return note(
        move === 'start'
          ? 'The backup couldn’t be started'
          : 'The backup couldn’t be stopped',
        true,
      );
    }
    const { status, destinations } = await this.read();
    if (this.session === session && !session.stopped) {
      session.status = status;
      session.destinations = destinations;
      this.redraw(session);
    }
    return note(move === 'start' ? 'Backing up…' : 'Stopping the backup…');
  }

  /** The list is no longer seen: it is read no more. */
  stop(): void {
    if (this.session) this.session.stopped = true;
  }

  /** The panel has hidden: nothing is read, and no row runs again. */
  clear(): void {
    this.opened += 1;
    this.stop();
    this.session = null;
  }
}

const note = (toast: string, slow = false): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
  ...(slow && { slow: true }),
});
