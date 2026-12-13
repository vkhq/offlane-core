// SPDX-License-Identifier: GPL-3.0-or-later
// The Agenda in the launcher: a view of the week by day, and a Next Event
// row in main search. ↵ on an event with a call joins it; Record This
// Meeting opens the meeting recorder, which waits for the person to start.
// Joining never starts a recording.
//
// Rows are handed out under numbers of their own for one show of the
// panel, never under EventKit's ids, and a call link is checked against
// the table of known services again just before it is opened. Main search
// answers at once, so the Next Event row comes from the week read last;
// a week older than a minute is read again behind it, for the next
// search. Where Calendar isn't allowed, it is looked at again only now and
// then, so a launcher in use doesn't keep starting the helper for nothing.
//
// The rules and the words are pure, in shared/agenda/screens.ts. No
// Electron import: the Agenda, the views and the effects are passed in.
import { checkCallLink } from '../../../shared/agenda/callLinks';
import {
  ALLOW_CALENDAR_ID,
  agendaSections,
  eventRowId,
  NEXT_EVENT_ID,
  nextEventRow,
  type RowContext,
} from '../../../shared/agenda/screens';
import type { AgendaAccess, AgendaEvent } from '../../../shared/agenda/types';
import type {
  CheckedItem,
  CheckedRun,
} from '../../../shared/launcher/commands';
import { actionTitle } from '../../../shared/launcher/commands';
import type { Effect } from '../../../shared/launcher/effects';
import type {
  ActionDescriptor,
  ActionId,
  RunDone,
  RunResult,
  ScoredItem,
} from '../../../shared/launcher/types';
import type { Agenda, AgendaWeek } from '../../agenda/agenda';
import type { Views } from '../views';

/** Where macOS lists the apps that may use Calendar. */
export const CALENDAR_SETTINGS =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars';

/** How long a week read is used for main search before it is read again. */
export const ROWS_KEPT_MS = 60_000;
/** How long before Calendar is looked at again where it isn't allowed. */
export const NOT_ALLOWED_AGAIN_MS = 10 * 60_000;

export interface AgendaRowsDeps {
  agenda: Pick<Agenda, 'week' | 'allow'>;
  views: Pick<Views, 'push' | 'patch'>;
  /** Lists an effect for the screen to carry out. */
  fx: { add(...effects: Effect[]): void };
  now?: () => number;
  timeZone?: () => string;
  locale?: () => string;
  log?: (message: string) => void;
}

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** What can be done to an event's row now: Join where it has a call, and
 *  Record This Meeting, while it isn't over. */
export function eventActions(event: AgendaEvent, now: number): ActionId[] {
  if (event.allDay || event.declined || now >= event.end) return [];
  return event.call ? ['join-call', 'record-meeting'] : ['record-meeting'];
}

/** Join or Record This Meeting for an event, as effects. Join opens only
 *  a known service's https link, checked again as it is opened, and never
 *  records; Record This Meeting opens the recorder, which waits for the
 *  person to start it. */
export function runEvent(
  event: AgendaEvent,
  action: ActionId,
  fx: AgendaRowsDeps['fx'],
): RunDone {
  if (action === 'join-call') {
    const call = checkCallLink(event.call?.url);
    if (!call) throw new Error('That call can’t be joined from Offlane');
    fx.add({ kind: 'open', url: call.url });
    return { kind: 'done', hide: true };
  }
  if (action !== 'record-meeting') throw new Error('That isn’t offered');
  fx.add({ kind: 'openWindow', window: 'meeting' });
  return { kind: 'done', hide: true };
}

/** Asks macOS for Calendar, as the person asked; where they once said no,
 *  System Settings opens instead, and that is done. */
export async function allowCalendar(
  agenda: Pick<Agenda, 'allow'>,
  fx: AgendaRowsDeps['fx'],
): Promise<{ access: AgendaAccess; done: RunDone | null }> {
  const access = await agenda.allow();
  if (access !== 'denied') return { access, done: null };
  fx.add({ kind: 'open', url: CALENDAR_SETTINGS });
  return { access, done: { kind: 'done', hide: true } };
}

export class AgendaRows {
  /** The week read last, and when. */
  private week: { at: number; week: AgendaWeek } | null = null;
  /** A read under way, so two never overlap. */
  private reading: Promise<AgendaWeek | null> | null = null;
  /** The events behind the rows handed out since the panel last showed. */
  private readonly out = new Map<string, AgendaEvent>();
  /** Whether the row that asks for Calendar is out. */
  private allowOut = false;
  private count = 0;
  /** The view open, to show again once Calendar is allowed. */
  private viewId: string | null = null;

  constructor(private readonly deps: AgendaRowsDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private ctx(): RowContext {
    return {
      now: this.now(),
      timeZone: (this.deps.timeZone ?? localZone)(),
      locale: this.deps.locale?.(),
    };
  }

  /** Reads the week, at most one read at a time. Null where it failed. */
  private read(): Promise<AgendaWeek | null> {
    this.reading ??= this.deps.agenda
      .week()
      .then(
        (week) => {
          this.week = { at: this.now(), week };
          return week;
        },
        (error: unknown) => {
          this.deps.log?.(
            `The Agenda couldn’t be read: ${error instanceof Error ? error.name : 'unknown'}`,
          );
          return null;
        },
      )
      .finally(() => {
        this.reading = null;
      });
    return this.reading;
  }

  /** Whether the week kept is too old for main search. */
  private stale(): boolean {
    const kept = this.week;
    if (!kept) return true;
    const age = this.now() - kept.at;
    if (age < 0) return true;
    const most =
      kept.week.access === 'allowed' ? ROWS_KEPT_MS : NOT_ALLOWED_AGAIN_MS;
    return age >= most;
  }

  // ---- Main search

  /** The Next Event row for what is typed, from the week read last. A
   *  week too old is read again for the next search. */
  search(text: string): ScoredItem[] {
    if (this.stale()) void this.read();
    const week = this.week?.week;
    if (!week || week.access !== 'allowed') return [];
    const rows = nextEventRow(week.next, text, this.ctx());
    if (rows.length > 0 && week.next) this.out.set(NEXT_EVENT_ID, week.next);
    return rows;
  }

  // ---- The view

  /** Opens the Agenda: the week by day, the next event first. */
  async open(): Promise<RunResult> {
    const week = await this.read();
    const access: AgendaAccess = week?.access ?? 'unavailable';
    const pushed = this.deps.views.push({
      type: 'list',
      title: 'Agenda',
      searchPlaceholder: 'Search events…',
      sections: this.sections(access, week),
    });
    this.viewId = pushed.viewId;
    return pushed;
  }

  /** The view's rows, with each handed out under a number of its own. */
  private sections(access: AgendaAccess, week: AgendaWeek | null) {
    const ids = new Map<AgendaEvent, string>();
    const sections = agendaSections({
      access,
      events: week?.events ?? [],
      next: week?.next ?? null,
      idOf: (event) => {
        let id = ids.get(event);
        if (!id) {
          this.count += 1;
          id = eventRowId(this.count);
          ids.set(event, id);
          this.out.set(id, event);
        }
        return id;
      },
      ctx: this.ctx(),
    });
    if (week?.next) this.out.set(NEXT_EVENT_ID, week.next);
    this.allowOut = access !== 'allowed';
    return sections;
  }

  // ---- What the page asks

  /** Whether a row is one main has out now. */
  has(itemId: string): boolean {
    if (itemId === ALLOW_CALENDAR_ID) return this.allowOut;
    return this.out.has(itemId);
  }

  /** What can be done to a row now, as the ⌘K panel lists them: ↵ the
   *  first, ⌘↵ the second. */
  actions(item: Extract<CheckedItem, { kind: 'agenda' }>): ActionDescriptor[] {
    const own = this.own(item.itemId);
    return own.map((id, place) => ({
      id,
      title: actionTitle(id, 'agenda', item.itemId),
      group: 'main',
      ...(place === 0 && { shortcut: '↵' }),
      ...(place === 1 && { shortcut: '⌘↵' }),
    }));
  }

  /** The actions a row has now. */
  private own(itemId: string): ActionId[] {
    if (itemId === ALLOW_CALENDAR_ID) {
      return this.allowOut ? ['allow-calendar'] : [];
    }
    const event = this.out.get(itemId);
    return event ? eventActions(event, this.now()) : [];
  }

  /** Does what the page asked to one of the Agenda's rows. */
  async run(run: Extract<CheckedRun, { kind: 'agenda' }>): Promise<RunDone> {
    if (!this.own(run.itemId).includes(run.action)) {
      throw new Error('That isn’t offered');
    }
    if (run.action === 'allow-calendar') return this.allow();
    const event = this.out.get(run.itemId);
    if (!event) throw new Error('That event isn’t listed now');
    return runEvent(event, run.action, this.deps.fx);
  }

  /** Asks macOS to let Offlane read the calendars, as the person asked;
   *  where they once said no, System Settings opens instead. */
  private async allow(): Promise<RunDone> {
    const asked = await allowCalendar(this.deps.agenda, this.deps.fx);
    if (asked.done) return asked.done;
    const { access } = asked;
    this.week = null;
    const week = await this.read();
    if (this.viewId) {
      this.deps.views.patch(this.viewId, {
        op: 'set-items',
        payload: this.sections(week?.access ?? access, week),
      });
    }
    return {
      kind: 'done',
      hide: false,
      ...(access === 'allowed'
        ? { toast: 'Calendar allowed' }
        : { refused: 'Calendar wasn’t allowed' }),
    };
  }

  /** The panel has hidden: the rows handed out are no longer good. */
  clear(): void {
    this.out.clear();
    this.allowOut = false;
    this.viewId = null;
  }
}
