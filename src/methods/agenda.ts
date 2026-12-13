// SPDX-License-Identifier: GPL-3.0-or-later
// The Agenda as methods: what Calendar allows, asking for it, the
// calendars to read, the week ahead, and an event read from or added by a
// typed sentence. Every one needs `launcher`, which only Offlane's own app
// holds and no grant ever may: these are the person's calendars.
// `agenda.allow` is the one call that makes macOS ask the person, and a
// face sends it only as the person asks for it. Every argument is
// untrusted and checked here for its shape. No Electron import.
import { checkCalendarId } from '../../shared/agenda/checks';
import { AGENDA_LIMITS } from '../../shared/agenda/types';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { Agenda } from '../agenda/agenda';

export type AgendaMethodsDeps = {
  agenda: Pick<
    Agenda,
    'access' | 'allow' | 'calendars' | 'choose' | 'week' | 'read' | 'add'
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

/** A sentence typed for an event. */
function sentence(value: unknown): string {
  if (typeof value !== 'string' || value.length > AGENDA_LIMITS.sentence) {
    throw new Error('Invalid request');
  }
  return value;
}

export function agendaMethods(
  deps: AgendaMethodsDeps,
): Method<unknown, unknown>[] {
  const { agenda } = deps;
  const methods = [
    // What Calendar allows now. Never asks.
    defineMethod({
      name: 'agenda.access',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async (ctx) => ({ access: await agenda.access(ctx.signal) }),
    }),
    // Asks macOS to let Offlane use the person's calendars: the person is
    // asked if they never were. Sent only as the person asks for it.
    defineMethod({
      name: 'agenda.allow',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async (ctx) => ({ access: await agenda.allow(ctx.signal) }),
    }),
    // The person's calendars, and which of them the Agenda reads.
    defineMethod({
      name: 'agenda.calendars',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: (ctx) => agenda.calendars(ctx.signal),
    }),
    // Chooses the calendars the Agenda reads, by id; null for every one.
    defineMethod({
      name: 'agenda.choose',
      scope: 'launcher',
      params: (raw) => {
        const { calendars } = fields(raw, ['calendars']);
        if (calendars === undefined) throw new Error('Invalid request');
        return { calendars };
      },
      run: async (_ctx, { calendars }) => ({
        chosen: await agenda.choose(calendars),
      }),
    }),
    // The week ahead from the start of today, and the next event.
    defineMethod({
      name: 'agenda.week',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: (ctx) => agenda.week(ctx.signal),
    }),
    // The event a typed sentence describes, as it is typed; nothing is
    // added, and the helper isn't asked.
    defineMethod({
      name: 'agenda.read',
      scope: 'launcher',
      params: (raw) => {
        const { text } = fields(raw, ['text']);
        return { text: sentence(text) };
      },
      run: (_ctx, { text }) => ({ draft: agenda.read(text) }),
    }),
    // Adds the event a typed sentence describes, to the calendar with this
    // id, or to the one macOS adds new events to.
    defineMethod({
      name: 'agenda.add',
      scope: 'launcher',
      params: (raw) => {
        const { text, calendar } = fields(raw, ['text', 'calendar']);
        let id: string | null = null;
        if (calendar !== undefined && calendar !== null) {
          id = checkCalendarId(calendar);
          if (id === null) throw new Error('Invalid request');
        }
        return { text: sentence(text), calendar: id };
      },
      run: async (ctx, { text, calendar }) => {
        const added = await agenda.add(text, calendar, ctx.signal);
        return { event: added };
      },
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

export function addAgendaMethods(
  registry: Registry,
  deps: AgendaMethodsDeps,
): void {
  for (const method of agendaMethods(deps)) registry.add(method);
}
