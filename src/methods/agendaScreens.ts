// SPDX-License-Identifier: GPL-3.0-or-later
// The Agenda's screens as methods: the next event with its countdown and
// the menu bar line, Join and Record This Meeting as effects for a face to
// carry out, and the choices for the notification before an event.
//
// `agenda.next`, `agenda.join` and `agenda.record` need `launcher`, which
// only Offlane's own app holds and no grant ever may: these are the
// person's calendars. The choices need `settings`, which no grant holds
// either. Every argument is untrusted and checked here: a call with a
// field it doesn't take is refused. Join is refused for an event not in
// the week, or one whose link isn't a known service's https link; it never
// starts a recording. Record This Meeting only opens the recorder, which
// waits for the person. No Electron import.
import { checkCallLink } from '../../shared/agenda/callLinks';
import {
  checkAlertChange,
  countdownWords,
  menuBarLine,
} from '../../shared/agenda/screens';
import { AGENDA_LIMITS } from '../../shared/agenda/types';
import type { Effect } from '../../shared/launcher/effects';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { Agenda } from '../agenda/agenda';
import type { EventAlerts } from '../agenda/alerts';

export type AgendaScreenMethodsDeps = {
  agenda: Pick<Agenda, 'week'>;
  alerts: Pick<EventAlerts, 'state' | 'set'>;
  now?: () => number;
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

/** An event's id as the Agenda hands it out: EventKit's id, "@", and when
 *  it starts. */
function eventId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > AGENDA_LIMITS.id + 20 ||
    !/@\d{1,16}$/.test(value)
  ) {
    throw new Error('Invalid request');
  }
  return value;
}

export function agendaScreenMethods(
  deps: AgendaScreenMethodsDeps,
): Method<unknown, unknown>[] {
  const { agenda, alerts } = deps;
  const now = () => (deps.now ?? Date.now)();
  const methods = [
    // The next event, how long until it starts, and the menu bar line
    // where the person turned it on. Takes no params.
    defineMethod({
      name: 'agenda.next',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async (ctx) => {
        const week = await agenda.week(ctx.signal);
        const { settings } = await alerts.state();
        const at = now();
        return {
          access: week.access,
          event: week.next,
          countdown: week.next ? countdownWords(week.next, at) : null,
          menuBar: settings.menuBar ? menuBarLine(week.next, at) : null,
        };
      },
    }),
    // Join: the effect that opens an event's call, by the event's id.
    // Refused for an event not in the week, and for one with no known
    // call. Never records.
    defineMethod({
      name: 'agenda.join',
      scope: 'launcher',
      params: (raw) => ({ id: eventId(fields(raw, ['id']).id) }),
      run: async (ctx, { id }) => {
        const week = await agenda.week(ctx.signal);
        const event = week.events.find((one) => one.id === id);
        const call = checkCallLink(event?.call?.url);
        if (!event || !call) throw new Error('That call can’t be joined');
        const effects: Effect[] = [{ kind: 'open', url: call.url }];
        return { effects };
      },
    }),
    // Record This Meeting: the effect that opens the meeting recorder,
    // which records only once the person starts it. Takes no params.
    defineMethod({
      name: 'agenda.record',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: () => {
        const effects: Effect[] = [{ kind: 'openWindow', window: 'meeting' }];
        return { effects };
      },
    }),
    // The notification before an event and the menu bar line: what the
    // person chose. Takes no params.
    defineMethod({
      name: 'agenda.alerts',
      scope: 'settings',
      params: (raw) => fields(raw, []),
      run: () => alerts.state(),
    }),
    // Turns either on or off, or changes how many minutes before. Refuses
    // anything but `on`, `minutes` (1, 2, 5, 10 or 15) and `menuBar`.
    defineMethod({
      name: 'agenda.setAlerts',
      scope: 'settings',
      params: (raw) => {
        const change = checkAlertChange(raw);
        if (!change) throw new Error('Invalid request');
        return change;
      },
      run: (_ctx, change) => alerts.set(change),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

export function addAgendaScreenMethods(
  registry: Registry,
  deps: AgendaScreenMethodsDeps,
): void {
  for (const method of agendaScreenMethods(deps)) registry.add(method);
}
