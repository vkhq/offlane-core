// SPDX-License-Identifier: GPL-3.0-or-later
// Today as methods: the day, asking for Reminders, ticking a reminder off
// or back on, moving one to tomorrow, and Focus on This. Every one needs
// `launcher`, which only Offlane's own app holds and no grant ever may:
// these are the person's calendars and reminders. `today.allowReminders`
// is the one call that makes macOS ask the person, and a face sends it
// only as the person asks for it.
//
// Every argument is untrusted and checked here: a call with a field it
// doesn't take is refused, and so is a reminder Today didn't list, a
// reminder ticked back on that wasn't ticked off here, and a free time that
// isn't under way. No Electron import.
import { checkCalendarId } from '../../shared/agenda/checks';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { Today } from '../agenda/today';

export type TodayMethodsDeps = {
  today: Pick<
    Today,
    'day' | 'allowReminders' | 'tick' | 'moveToTomorrow' | 'focus'
  >;
};

/** A params object's fields; anything else is refused, so a caller can't
 *  hide data in a call. */
function fields(raw: unknown, names: readonly string[]) {
  const given = raw ?? {};
  if (typeof given !== 'object' || Array.isArray(given)) {
    throw new Error('Invalid request');
  }
  if (Object.keys(given).some((key) => !names.includes(key))) {
    throw new Error('Invalid request');
  }
  return given as Record<string, unknown>;
}

/** A reminder's id, as EventKit gave it. */
function reminderId(value: unknown): string {
  const id = checkCalendarId(value);
  if (id === null) throw new Error('Invalid request');
  return id;
}

export function todayMethods(
  deps: TodayMethodsDeps,
): Method<unknown, unknown>[] {
  const { today } = deps;
  const methods = [
    // The day: its events, the reminders due or late, the free time, the
    // focus kept and, in the evening, what got done. Asks nothing. Takes
    // no params.
    defineMethod({
      name: 'today.day',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: (ctx) => today.day(ctx.signal),
    }),
    // Asks macOS to let Offlane use the person's reminders: the person is
    // asked if they never were. Sent only as the person asks for it. Takes
    // no params.
    defineMethod({
      name: 'today.allowReminders',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async (ctx) => ({ access: await today.allowReminders(ctx.signal) }),
    }),
    // Ticks a reminder Today listed off, or with `done` false, back on one
    // ticked off here. Refuses any other reminder.
    defineMethod({
      name: 'today.tick',
      scope: 'launcher',
      params: (raw) => {
        const { id, done } = fields(raw, ['id', 'done']);
        if (done !== undefined && typeof done !== 'boolean') {
          throw new Error('Invalid request');
        }
        return { id: reminderId(id), done: done ?? true };
      },
      run: async (ctx, { id, done }) => {
        await today.tick(id, done, ctx.signal);
        return { done };
      },
    }),
    // Moves a reminder Today listed to tomorrow, at the same time of day
    // where it has one. Refuses any other reminder.
    defineMethod({
      name: 'today.moveToTomorrow',
      scope: 'launcher',
      params: (raw) => ({ id: reminderId(fields(raw, ['id']).id) }),
      run: async (ctx, { id }) => {
        await today.moveToTomorrow(id, ctx.signal);
        return { moved: true };
      },
    }),
    // Focus on This: a Work Session for a reminder Today listed, or for
    // the free time under way. Takes exactly one of `reminder` and
    // `gapStart`; refused while a session runs.
    defineMethod({
      name: 'today.focus',
      scope: 'launcher',
      params: (raw): { reminder?: string; gapStart?: number } => {
        const { reminder, gapStart } = fields(raw, ['reminder', 'gapStart']);
        if ((reminder === undefined) === (gapStart === undefined)) {
          throw new Error('Invalid request');
        }
        if (reminder !== undefined) return { reminder: reminderId(reminder) };
        if (!Number.isSafeInteger(gapStart) || (gapStart as number) < 0) {
          throw new Error('Invalid request');
        }
        return { gapStart: gapStart as number };
      },
      run: (_ctx, { reminder, gapStart }) => ({
        started: today.focus(
          reminder !== undefined
            ? { reminder }
            : { gapStart: gapStart ?? Number.NaN },
        ),
      }),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

export function addTodayMethods(
  registry: Registry,
  deps: TodayMethodsDeps,
): void {
  for (const method of todayMethods(deps)) registry.add(method);
}
