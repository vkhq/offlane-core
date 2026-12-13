// SPDX-License-Identifier: GPL-3.0-or-later
// Today in the launcher: its rows, what they say and their ids. In the
// evening, what got done first; then the day's events, the reminders due
// or late, the free time left and the focus under way. Where Calendar or
// Reminders can't be read, a row says so, and offers to ask where macOS
// still can. The service does the work (see src/launcher/features/
// today.ts).
//
// Pure: no Electron, Node or React here.
import type { LauncherItem } from '../launcher/types';
import type { ViewSection } from '../launcher/views';
import type { RemindersAccess } from './reminders';
import { accessItem, eventItem, type RowContext } from './screens';
import type { FocusSpent, FreeGap, TodayReminder } from './today';
import { gapUnderWay, spentWords } from './today';
import { dayWords, timeWords } from './quickAdd';
import type { AgendaAccess, AgendaEvent } from './types';
import { DAY, wallTime } from '../launcher/clock';
import { wallOfDay } from './types';

/** The command that opens Today, which can have a hotkey of its own. */
export const TODAY_COMMAND = {
  id: 'command:today',
  title: 'Today',
  keywords: [
    'day',
    'agenda',
    'reminders',
    'due',
    'free time',
    'plan my day',
    'what got done',
  ],
} as const;

/** The row that asks for Reminders, where it isn't allowed. */
export const ALLOW_REMINDERS_ID = 'agenda:allow-reminders';

/** Row ids, handed out for one show: a reminder's, a free time's, an
 *  event's, and a line's. */
export const reminderRowId = (n: number) => `agenda:r${String(n)}`;
export const gapRowId = (n: number) => `agenda:g${String(n)}`;
export const dayEventRowId = (n: number) => `agenda:d${String(n)}`;
const lineRowId = (n: number) => `agenda:w${String(n)}`;

/** What Today shows. */
export interface TodayShown {
  calendar: AgendaAccess;
  reminders: RemindersAccess;
  events: readonly AgendaEvent[];
  due: readonly TodayReminder[];
  gaps: readonly FreeGap[];
  focus: {
    running: { goal: string; endsAt: number } | null;
    spent: readonly FocusSpent[];
  };
  evening: readonly string[] | null;
  ids: {
    event: (event: AgendaEvent) => string;
    reminder: (reminder: TodayReminder) => string;
    gap: (gap: FreeGap) => string;
  };
  ctx: RowContext;
}

/** What a reminder's row says of when it is due. */
function dueText(reminder: TodayReminder, ctx: RowContext): string {
  const { due } = reminder;
  if (due.kind === 'timed') {
    const time = timeWords(due.at, ctx.timeZone, ctx.locale);
    const today = Math.floor(wallTime(ctx.now, ctx.timeZone) / DAY);
    const day = Math.floor(wallTime(due.at, ctx.timeZone) / DAY);
    if (day === today) return reminder.late ? `Late · ${time}` : `Due ${time}`;
    return `Late · ${dayWords(day * DAY, today * DAY)} ${time}`;
  }
  const today = Math.floor(wallTime(ctx.now, ctx.timeZone) / DAY) * DAY;
  return reminder.late
    ? `Late · ${dayWords(wallOfDay(due.day), today)}`
    : 'Due Today';
}

/** The row that says Reminders can't be read, and asks where it can. */
export function remindersAccessItem(access: RemindersAccess): LauncherItem {
  const words: Record<RemindersAccess, [string, string]> = {
    allowed: ['', ''],
    'not-asked': [
      'Allow Reminders',
      'Offlane shows your reminders only once you allow it',
    ],
    denied: [
      'Reminders Not Allowed',
      'Allow Offlane in System Settings › Privacy & Security › Reminders',
    ],
    restricted: [
      'Reminders Not Available',
      'This Mac’s settings keep Offlane from your reminders',
    ],
    unavailable: [
      'Reminders Not Available',
      'Reminders can’t be used on this Mac',
    ],
  };
  const [title, subtitle] = words[access];
  const asks = access === 'not-asked' || access === 'denied';
  return {
    id: ALLOW_REMINDERS_ID,
    source: 'agenda',
    title,
    subtitle,
    actions: asks ? ['allow-reminders'] : [],
  };
}

/** A line of the evening, or of the focus, as a row that does nothing. */
const lineItem = (
  id: string,
  title: string,
  subtitle?: string,
): LauncherItem => ({
  id,
  source: 'agenda',
  title,
  ...(subtitle && { subtitle }),
  actions: [],
});

/** Today's rows. */
export function todaySections(shown: TodayShown): ViewSection[] {
  const { ctx } = shown;
  const sections: ViewSection[] = [];
  let lines = 0;
  if (shown.evening) {
    sections.push({
      title: 'What Got Done',
      items: shown.evening.map((line) =>
        lineItem(lineRowId((lines += 1)), line),
      ),
    });
  }
  if (shown.focus.running) {
    const { goal, endsAt } = shown.focus.running;
    sections.push({
      title: 'Focus',
      items: [
        lineItem(
          lineRowId((lines += 1)),
          goal,
          `Work session until ${timeWords(endsAt, ctx.timeZone, ctx.locale)}`,
        ),
      ],
    });
  }
  const events =
    shown.calendar === 'allowed'
      ? shown.events.map((event) =>
          eventItem(event, shown.ids.event(event), ctx),
        )
      : [accessItem(shown.calendar)];
  if (events.length > 0) sections.push({ title: 'Events', items: events });
  const reminders =
    shown.reminders === 'allowed'
      ? shown.due.map(
          (reminder): LauncherItem => ({
            id: shown.ids.reminder(reminder),
            source: 'agenda',
            title: reminder.title,
            subtitle: dueText(reminder, ctx),
            ...(reminder.late && { label: 'Late' }),
            enter: 'Tick Off',
            actions: ['tick-off', 'move-to-tomorrow', 'focus-on-this'],
          }),
        )
      : [remindersAccessItem(shown.reminders)];
  if (reminders.length > 0) {
    sections.push({ title: 'Reminders', items: reminders });
  }
  if (shown.calendar === 'allowed' && shown.gaps.length > 0) {
    sections.push({
      title: 'Free Time',
      items: shown.gaps.map((gap): LauncherItem => {
        const now = gapUnderWay(gap, ctx.now);
        const from = timeWords(gap.start, ctx.timeZone, ctx.locale);
        const to = timeWords(gap.end, ctx.timeZone, ctx.locale);
        return {
          id: shown.ids.gap(gap),
          source: 'agenda',
          title: now ? `Free Now until ${to}` : `Free ${from}–${to}`,
          subtitle: spentWords(gap.end - Math.max(gap.start, ctx.now)),
          ...(now && { enter: 'Focus on This' }),
          actions: now ? ['focus-on-this'] : [],
        };
      }),
    });
  }
  if (sections.length === 0) {
    sections.push({
      items: [
        lineItem(
          lineRowId((lines += 1)),
          'Nothing Planned Today',
          'No events, and no reminders due',
        ),
      ],
    });
  }
  return sections;
}
