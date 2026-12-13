// SPDX-License-Identifier: GPL-3.0-or-later
// Quick Add as methods: what a typed line would become, adding it as a
// reminder, an event or a note, taking it back, and what Reminders allows.
// Every one needs `launcher`, which only Offlane's own app holds and no
// grant ever may: these are the person's reminders, calendars and notes.
// `quickAdd.add` asks macOS for Reminders the first time it makes a
// reminder, and `reminders.allow` asks as the person asks for it; nothing
// else asks. Every argument is untrusted and checked here for its shape.
// No Electron import.
import {
  isQuickAddChoice,
  MAX_QUICK_ADD,
  type QuickAddChoice,
} from '../../shared/agenda/quickAdd';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import { checkAttachment, type QuickAdd } from '../agenda/quickAdd';

export type QuickAddMethodsDeps = {
  quickAdd: Pick<
    QuickAdd,
    'preview' | 'add' | 'undo' | 'access' | 'allow' | 'reminderLists'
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

/** A typed line. */
function line(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_QUICK_ADD) {
    throw new Error('Invalid request');
  }
  return value;
}

/** What it is to become; left out, what is guessed. */
function choice(value: unknown): QuickAddChoice {
  if (value === undefined) return 'auto';
  if (!isQuickAddChoice(value)) throw new Error('Invalid request');
  return value;
}

const TOKEN = /^[0-9a-f]{32}$/;

export function quickAddMethods(
  deps: QuickAddMethodsDeps,
): Method<unknown, unknown>[] {
  const { quickAdd } = deps;
  const methods = [
    // What a line would become, as it is typed. Nothing is added, and
    // macOS is never asked.
    defineMethod({
      name: 'quickAdd.read',
      scope: 'launcher',
      params: (raw) => {
        const given = fields(raw, ['text', 'kind']);
        return { text: line(given.text), kind: choice(given.kind) };
      },
      run: async (ctx, { text, kind }) => {
        const preview = await quickAdd.preview(text, kind, ctx.signal);
        return {
          reading: preview.reading,
          kind: preview.kind,
          access: preview.access,
          list: preview.list,
          problem: preview.problem,
        };
      },
    }),
    // Adds what a line describes, with text and a link attached where
    // given. A first reminder asks macOS for Reminders.
    defineMethod({
      name: 'quickAdd.add',
      scope: 'launcher',
      params: (raw) => {
        const given = fields(raw, ['text', 'kind', 'attach']);
        const attach = checkAttachment(given.attach);
        if (!attach) throw new Error('Invalid request');
        return { text: line(given.text), kind: choice(given.kind), attach };
      },
      run: async (ctx, { text, kind, attach }) => ({
        added: await quickAdd.add(text, kind, attach, ctx.signal),
      }),
    }),
    // Takes back what `quickAdd.add` added, by the token it answered with.
    defineMethod({
      name: 'quickAdd.undo',
      scope: 'launcher',
      params: (raw) => {
        const { token } = fields(raw, ['token']);
        if (typeof token !== 'string' || !TOKEN.test(token)) {
          throw new Error('Invalid request');
        }
        return { token };
      },
      run: async (ctx, { token }) => ({
        undone: await quickAdd.undo(token, ctx.signal),
      }),
    }),
    // What Reminders allows now. Never asks.
    defineMethod({
      name: 'reminders.access',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async (ctx) => ({ access: await quickAdd.access(ctx.signal) }),
    }),
    // Asks macOS to let Offlane use the person's reminders: the person is
    // asked if they never were. Sent only as the person asks for it.
    defineMethod({
      name: 'reminders.allow',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async (ctx) => ({ access: await quickAdd.allow(ctx.signal) }),
    }),
    // The person's lists, and the one new reminders go to. Never asks.
    defineMethod({
      name: 'reminders.lists',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: (ctx) => quickAdd.reminderLists(ctx.signal),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

export function addQuickAddMethods(
  registry: Registry,
  deps: QuickAddMethodsDeps,
): void {
  for (const method of quickAddMethods(deps)) registry.add(method);
}
