// SPDX-License-Identifier: GPL-3.0-or-later
// Quick Add: one typed line made into a reminder in Apple's Reminders, an
// event in Calendar (through the Agenda), or a page in Pad. What a line
// says is read in shared/agenda/quickAdd.ts; this adds it, and takes it
// back again on Undo.
//
// Reminders access is never asked for by itself: the first reminder the
// person makes is what asks, and nothing is read before then. Once it is
// refused, Quick Add says so, and still makes events and notes.
//
// Undo takes back only what Quick Add added in this run of the core, by a
// random token it handed out, never by an id a caller names: nothing else
// in Reminders, Calendar or Pad can be removed through it. A note goes to
// Pad's bin, where it can still be put back. No Electron import: the
// helper, Pad and the clock are passed in, so tests run it with fakes.
import { randomBytes } from 'node:crypto';

import {
  findList,
  kindOf,
  type QuickAddChoice,
  type QuickAddKind,
  type QuickAddReading,
  readQuickAdd,
} from '../../shared/agenda/quickAdd';
import {
  checkReminderLink,
  type ReminderList,
  type RemindersAccess,
  REMINDER_LIMITS,
  type ReminderAccess,
} from '../../shared/agenda/reminders';
import { cleanText } from '../../shared/agenda/events';
import type {
  HelperRequests,
  HelperResults,
} from '../../shared/helper/protocol';
import { UNDO_KEY_MS } from '../../shared/launcher/undo';
import { HelperError, type HelperRun } from '../helper/run';
import type { Agenda } from './agenda';

/** What Quick Add asks of the Mac helper. */
export interface RemindersHelper {
  /** What Reminders allows; macOS asks the person first where `ask`. */
  access(ask: boolean, signal?: AbortSignal): Promise<ReminderAccess>;
  lists(signal?: AbortSignal): Promise<HelperResults['reminder-lists']>;
  add(
    request: HelperRequests['reminder-add'],
    signal?: AbortSignal,
  ): Promise<HelperResults['reminder-add']>;
  /** Whether each was there to take back. */
  remove(id: string, signal?: AbortSignal): Promise<boolean>;
  removeEvent(id: string, signal?: AbortSignal): Promise<boolean>;
}

/** The helper's reminder commands, through `run`. */
export function helperReminders(run: HelperRun): RemindersHelper {
  return {
    access: async (ask, signal) =>
      (await run('reminder-access', { ask }, { signal })).access,
    lists: (signal) => run('reminder-lists', {}, { signal }),
    add: (request, signal) => run('reminder-add', request, { signal }),
    remove: async (id, signal) =>
      (await run('reminder-remove', { id }, { signal })).removed,
    removeEvent: async (id, signal) =>
      (await run('calendar-remove', { id }, { signal })).removed,
  };
}

/** Where notes go: Pad's pages. */
export interface QuickAddNotes {
  create(input: { text: string; title: string }): Promise<{ id: string }>;
  /** Moves a page to Pad's bin. */
  remove(id: string): Promise<unknown>;
}

/** Why Quick Add couldn't do what it was asked, in words for the person. */
export const QUICK_ADD_WORDS = {
  empty: 'Type something to add.',
  'no-event': "That doesn't say when.",
  'reminders-not-allowed': "Offlane isn't allowed to use your reminders.",
  unavailable: "Reminders can't be used on this Mac.",
  'no-list': "There's no list of reminders by that name.",
  'no-default-list':
    "There's no list to add reminders to. Make one in Reminders.",
  'read-only-list': "That list can't be added to.",
  'add-failed': "The reminder couldn't be added.",
  'notes-unavailable': "Notes can't be added while the launcher is off.",
  'undo-gone': "That can't be undone now.",
  'undo-failed': "That couldn't be undone.",
} as const;

export type QuickAddReason = keyof typeof QUICK_ADD_WORDS;

export class QuickAddError extends Error {
  constructor(readonly reason: QuickAddReason) {
    super(QUICK_ADD_WORDS[reason]);
    this.name = 'QuickAddError';
  }
}

/** What can be attached to a reminder or a note: some text, such as what
 *  was selected, and a link, such as the page in front. */
export interface QuickAddAttachment {
  text: string | null;
  link: string | null;
}

/** An attachment as given, which is untrusted: text cut to what Reminders
 *  is sent, without controls but its lines; a link only an http or https
 *  one. Null for one of the wrong shape. */
export function checkAttachment(raw: unknown): QuickAddAttachment | null {
  if (raw === undefined || raw === null) return { text: null, link: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const given = raw as Record<string, unknown>;
  if (Object.keys(given).some((key) => key !== 'text' && key !== 'link')) {
    return null;
  }
  let text: string | null = null;
  if (given.text !== undefined && given.text !== null) {
    if (typeof given.text !== 'string') return null;
    if (given.text.length > 4 * REMINDER_LIMITS.notes) return null;
    const plain = given.text
      // oxlint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .replace(/\r\n?/g, '\n')
      .trim();
    const characters = Array.from(plain);
    text =
      characters.length > REMINDER_LIMITS.notes
        ? `${characters.slice(0, REMINDER_LIMITS.notes - 1).join('')}…`
        : plain;
    // Cut by characters, it may still be long in UTF-16 units.
    if (text.length > REMINDER_LIMITS.notes) {
      text = `${text.slice(0, REMINDER_LIMITS.notes - 2)}…`;
    }
    if (text === '') text = null;
  }
  let link: string | null = null;
  if (given.link !== undefined && given.link !== null) {
    link = checkReminderLink(given.link);
    if (link === null) return null;
  }
  return { text, link };
}

/** A reminder's notes: the text, then the link under it. Reminders keeps
 *  a link given as one but doesn't show it, so it is written here too. The
 *  text gives way where both don't fit. */
export function notesWith(
  text: string | null,
  link: string | null,
): string | null {
  if (link === null) return text;
  const room = REMINDER_LIMITS.notes - link.length - 2;
  if (text === null || room < 2) return link;
  const fits = text.length > room ? `${text.slice(0, room - 1)}…` : text;
  return `${fits}\n\n${link}`;
}

/** Something Quick Add added, as a face is told it. */
export interface QuickAdded {
  /** Undoes it, while this core runs. */
  token: string;
  kind: QuickAddKind;
  title: string;
  /** Where it went: the list's name, "Calendar" or "Pad". */
  where: string;
}

/** What a line would become, for a face to show while the person types.
 *  Nothing is asked of macOS. */
export interface QuickAddPreview {
  reading: QuickAddReading | null;
  kind: QuickAddKind | null;
  /** For a reminder: what Reminders allows now. */
  access: RemindersAccess | null;
  /** The list it would go to, by name, where that can be known yet. */
  list: string | null;
  /** Why it couldn't be added as it is, where that is known yet. */
  problem: string | null;
}

export interface QuickAddDeps {
  /** The helper; null where there is none, as off a Mac or in the tests'
   *  hidden mode. */
  helper: () => RemindersHelper | null;
  agenda: Pick<Agenda, 'add' | 'refresh'>;
  /** Pad's pages, while the launcher has them. */
  notes: () => QuickAddNotes | null;
  now?: () => number;
  timeZone?: () => string;
  locale?: () => string;
  log?: (message: string) => void;
}

/** How long the lists read are kept before they are read again. */
export const LISTS_KEPT_MS = 60_000;
/** How long what Reminders allows is kept for a preview, so typing doesn't
 *  start the helper on every key. Adding always asks again. */
export const ACCESS_KEPT_MS = 15_000;
/** How many things added can be undone, newest first. */
export const UNDO_KEPT = 20;

interface Made {
  token: string;
  kind: QuickAddKind;
  /** EventKit's id, or the Pad page's. */
  id: string;
  title: string;
  where: string;
  at: number;
}

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

const isCancelled = (error: unknown) =>
  error instanceof HelperError && error.code === 'cancelled';

/** An error for the log: its code and name, never what was typed. */
function describe(error: unknown): string {
  if (error instanceof HelperError) return `helper ${error.code}`;
  return error instanceof Error ? error.name : 'unknown';
}

export class QuickAdd {
  private listsRead: {
    at: number;
    lists: ReminderList[];
    chosen: string | null;
  } | null = null;
  /** What Reminders allowed when last asked, for previews. */
  private accessRead: { at: number; access: ReminderAccess } | null = null;
  /** What was added, oldest first. */
  private made: Made[] = [];
  /** Told each time what ⌘Z would take back may have changed. */
  private readonly watchers = new Set<() => void>();

  constructor(private readonly deps: QuickAddDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private context() {
    return {
      now: this.now(),
      timeZone: (this.deps.timeZone ?? localZone)(),
      locale: this.deps.locale?.(),
    };
  }

  /** A line read all three ways; null for one with nothing in it. */
  read(text: unknown): QuickAddReading | null {
    return readQuickAdd(text, this.context());
  }

  // ---- Reminders access and lists

  /** What Reminders allows now. Never asks. */
  async access(signal?: AbortSignal): Promise<RemindersAccess> {
    const helper = this.deps.helper();
    if (!helper) return 'unavailable';
    try {
      return this.noteAccess(await helper.access(false, signal));
    } catch (error) {
      throw this.failed(error, 'unavailable');
    }
  }

  /** Keeps what Reminders allows, for previews, and gives it back. */
  private noteAccess(access: ReminderAccess): ReminderAccess {
    this.accessRead = { at: this.now(), access };
    return access;
  }

  /** What Reminders allows, as last asked within a few seconds. */
  private async keptAccess(
    helper: RemindersHelper,
    signal?: AbortSignal,
  ): Promise<ReminderAccess> {
    const now = this.now();
    const kept = this.accessRead;
    if (kept && now >= kept.at && now - kept.at < ACCESS_KEPT_MS) {
      return kept.access;
    }
    return this.noteAccess(await helper.access(false, signal));
  }

  /** Asks macOS to let Offlane use the person's reminders, which asks the
   *  person if they never were. Called only as the person asks for it, or
   *  makes their first reminder. */
  async allow(signal?: AbortSignal): Promise<RemindersAccess> {
    const helper = this.deps.helper();
    if (!helper) return 'unavailable';
    this.listsRead = null;
    this.accessRead = null;
    try {
      return this.noteAccess(await helper.access(true, signal));
    } catch (error) {
      throw this.failed(error, 'unavailable');
    }
  }

  /** The lists, and the one new reminders go to, read again after a
   *  minute or when `fresh`. Only once Reminders is allowed. */
  private async lists(
    helper: RemindersHelper,
    fresh: boolean,
    signal?: AbortSignal,
  ): Promise<{ lists: ReminderList[]; chosen: string | null }> {
    const now = this.now();
    const kept = this.listsRead;
    if (!fresh && kept && now >= kept.at && now - kept.at < LISTS_KEPT_MS) {
      return kept;
    }
    const read = await helper.lists(signal);
    const lists = read.lists.map((list) => ({
      ...list,
      title: cleanText(list.title, 100),
      account: cleanText(list.account, 100),
    }));
    this.listsRead = { at: now, lists, chosen: read.default };
    return this.listsRead;
  }

  /** The person's lists, and the one new reminders go to. None are listed
   *  until Reminders is allowed. */
  async reminderLists(signal?: AbortSignal): Promise<{
    access: RemindersAccess;
    lists: ReminderList[];
    default: string | null;
  }> {
    const access = await this.access(signal);
    const helper = this.deps.helper();
    if (access !== 'allowed' || !helper) {
      return { access, lists: [], default: null };
    }
    try {
      const { lists, chosen } = await this.lists(helper, true, signal);
      return { access, lists, default: chosen };
    } catch (error) {
      throw this.failed(error, 'unavailable');
    }
  }

  /** The list a reminder goes to: the one named, or the one macOS adds new
   *  reminders to. Throws why there is none. */
  private listFor(
    read: { lists: ReminderList[]; chosen: string | null },
    named: string | null,
  ): ReminderList {
    if (named !== null) {
      const id = findList(read.lists, named);
      const list = read.lists.find((one) => one.id === id);
      if (!list) throw new QuickAddError('no-list');
      if (!list.writable) throw new QuickAddError('read-only-list');
      return list;
    }
    const list = read.lists.find((one) => one.id === read.chosen);
    if (!list) throw new QuickAddError('no-default-list');
    if (!list.writable) throw new QuickAddError('read-only-list');
    return list;
  }

  // ---- What a line would become

  /** What a line would become, with the list it would go to once
   *  Reminders is allowed. Never asks macOS anything, and adds nothing. */
  async preview(
    text: unknown,
    choice: QuickAddChoice,
    signal?: AbortSignal,
  ): Promise<QuickAddPreview> {
    const reading = this.read(text);
    if (!reading) {
      return { reading, kind: null, access: null, list: null, problem: null };
    }
    const kind = kindOf(reading, choice);
    const none = { reading, kind, access: null, list: null };
    if (kind === 'event') {
      return {
        ...none,
        problem: reading.event ? null : QUICK_ADD_WORDS['no-event'],
      };
    }
    if (kind === 'note') {
      return {
        ...none,
        problem: this.deps.notes()
          ? null
          : QUICK_ADD_WORDS['notes-unavailable'],
      };
    }
    const helper = this.deps.helper();
    if (!helper) {
      return {
        ...none,
        access: 'unavailable',
        problem: QUICK_ADD_WORDS.unavailable,
      };
    }
    let access: RemindersAccess;
    try {
      access = await this.keptAccess(helper, signal);
    } catch (error) {
      if (isCancelled(error)) throw error;
      return { ...none, problem: null };
    }
    if (access === 'denied' || access === 'restricted') {
      return {
        ...none,
        access,
        problem: QUICK_ADD_WORDS['reminders-not-allowed'],
      };
    }
    // Not asked yet: it is asked as the reminder is made.
    if (access !== 'allowed') return { ...none, access, problem: null };
    try {
      const list = this.listFor(
        await this.lists(helper, false, signal),
        reading.reminder.list,
      );
      return { ...none, access, list: list.title, problem: null };
    } catch (error) {
      if (error instanceof QuickAddError) {
        return { ...none, access, problem: error.message };
      }
      if (isCancelled(error)) throw error;
      return { ...none, access, problem: null };
    }
  }

  // ---- Adding

  /**
   * Adds what a line describes, as the kind chosen or the one guessed. A
   * reminder's first ever asks macOS for Reminders. What is attached goes
   * in a reminder's notes and link, or under a note's text; an event takes
   * none.
   */
  async add(
    text: unknown,
    choice: QuickAddChoice,
    attachment: QuickAddAttachment = { text: null, link: null },
    signal?: AbortSignal,
  ): Promise<QuickAdded> {
    const reading = this.read(text);
    if (!reading) throw new QuickAddError('empty');
    const kind = kindOf(reading, choice);
    if (kind === 'note') return this.addNote(reading, attachment);
    if (kind === 'event') return this.addEvent(reading, signal);
    return this.addReminder(reading, attachment, signal);
  }

  private async addNote(
    reading: QuickAddReading,
    { text, link }: QuickAddAttachment,
  ): Promise<QuickAdded> {
    const notes = this.deps.notes();
    if (!notes) throw new QuickAddError('notes-unavailable');
    const body = [reading.note.text, text, link]
      .filter((part): part is string => part !== null && part !== '')
      .join('\n\n');
    const page = await notes.create({ text: body, title: reading.note.title });
    return this.keep('note', page.id, reading.note.title, 'Pad');
  }

  private async addEvent(
    reading: QuickAddReading,
    signal?: AbortSignal,
  ): Promise<QuickAdded> {
    if (!reading.event) throw new QuickAddError('no-event');
    // The Agenda reads the line again, as it does a sentence of its own,
    // and says in its own words what went wrong.
    const added = await this.deps.agenda.add(reading.eventText, null, signal);
    return this.keep('event', added.id, added.draft.title, 'Calendar');
  }

  private async addReminder(
    reading: QuickAddReading,
    { text, link }: QuickAddAttachment,
    signal?: AbortSignal,
  ): Promise<QuickAdded> {
    const helper = this.deps.helper();
    if (!helper) throw new QuickAddError('unavailable');
    const { reminder } = reading;
    try {
      let access = this.noteAccess(await helper.access(false, signal));
      if (access === 'not-asked') {
        // The first reminder the person makes is what asks.
        this.listsRead = null;
        access = this.noteAccess(await helper.access(true, signal));
      }
      if (access !== 'allowed') {
        throw new QuickAddError('reminders-not-allowed');
      }
      let read = await this.lists(helper, false, signal);
      // A list made since the lists were read is looked for again.
      if (
        reminder.list !== null &&
        findList(read.lists, reminder.list) === null
      ) {
        read = await this.lists(helper, true, signal);
      }
      const list = this.listFor(read, reminder.list);
      const added = await helper.add(
        {
          title: reminder.title,
          notes: notesWith(text, link),
          link,
          list: list.id,
          due: reminder.due,
          repeat: reminder.repeat,
        },
        signal,
      );
      return this.keep('reminder', added.id, reminder.title, list.title);
    } catch (error) {
      if (error instanceof QuickAddError || isCancelled(error)) throw error;
      if (error instanceof HelperError) {
        if (error.code === 'not-enabled') {
          throw new QuickAddError('reminders-not-allowed');
        }
        if (error.code === 'unreadable') {
          this.listsRead = null;
          throw new QuickAddError('read-only-list');
        }
        if (error.code === 'unsupported-os') {
          throw new QuickAddError('unavailable');
        }
      }
      this.deps.log?.(`Adding a reminder failed: ${describe(error)}`);
      throw new QuickAddError('add-failed');
    }
  }

  /** Keeps what was added, for Undo, and hands out its token. */
  private keep(
    kind: QuickAddKind,
    id: string,
    title: string,
    where: string,
  ): QuickAdded {
    const token = randomBytes(16).toString('hex');
    this.made.push({ token, kind, id, title, where, at: this.now() });
    if (this.made.length > UNDO_KEPT) this.made.shift();
    this.changed();
    return { token, kind, title, where };
  }

  /** Has `listener` told each time something is added or taken back, so
   *  that what ⌘Z would undo can be said again; what it gives back stops
   *  that. */
  watch(listener: () => void): () => void {
    this.watchers.add(listener);
    return () => this.watchers.delete(listener);
  }

  /** Tells each watcher; one's mistake reaches neither the others nor
   *  what was being done. */
  private changed(): void {
    for (const listener of this.watchers) {
      try {
        listener();
      } catch (error) {
        this.deps.log?.(`A watcher of Quick Add failed: ${describe(error)}`);
      }
    }
  }

  // ---- Undo

  /** The newest thing added, while ⌘Z still undoes it, with the last
   *  moment it does; null otherwise. */
  latest(): (QuickAdded & { until: number }) | null {
    const last = this.made.at(-1);
    if (!last) return null;
    const since = this.now() - last.at;
    if (since < 0 || since > UNDO_KEY_MS) return null;
    const { token, kind, title, where } = last;
    return { token, kind, title, where, until: last.at + UNDO_KEY_MS };
  }

  /** Whether a token is one that can still be undone. */
  has(token: string): boolean {
    return this.made.some((made) => made.token === token);
  }

  /** Takes back what Quick Add added, by the token it handed out: a
   *  reminder or an event is removed, and a note put in Pad's bin. */
  async undo(token: string, signal?: AbortSignal): Promise<QuickAdded> {
    const at = this.made.findIndex((made) => made.token === token);
    if (at < 0) throw new QuickAddError('undo-gone');
    // Out of the list first, so a second Undo meanwhile finds nothing.
    const [made] = this.made.splice(at, 1);
    this.changed();
    const said = {
      token: made.token,
      kind: made.kind,
      title: made.title,
      where: made.where,
    };
    try {
      if (made.kind === 'note') {
        const notes = this.deps.notes();
        if (!notes) throw new QuickAddError('notes-unavailable');
        await notes.remove(made.id);
        return said;
      }
      const helper = this.deps.helper();
      if (!helper) throw new QuickAddError('unavailable');
      const removed =
        made.kind === 'event'
          ? await helper.removeEvent(made.id, signal)
          : await helper.remove(made.id, signal);
      if (made.kind === 'event') this.deps.agenda.refresh();
      // Gone already, as the person may have removed it themselves.
      if (!removed) throw new QuickAddError('undo-gone');
      return said;
    } catch (error) {
      if (error instanceof QuickAddError && error.reason === 'undo-gone') {
        throw error;
      }
      // Kept, so it can be tried again.
      this.made.splice(Math.min(at, this.made.length), 0, made);
      this.changed();
      if (error instanceof QuickAddError || isCancelled(error)) throw error;
      this.deps.log?.(`Undoing a quick add failed: ${describe(error)}`);
      throw new QuickAddError('undo-failed');
    }
  }

  /** What a failed read is passed on as: the words for it, the cause only
   *  in the log. */
  private failed(error: unknown, reason: QuickAddReason): unknown {
    if (isCancelled(error)) return error;
    this.deps.log?.(`Asking Reminders failed: ${describe(error)}`);
    return new QuickAddError(reason);
  }
}
