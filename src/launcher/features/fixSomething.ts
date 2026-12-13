// SPDX-License-Identifier: GPL-3.0-or-later
// Fix Something: the parts of macOS a person can restart when one is
// stuck, from the fixed table in shared/system/fixes.ts. ↵ restarts one,
// asked twice, and only for a press in the panel: each row is handed out
// for one show under a random id, so no link, hotkey, script or AI app can
// name one. Each part is ended by its programs' names as the person's own
// user, and macOS starts it again; its processes are then looked for under
// new numbers, and the person is told plainly if it didn't come back. A
// part that runs as another user (sound, Bluetooth, the camera) opens its
// setting instead; Quick Look's previews and the fonts' caches are
// refreshed by their own programs, asked twice in the same way. Ending and reading are passed in, with no default, so a
// test never touches the Mac it runs on. No Electron import.
import { Confirm } from '../../../shared/launcher/confirm';
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import { type EndFrom, mayEndFrom } from '../../../shared/system/endProcess';
import {
  FIX_PARTS,
  fixCommand,
  type FixOutcome,
  fixOutcome,
  type FixPart,
  fixSettled,
  type FixStep,
  fixText,
  fixVerb,
  refreshText,
} from '../../../shared/system/fixes';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

/** How long a part has to come back, and how often it is looked for. */
export const FIX_WAIT_MS = 3000;
export const FIX_POLL_MS = 250;

/** What the person is told of a press that wasn't in the panel. */
export const FIX_BY_HAND =
  'Parts of macOS can only be restarted from the launcher';

export interface FixSomethingDeps {
  /** The numbers of the person's own processes running these programs. */
  running: (programs: readonly string[]) => Promise<number[]>;
  /** Ends the person's own processes of one program, by its name, for
   *  macOS to start again. No default: a test must give a fake. */
  restart: (program: string) => Promise<void>;
  /** Runs one of a part's refreshing programs; whether it ended well. No
   *  default: a test must give a fake. */
  refresh: (step: FixStep) => Promise<boolean>;
  /** Opens one of System Settings' panes. */
  openSetting: (url: string) => Promise<RunResult>;
  views: Pick<Views, 'push'>;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export class FixSomething implements ProcessList {
  /** Each row handed out this show, and its part. */
  private readonly rows = new Map<string, FixPart>();
  /** The parts being restarted now. */
  private readonly busy = new Set<string>();
  private readonly confirm: Confirm;

  constructor(private readonly deps: FixSomethingDeps) {
    this.confirm = new Confirm(deps.now);
  }

  /** Opens the list, with the part named first. */
  open(first?: string): RunResult {
    this.rows.clear();
    const parts = [...FIX_PARTS].sort(
      (a, b) => Number(b.id === first) - Number(a.id === first),
    );
    const row = (part: FixPart): LauncherItem => {
      const id = newProcessRowId();
      this.rows.set(id, part);
      const command = fixCommand(part);
      return {
        id,
        source: 'process',
        title: part.title,
        subtitle: part.what,
        ...(command && { command }),
        enter: this.enterOf(part),
        label: part.setting ? 'Setting' : 'Part of macOS',
        actions: this.offers(part),
      };
    };
    return this.deps.views.push({
      type: 'list',
      title: 'Fix Something',
      searchPlaceholder: 'Search Parts of macOS…',
      // ↵ acts on the first row, so the named part's section comes first:
      // "refresh previews" never has Finder ready to restart.
      sections: [
        {
          title: 'Restart',
          items: parts.filter((part) => part.programs).map(row),
        },
        {
          title: 'Refresh',
          items: parts.filter((part) => part.refresh).map(row),
        },
        {
          title: 'Needs an Administrator',
          items: parts.filter((part) => part.setting).map(row),
        },
      ].sort(
        (a, b) =>
          Number(this.holds(b.items, first)) -
          Number(this.holds(a.items, first)),
      ),
    });
  }

  /** Whether a part is among some rows. */
  private holds(rows: readonly LauncherItem[], partId?: string): boolean {
    return rows.some(({ id }) => this.rows.get(id)?.id === partId);
  }

  private offers(part: FixPart): ActionId[] {
    return part.setting ? ['open'] : ['restart-app'];
  }

  /** What ↵ does with a part, in words. */
  private enterOf(part: FixPart): string {
    return part.setting
      ? `Open ${part.title} Settings`
      : `${fixVerb(part)} ${part.title}`;
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return this.rows.has(itemId);
  }

  actions(itemId: string): ActionDescriptor[] {
    const part = this.rows.get(itemId);
    if (!part) throw new Error('Unknown item');
    return this.offers(part).map((id) => ({
      id,
      title: this.enterOf(part),
      group: 'main',
      shortcut: '↵',
    }));
  }

  async run(run: ProcessRun, from: EndFrom): Promise<RunResult> {
    const part = this.rows.get(run.itemId);
    if (!part || !this.offers(part).includes(run.action)) {
      throw new Error('Not an action for this row');
    }
    if (part.setting) return this.deps.openSetting(part.setting);
    // Restarting is only ever by hand, from the panel, and asked twice.
    if (!mayEndFrom(from)) return note(FIX_BY_HAND, true);
    const refreshing = part.refresh !== undefined;
    if (this.busy.has(part.id)) {
      return note(`${refreshing ? 'Refreshing' : 'Restarting'} ${part.named}…`);
    }
    if (!this.confirm.ask(run.itemId)) {
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: `Press ↵ again to ${refreshing ? 'refresh' : 'restart'} ${part.named}`,
      };
    }
    this.busy.add(part.id);
    try {
      if (part.refresh) {
        const ok = await this.refresh(part.refresh);
        return note(refreshText(part, ok), !ok);
      }
      const outcome = await this.restart(part);
      return note(fixText(part, outcome), outcome !== 'restarted');
    } catch (error) {
      console.error('[launcher] A part of macOS couldn’t be read:', error);
      return note(`Whether ${part.named} restarted couldn’t be checked`, true);
    } finally {
      this.busy.delete(part.id);
    }
  }

  /** Runs a part's refreshing programs in turn, stopping at the first
   *  that fails. */
  private async refresh(steps: readonly FixStep[]): Promise<boolean> {
    for (const step of steps) {
      if (!(await this.deps.refresh(step))) return false;
    }
    return true;
  }

  /** Ends a part's programs, and waits for macOS to start them again. */
  private async restart(part: FixPart): Promise<FixOutcome> {
    const programs = part.programs ?? [];
    const before = await this.deps.running(programs);
    if (before.length === 0) return 'not-running';
    for (const program of programs) {
      try {
        await this.deps.restart(program);
      } catch (error) {
        console.error('[launcher] A part of macOS couldn’t be ended:', error);
      }
    }
    const wait = this.deps.wait ?? sleep;
    let outcome: FixOutcome = 'not-back';
    for (let waited = 0; waited < FIX_WAIT_MS; waited += FIX_POLL_MS) {
      await wait(FIX_POLL_MS);
      outcome = fixOutcome(before, await this.deps.running(programs));
      if (fixSettled(outcome)) break;
    }
    return outcome;
  }

  /** The panel has hidden: no row runs again. */
  clear(): void {
    this.rows.clear();
  }
}

const note = (toast: string, slow = false): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
  ...(slow && { slow: true }),
});
