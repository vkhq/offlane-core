// SPDX-License-Identifier: GPL-3.0-or-later
// Pad's pages in main search: found by their title, ranked with what the
// launcher learnt from use, and by their text after those. A row opens its
// page in Pad, which is a window of the app's own: the launcher asks for it
// as a page to open (`/pad/<id>`), and never shows a window itself. Rows are
// named by the page's random id only; nothing of a page's title or text goes
// in an item id or in what the launcher learns.
//
// No Electron import, so unit tests load it.
import { Confirm } from '../../shared/launcher/confirm';
import { ITEM_ACTIONS, type CheckedRun } from '../../shared/launcher/commands';
import {
  PAD_BIN_DAYS,
  padItemId,
  padMatches,
  type PadSummary,
} from '../../shared/launcher/pad';
import { rankScored } from '../../shared/launcher/rank';
import type {
  LauncherItem,
  RunResult,
  ScoredItem,
} from '../../shared/launcher/types';
import type { Learnt } from '../launcher/search';
import type { Pad } from './pages';

/** Where the app shows a page: Pad's window, opened at that page. */
export const padPath = (id: string) => `/pad/${id}`;

export interface PadRowsDeps {
  pad: Pick<Pad, 'isOpen' | 'live' | 'foundInText' | 'get' | 'remove'>;
  /** What the launcher learnt from use: a page's by its random id only. */
  learnt: () => Learnt;
  recordUse: (itemId: string) => void;
  /** Asks the app to open one of its pages, and hides the panel. */
  openPage: (path: string) => RunResult;
  copy: (text: string) => Promise<void>;
  now?: () => number;
}

export class PadRows {
  /** Rows handed to the page this show: only those can be acted on. */
  private readonly handed = new Set<string>();
  private readonly confirm: Confirm;

  constructor(private readonly deps: PadRowsDeps) {
    this.confirm = new Confirm(deps.now);
  }

  /** Pages matching what is typed in the launcher. */
  search(text: string): ScoredItem[] {
    const { pad } = this.deps;
    if (!text.trim() || !pad.isOpen()) return [];
    const live = pad.live();
    if (live.length === 0) return [];
    const { frecency, affinity, aliases, strictness } = this.deps.learnt();
    const byTitle = rankScored(text, live.map(row), {
      frecency,
      affinity,
      aliases,
      strictness,
      now: (this.deps.now ?? Date.now)(),
    });
    const found = padMatches(byTitle, pad.foundInText(text).map(row));
    for (const { item } of found) this.handed.add(item.id);
    return found;
  }

  /** Whether the page was handed this row this show. */
  has(itemId: string): boolean {
    return this.handed.has(itemId);
  }

  /** The panel has hidden: what was handed out is forgotten. */
  clear(): void {
    this.handed.clear();
  }

  /** Does what the page asked to a page's row. */
  async run(run: Extract<CheckedRun, { kind: 'pad' }>): Promise<RunResult> {
    switch (run.action) {
      case 'open-pad-page': {
        // Asked for before it is opened: a page gone since isn't.
        await this.deps.pad.get(run.id);
        this.deps.recordUse(run.itemId);
        return this.deps.openPage(padPath(run.id));
      }
      case 'copy-pad-page': {
        const page = await this.deps.pad.get(run.id);
        await this.deps.copy(page.text);
        this.deps.recordUse(run.itemId);
        return {
          kind: 'done',
          hide: false,
          toast: 'Copied: press ⌘V to paste',
          thenHide: true,
        };
      }
      case 'delete-pad-page':
        if (!this.confirm.ask(`delete ${run.id}`)) {
          return {
            kind: 'done',
            hide: false,
            confirm: true,
            toast: 'Press ↵ again to move this page to the bin',
          };
        }
        await this.deps.pad.remove(run.id);
        this.handed.delete(run.itemId);
        return {
          kind: 'done',
          hide: false,
          toast: `Moved to the bin. Pad can put it back for ${PAD_BIN_DAYS} days.`,
        };
      default:
        throw new Error('Not an action for a Pad page');
    }
  }
}

/** A page's row: its title, and the start of its text. */
const row = (page: PadSummary): LauncherItem => ({
  id: padItemId(page.id),
  source: 'pad',
  title: page.title,
  ...(page.preview && { subtitle: page.preview }),
  actions: [...ITEM_ACTIONS.pad],
});
