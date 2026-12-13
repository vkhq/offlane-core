// SPDX-License-Identifier: GPL-3.0-or-later
// Hidden Switches: the settings of the fixed table in
// shared/system/switches.ts, read with `defaults` once the list opens, each
// saying whether it is on. ↵ turns one on or off and ⌘K puts it back as it
// was before Offlane first changed it, "not set" included; either is asked
// twice, and only for a press in the panel: each row is handed out for one
// show under a random id, so no link, hotkey, script or AI app can name
// one. What was there before is kept before anything is written, and each
// change is read back to see that it held. Writing and restarting are
// passed in with no default, so a test never changes the Mac it runs on.
// No Electron import.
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
  HIDDEN_SWITCHES,
  type HiddenSwitch,
  isOn,
  type KeptSwitch,
  planSwitch,
  type ReadValue,
  sameValue,
  switchCommand,
  type SwitchMove,
  type SwitchRestart,
  switchState,
  writeArgs,
} from '../../../shared/system/switches';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

/** What the person is told of a press that wasn't in the panel. */
export const SWITCH_BY_HAND =
  'Hidden switches can only be changed from the launcher';

export interface HiddenSwitchesDeps {
  /** What a switch's key holds now. */
  read: (one: HiddenSwitch) => Promise<ReadValue>;
  /** Runs `defaults` with these arguments; whether it went through. No
   *  default: a test must give a fake. */
  write: (args: readonly string[]) => Promise<boolean>;
  /** Restarts a program of macOS's, for it to read a change. No default. */
  restart: (program: SwitchRestart) => Promise<void>;
  /** The values kept from before Offlane first changed each key. */
  kept: {
    get: () => readonly KeptSwitch[];
    set: (kept: KeptSwitch[]) => void;
  };
  views: Pick<Views, 'push' | 'patch'>;
  now?: () => number;
}

/** A program restarted, as a sentence names it. */
const RESTARTED: Record<SwitchRestart, string> = {
  Dock: 'the Dock',
  Finder: 'Finder and stops a copy under way',
  SystemUIServer: 'the menu bar',
};

/** The list open now. */
interface Session {
  viewId: string;
  /** Each switch's row id this show. */
  ids: Map<string, string>;
  /** Each key as last read. */
  values: Map<string, ReadValue>;
  order: readonly HiddenSwitch[];
}

export class HiddenSwitches implements ProcessList {
  /** Each row handed out this show, and its switch. */
  private readonly rows = new Map<string, HiddenSwitch>();
  private session: Session | null = null;
  private readonly busy = new Set<string>();
  private readonly confirm: Confirm;
  /** Counts each open and each hide, so a read that ends after either is
   *  dropped rather than handed out. */
  private opened = 0;

  constructor(private readonly deps: HiddenSwitchesDeps) {
    this.confirm = new Confirm(deps.now);
  }

  /** Reads every switch, and opens the list with the one named first. */
  async open(first?: string): Promise<RunResult> {
    const opened = ++this.opened;
    const values = new Map(
      await Promise.all(
        HIDDEN_SWITCHES.map(
          async (one) => [one.id, await this.readOne(one)] as const,
        ),
      ),
    );
    if (opened !== this.opened) return { kind: 'done', hide: false };
    if ([...values.values()].every((value) => value === 'other')) {
      return note('Hidden switches couldn’t be read', true);
    }
    this.rows.clear();
    const ids = new Map<string, string>();
    for (const one of HIDDEN_SWITCHES) {
      const id = newProcessRowId();
      ids.set(one.id, id);
      this.rows.set(id, one);
    }
    const order = [...HIDDEN_SWITCHES].sort(
      (a, b) => Number(b.id === first) - Number(a.id === first),
    );
    const session: Session = { viewId: '', ids, values, order };
    this.session = session;
    const pushed = this.deps.views.push({
      type: 'list',
      title: 'Hidden Switches',
      searchPlaceholder: 'Search Switches…',
      sections: this.sections(session),
    });
    session.viewId = pushed.viewId;
    return pushed;
  }

  /** A key as it is now; one that can't be read is left alone. */
  private async readOne(one: HiddenSwitch): Promise<ReadValue> {
    try {
      return await this.deps.read(one);
    } catch (error) {
      console.error('[launcher] A hidden switch couldn’t be read:', error);
      return 'other';
    }
  }

  /** A switch's key as last read; one never read is left alone. A key
   *  that isn't set reads as null, which is a value like any other. */
  private valueOf(one: HiddenSwitch): ReadValue {
    const values = this.session?.values;
    return values?.has(one.id) ? (values.get(one.id) as ReadValue) : 'other';
  }

  private keptOf(id: string): KeptSwitch | null {
    return this.deps.kept.get().find((one) => one.id === id) ?? null;
  }

  /** Keeps what was there before a switch first changed, or forgets it. */
  private keep(id: string, kept: KeptSwitch | null): void {
    this.deps.kept.set([
      ...this.deps.kept.get().filter((one) => one.id !== id),
      ...(kept ? [kept] : []),
    ]);
  }

  private sections(session: Session): ViewSection[] {
    return [
      {
        title: 'Switches',
        items: session.order.map((one) => this.rowOf(session, one)),
      },
    ];
  }

  private rowOf(session: Session, one: HiddenSwitch): LauncherItem {
    const value = this.valueOf(one);
    const state = switchState(one, value, this.keptOf(one.id));
    return {
      id: session.ids.get(one.id) ?? '',
      source: 'process',
      title: one.title,
      subtitle: `${state.text} · ${one.what}`,
      command: switchCommand(one),
      enter: state.on ? 'Turn Off' : 'Turn On',
      label: 'Setting',
      actions: this.offers(one),
      ...(value === 'other' && { dimmed: 'Set in another way' }),
    };
  }

  /** What a switch's row offers now. */
  private offers(one: HiddenSwitch): ActionId[] {
    const value = this.valueOf(one);
    return switchState(one, value, this.keptOf(one.id)).putBack
      ? ['run', 'undo']
      : ['run'];
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return this.rows.has(itemId);
  }

  actions(itemId: string): ActionDescriptor[] {
    const one = this.rows.get(itemId);
    if (!one) throw new Error('Unknown item');
    const value = this.valueOf(one);
    const { on } = switchState(one, value, this.keptOf(one.id));
    return this.offers(one).map((id, index) => ({
      id,
      title: id === 'undo' ? 'Put It Back' : on ? 'Turn Off' : 'Turn On',
      group: 'main',
      ...(index === 0 && { shortcut: '↵' }),
    }));
  }

  async run(run: ProcessRun, from: EndFrom): Promise<RunResult> {
    const one = this.rows.get(run.itemId);
    if (!one || !this.offers(one).includes(run.action)) {
      throw new Error('Not an action for this row');
    }
    // Changing the Mac is only ever by hand, from the panel, and asked
    // twice.
    if (!mayEndFrom(from)) return note(SWITCH_BY_HAND, true);
    if (this.busy.has(one.id)) return note('Changing it already…');
    const move: SwitchMove = run.action === 'undo' ? 'put-back' : 'turn';
    if (!this.confirm.ask(`${move}\n${run.itemId}`)) {
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: `Press ↵ again to ${this.verb(one, move)} ${one.title}${
          one.restart ? `, which restarts ${RESTARTED[one.restart]}` : ''
        }`,
      };
    }
    this.busy.add(one.id);
    try {
      return await this.change(one, move);
    } finally {
      this.busy.delete(one.id);
    }
  }

  private verb(one: HiddenSwitch, move: SwitchMove): string {
    if (move === 'put-back') return 'put back';
    const value = this.valueOf(one);
    return switchState(one, value, null).on ? 'turn off' : 'turn on';
  }

  /** Makes a change: what was there is kept first, and the change is read
   *  back to see that it held. */
  private async change(one: HiddenSwitch, move: SwitchMove): Promise<RunDone> {
    const now = await this.readOne(one);
    const kept = this.keptOf(one.id);
    // Changed meanwhile, by something else: what was asked may no longer
    // be what the person meant.
    const shown = this.valueOf(one);
    if (move === 'turn' && isOn(one, now) !== isOn(one, shown)) {
      this.refresh(one, now);
      return note(`${one.title} was changed meanwhile`, true);
    }
    const plan = planSwitch(one, now, kept, move);
    const args = plan && writeArgs(one, plan.write);
    if (!plan || !args) {
      this.refresh(one, now);
      return note(
        `${one.title} is set in another way, so it’s left as it is`,
        true,
      );
    }
    if (plan.keep) this.keep(one.id, plan.keep);
    let written = false;
    try {
      written = await this.deps.write(args);
    } catch (error) {
      console.error('[launcher] A hidden switch couldn’t be changed:', error);
    }
    const after = await this.readOne(one);
    if (!written || after === 'other' || !sameValue(after, plan.write)) {
      // Nothing changed: what was kept is as it was.
      if (after !== 'other' && now !== 'other' && sameValue(after, now)) {
        this.keep(one.id, kept);
      }
      this.refresh(one, after);
      return note(`${one.title} couldn’t be changed`, true);
    }
    if (!plan.keep) this.keep(one.id, null);
    if (one.restart) {
      try {
        await this.deps.restart(one.restart);
      } catch (error) {
        console.error('[launcher] A program couldn’t be restarted:', error);
      }
    }
    this.refresh(one, after);
    const said =
      move === 'put-back'
        ? `${one.title} is back as it was`
        : `${one.title} is ${switchState(one, after, null).on ? 'on' : 'off'}`;
    return note(one.after ? `${said}. ${one.after}` : said);
  }

  /** Shows a switch as it is now, in the list if it is still open. */
  private refresh(one: HiddenSwitch, value: ReadValue): void {
    const session = this.session;
    if (!session) return;
    session.values.set(one.id, value);
    this.deps.views.patch(session.viewId, {
      op: 'set-items',
      payload: this.sections(session),
    });
  }

  /** The panel has hidden: no row runs again. */
  clear(): void {
    this.opened += 1;
    this.rows.clear();
    this.session = null;
  }
}

const note = (toast: string, slow = false): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
  ...(slow && { slow: true }),
});
