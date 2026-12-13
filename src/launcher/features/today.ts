// SPDX-License-Identifier: GPL-3.0-or-later
// Today in the launcher: a view of the day. ↵ on a reminder ticks it off;
// Move to Tomorrow and Focus on This are in its actions. ↵ on free time
// under way starts a Work Session until it ends. Events join and record as
// they do in the Agenda. Calendar and Reminders are each asked for only
// from the row that says they can't be read.
//
// Rows are handed out under numbers of their own for one show of the
// panel, never under EventKit's ids. The core's Today (src/agenda/today.ts)
// reads the day and makes each change; the rows are pure, in
// shared/agenda/todayRows.ts. No Electron import.
import { ALLOW_CALENDAR_ID } from '../../../shared/agenda/screens';
import type { FreeGap, TodayReminder } from '../../../shared/agenda/today';
import { gapUnderWay } from '../../../shared/agenda/today';
import {
  ALLOW_REMINDERS_ID,
  dayEventRowId,
  gapRowId,
  reminderRowId,
  todaySections,
} from '../../../shared/agenda/todayRows';
import type { AgendaEvent } from '../../../shared/agenda/types';
import type {
  CheckedItem,
  CheckedRun,
} from '../../../shared/launcher/commands';
import { actionTitle } from '../../../shared/launcher/commands';
import type {
  ActionDescriptor,
  ActionId,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { ViewSection } from '../../../shared/launcher/views';
import type { Agenda } from '../../agenda/agenda';
import { type Today, type TodayDay, TodayError } from '../../agenda/today';
import type { Views } from '../views';
import {
  type AgendaRows,
  type AgendaRowsDeps,
  allowCalendar,
  eventActions,
  runEvent,
} from './agenda';

/** Where macOS lists the apps that may use Reminders. */
export const REMINDERS_SETTINGS =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Reminders';

export interface TodayRowsDeps {
  today: Pick<
    Today,
    'day' | 'allowReminders' | 'tick' | 'moveToTomorrow' | 'focus'
  >;
  agenda: Pick<Agenda, 'allow'>;
  views: Pick<Views, 'push' | 'patch'>;
  fx: AgendaRowsDeps['fx'];
  now?: () => number;
  timeZone?: () => string;
  locale?: () => string;
}

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** What a row handed out stands for. */
type Row =
  | { kind: 'event'; event: AgendaEvent }
  | { kind: 'reminder'; reminder: TodayReminder }
  | { kind: 'gap'; gap: FreeGap }
  | { kind: 'allow-calendar' }
  | { kind: 'allow-reminders' };

export class TodayRows {
  private readonly out = new Map<string, Row>();
  private count = 0;
  private viewId: string | null = null;

  constructor(private readonly deps: TodayRowsDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private ctx() {
    return {
      now: this.now(),
      timeZone: (this.deps.timeZone ?? localZone)(),
      locale: this.deps.locale?.(),
    };
  }

  /** Opens Today. */
  async open(): Promise<RunResult> {
    const sections = await this.read();
    const pushed = this.deps.views.push({
      type: 'list',
      title: 'Today',
      searchPlaceholder: 'Search today…',
      sections,
    });
    this.viewId = pushed.viewId;
    return pushed;
  }

  /** Reads the day, and hands its rows out afresh. */
  private async read(): Promise<ViewSection[]> {
    const day: TodayDay = await this.deps.today.day();
    this.out.clear();
    const next = <T>(
      make: (n: number) => string,
      row: Row,
      keyed: Map<T, string>,
      key: T,
    ) => {
      let id = keyed.get(key);
      if (!id) {
        this.count += 1;
        id = make(this.count);
        keyed.set(key, id);
        this.out.set(id, row);
      }
      return id;
    };
    const events = new Map<AgendaEvent, string>();
    const reminders = new Map<TodayReminder, string>();
    const gaps = new Map<FreeGap, string>();
    if (day.calendar !== 'allowed') {
      this.out.set(ALLOW_CALENDAR_ID, { kind: 'allow-calendar' });
    }
    if (day.reminders !== 'allowed') {
      this.out.set(ALLOW_REMINDERS_ID, { kind: 'allow-reminders' });
    }
    return todaySections({
      ...day,
      ids: {
        event: (event) =>
          next(dayEventRowId, { kind: 'event', event }, events, event),
        reminder: (reminder) =>
          next(
            reminderRowId,
            { kind: 'reminder', reminder },
            reminders,
            reminder,
          ),
        gap: (gap) => next(gapRowId, { kind: 'gap', gap }, gaps, gap),
      },
      ctx: this.ctx(),
    });
  }

  /** Shows the day again, as it is now, in the view open. */
  private async show(): Promise<void> {
    if (!this.viewId) return;
    const viewId = this.viewId;
    const sections = await this.read();
    if (this.viewId === viewId) {
      this.deps.views.patch(viewId, { op: 'set-items', payload: sections });
    }
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return this.out.has(itemId);
  }

  private own(itemId: string): ActionId[] {
    const row = this.out.get(itemId);
    if (!row) return [];
    switch (row.kind) {
      case 'event':
        return eventActions(row.event, this.now());
      case 'reminder':
        return ['tick-off', 'move-to-tomorrow', 'focus-on-this'];
      case 'gap':
        return gapUnderWay(row.gap, this.now()) ? ['focus-on-this'] : [];
      case 'allow-calendar':
        return ['allow-calendar'];
      case 'allow-reminders':
        return ['allow-reminders'];
    }
  }

  actions(item: Extract<CheckedItem, { kind: 'agenda' }>): ActionDescriptor[] {
    return this.own(item.itemId).map((id, place) => ({
      id,
      title: actionTitle(id, 'agenda', item.itemId),
      group: 'main',
      ...(place === 0 && { shortcut: '↵' }),
      ...(place === 1 && { shortcut: '⌘↵' }),
    }));
  }

  async run(run: Extract<CheckedRun, { kind: 'agenda' }>): Promise<RunDone> {
    if (!this.own(run.itemId).includes(run.action)) {
      throw new Error('That isn’t offered');
    }
    const row = this.out.get(run.itemId)!;
    try {
      return await this.act(row, run.action);
    } catch (error) {
      // Said in its own words; the face shows them.
      if (error instanceof TodayError) {
        return { kind: 'done', hide: false, refused: error.message };
      }
      throw error;
    }
  }

  private async act(row: Row, action: ActionId): Promise<RunDone> {
    const done = (toast: string): RunDone => ({
      kind: 'done',
      hide: false,
      toast,
    });
    switch (row.kind) {
      case 'event':
        return runEvent(row.event, action, this.deps.fx);
      case 'allow-calendar': {
        const asked = await allowCalendar(this.deps.agenda, this.deps.fx);
        if (asked.done) return asked.done;
        await this.show();
        return asked.access === 'allowed'
          ? done('Calendar allowed')
          : { kind: 'done', hide: false, refused: 'Calendar wasn’t allowed' };
      }
      case 'allow-reminders': {
        const access = await this.deps.today.allowReminders();
        if (access === 'denied') {
          this.deps.fx.add({ kind: 'open', url: REMINDERS_SETTINGS });
          return { kind: 'done', hide: true };
        }
        await this.show();
        return access === 'allowed'
          ? done('Reminders allowed')
          : { kind: 'done', hide: false, refused: 'Reminders wasn’t allowed' };
      }
      case 'gap':
        return done(this.deps.today.focus({ gapStart: row.gap.start }));
      case 'reminder': {
        const { id } = row.reminder;
        if (action === 'focus-on-this') {
          return done(this.deps.today.focus({ reminder: id }));
        }
        if (action === 'move-to-tomorrow') {
          await this.deps.today.moveToTomorrow(id);
          await this.show();
          return done('Moved to tomorrow');
        }
        await this.deps.today.tick(id, true);
        await this.show();
        return done('Ticked off');
      }
    }
  }

  /** The panel has hidden: the rows handed out are no longer good. */
  clear(): void {
    this.out.clear();
    this.viewId = null;
  }
}

/** The Agenda's rows and Today's as one, for the actions that run them:
 *  each row is asked of whichever handed it out. */
export function agendaAndToday(
  agenda: AgendaRows | undefined,
  today: TodayRows | undefined,
): Pick<AgendaRows, 'open' | 'has' | 'actions' | 'run'> | undefined {
  if (!agenda) return undefined;
  const owner = (itemId: string) => (today?.has(itemId) ? today : agenda);
  return {
    open: () => agenda.open(),
    has: (itemId) => agenda.has(itemId) || (today?.has(itemId) ?? false),
    actions: (item) => owner(item.itemId).actions(item),
    run: (run) => owner(run.itemId).run(run),
  };
}
