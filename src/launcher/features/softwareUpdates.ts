// SPDX-License-Identifier: GPL-3.0-or-later
// Software Updates: what macOS has waiting to install. Asking takes a
// while, as it reaches Apple's servers, so the view opens at once and
// fills in once `softwareupdate` is done; it is asked only once the row is
// run, and a read that ends after the view has gone, or the panel has
// hidden, is dropped. Nothing is installed from here: ↵ opens System
// Settings to install. Each cell is handed out for one show under a random
// id. What each says is decided in shared/system/softwareUpdates.ts. No
// Electron import, so unit tests load it.
import type {
  ActionDescriptor,
  RunResult,
} from '../../../shared/launcher/types';
import type { GridView } from '../../../shared/launcher/views';
import {
  readSoftwareUpdates,
  SOFTWARE_UPDATE_ARGS,
  SOFTWARE_UPDATE_FILE,
  SOFTWARE_UPDATE_LIMIT_MS,
  SOFTWARE_UPDATE_MAX_BYTES,
  SOFTWARE_UPDATE_SETTING,
  type SoftwareUpdate,
  updateCell,
} from '../../../shared/system/softwareUpdates';
import type { RunProgram } from '../../system/processes';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

export interface SoftwareUpdatesDeps {
  /** Runs a program by its full path, with a time limit, a limit on what
   *  it prints, and a signal that stops it. */
  run: RunProgram;
  /** Opens a System Settings pane. */
  openSetting: (url: string) => Promise<RunResult>;
  views: Pick<Views, 'pushGrid' | 'patch'>;
}

/** The view, as it opens, and as it says what it found. */
const view = (empty: string): GridView => ({
  type: 'grid',
  title: 'Software Updates',
  columns: 1,
  look: 'bars',
  keys: [{ keys: ['↵'], action: 'open', label: 'Open Software Update' }],
  empty,
  sections: [],
});

export class SoftwareUpdates implements ProcessList {
  private readonly rows = new Set<string>();
  /** Stops the check under way, if any. */
  private reading: AbortController | null = null;
  /** Counts each open and each hide, so a check that ends after either is
   *  dropped rather than handed out. */
  private opened = 0;

  constructor(private readonly deps: SoftwareUpdatesDeps) {}

  /** Opens the view at once, and fills it once the check is done. */
  open(): RunResult {
    this.stop();
    const opened = ++this.opened;
    this.rows.clear();
    const pushed = this.deps.views.pushGrid(
      view('Looking for updates… This can take a minute.'),
    );
    const reading = new AbortController();
    this.reading = reading;
    this.check(reading.signal)
      .then((updates) => {
        if (opened !== this.opened || reading.signal.aborted) return;
        if (updates === null || updates.length === 0) {
          this.deps.views.patch(pushed.viewId, {
            op: 'replace',
            payload: view(
              updates === null
                ? 'Updates couldn’t be checked. Check that your Mac is online.'
                : 'Your Mac is up to date',
            ),
          });
          return;
        }
        const cells = updates.map((update) => {
          const id = newProcessRowId();
          this.rows.add(id);
          return updateCell(update, id, updates);
        });
        this.deps.views.patch(pushed.viewId, {
          op: 'set-cells',
          payload: [{ cells }],
        });
      })
      .catch((error: unknown) => {
        console.error('[launcher] Updates couldn’t be shown:', error);
      })
      .finally(() => {
        if (this.reading === reading) this.reading = null;
      });
    return pushed;
  }

  /** The updates waiting; null where they couldn't be checked. */
  private async check(signal: AbortSignal): Promise<SoftwareUpdate[] | null> {
    try {
      const out = await this.deps.run(
        SOFTWARE_UPDATE_FILE,
        SOFTWARE_UPDATE_ARGS,
        {
          timeoutMs: SOFTWARE_UPDATE_LIMIT_MS,
          maxBytes: SOFTWARE_UPDATE_MAX_BYTES,
          signal,
        },
      );
      return out.code === 0 ? readSoftwareUpdates(out.stdout) : null;
    } catch (error) {
      if (!signal.aborted) {
        console.error('[launcher] Updates couldn’t be checked:', error);
      }
      return null;
    }
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return this.rows.has(itemId);
  }

  actions(itemId: string): ActionDescriptor[] {
    if (!this.rows.has(itemId)) throw new Error('Unknown item');
    return [
      {
        id: 'open',
        title: 'Open Software Update',
        group: 'main',
        shortcut: '↵',
      },
    ];
  }

  async run(run: ProcessRun): Promise<RunResult> {
    if (!this.rows.has(run.itemId) || run.action !== 'open') {
      throw new Error('Not an action for this row');
    }
    return this.deps.openSetting(SOFTWARE_UPDATE_SETTING);
  }

  /** The view is no longer seen: a check under way is stopped. */
  stop(): void {
    this.reading?.abort();
    this.reading = null;
  }

  /** The panel has hidden: nothing is checked, and no row runs again. */
  clear(): void {
    this.stop();
    this.opened += 1;
    this.rows.clear();
  }
}
