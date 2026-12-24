// SPDX-License-Identifier: GPL-3.0-or-later
// The one notification before an event, and the menu bar line. Both are
// off until the person turns them on. While the notification is on, the
// week is looked at twice a minute (the Agenda reads Calendar at most once
// a minute); an event about to start is told of once, with Join where it
// has a call and Record This Meeting. Join opens the call's link, checked
// again against the table of known services, and nothing else: a
// recording starts only from Record This Meeting, and then only once the
// person starts it in the recorder.
//
// What was told is kept in `agenda-alerts.json` in the core's data folder,
// with what the person chose, so starting the core again never tells of an
// event twice. It is written before the notification shows: should the
// core stop in between, a notification is missed rather than shown twice.
// Each event is kept only as a SHA-256 of its id and start, never its
// title, and forgotten two days after it started. Turning the
// notification off forgets them on disk too; the core keeps them in memory
// until it stops, so turning it on again soon doesn't tell of them again.
//
// The one owner of that file. No Electron import: the Agenda, the clock,
// the notification and what Join and Record do are passed in.
import { createHash } from 'node:crypto';

import { checkCallLink } from '../../shared/agenda/callLinks';
import {
  ALERT_DEFAULTS,
  type AlertSettings,
  alertButtons,
  alertsDue,
  alertWords,
  keptSent,
  menuBarLine,
  readAlertSettings,
  readSent,
  type SentAlert,
} from '../../shared/agenda/screens';
import type { AgendaAccess, AgendaEvent } from '../../shared/agenda/types';
import { writeTextAtomic } from '../files';
import type { NoteWindow } from '../launcher/notify';
import { openKept } from '../storage/kept';
import { lastWrite } from '../storage/lastWrites';
import type { Agenda } from './agenda';

/** How often the week is looked at while the notification is on. */
export const ALERT_TICK_MS = 30_000;
/** How long before Calendar is looked at again where it can't be read. */
export const UNREADABLE_AGAIN_MS = 10 * 60_000;

/** What a face is told: the choices, and the menu bar line now. */
export interface AlertsState {
  settings: AlertSettings;
  /** The next event and its countdown, where the menu bar line is on and
   *  one is soon; null otherwise. */
  menuBar: string | null;
  /** What Calendar allows, as last read; null before the first read. */
  access: AgendaAccess | null;
}

export interface EventAlertsDeps {
  /** Where the choices and what was told are kept. */
  file: string;
  agenda: Pick<Agenda, 'week'>;
  /** A notification with buttons. */
  make: (options: {
    title: string;
    body: string;
    buttons: readonly string[];
  }) => NoteWindow;
  /** Opens a checked https link, for Join. */
  open: (url: string) => Promise<void>;
  /** Opens the meeting recorder, which waits for the person. */
  record: () => void;
  now?: () => number;
  every?: (fn: () => void, ms: number) => { stop(): void };
  log?: (message: string) => void;
}

const defaultEvery = (fn: () => void, ms: number) => {
  const timer = setInterval(fn, ms);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
};

/** The key an event is remembered by: never its id as it is. */
export const sentKey = (event: Pick<AgendaEvent, 'id' | 'start'>) =>
  createHash('sha256')
    .update(`${event.id}\n${String(event.start)}`)
    .digest('hex');

export class EventAlerts {
  private settings: AlertSettings = { ...ALERT_DEFAULTS };
  private sent: SentAlert[] = [];
  private readonly told = new Set<string>();
  private loaded: Promise<void> | null = null;
  private writing: Promise<void> = Promise.resolve();
  /** Set when the file is to be left as it is: a newer Offlane's, or one
   *  the disk refused. What is chosen and told is then kept for this run
   *  only. */
  private held = false;
  private timer: { stop(): void } | null = null;
  /** A look under way, so two never overlap and a change waits for it. */
  private looking: Promise<void> | null = null;
  private closed = false;
  private access: AgendaAccess | null = null;
  private lastNext: AgendaEvent | null = null;
  /** When Calendar was last found unreadable. */
  private unreadableAt: number | null = null;
  /** Notifications on screen, kept so they can still be clicked. */
  private readonly shown = new Set<NoteWindow>();
  private readonly now: () => number;
  private readonly every: NonNullable<EventAlertsDeps['every']>;

  constructor(private readonly deps: EventAlertsDeps) {
    this.now = deps.now ?? Date.now;
    this.every = deps.every ?? defaultEvery;
  }

  /** Reads what was chosen and told, and starts looking if it is on. */
  start(): Promise<void> {
    // A file that can't be read is set aside, and one to be left as it is
    // is never written: either way, what starts is the defaults.
    this.loaded ??= openKept(this.deps.file, { marker: 'v' }).then((opened) => {
      if (opened.state === 'held') this.held = true;
      if (opened.state !== 'read') return;
      try {
        const raw = opened.value as Record<string, unknown>;
        this.settings = readAlertSettings(raw);
        this.sent = keptSent(readSent(raw.sent), this.now());
        for (const one of this.sent) this.told.add(one.key);
      } catch {
        this.settings = { ...ALERT_DEFAULTS };
      }
    });
    return this.loaded.then(() => this.run());
  }

  /** Looks at the week on a timer while either is on, and not otherwise. */
  private run(): void {
    const wanted = this.settings.on || this.settings.menuBar;
    if (wanted && !this.closed) {
      if (this.timer) return;
      this.timer = this.every(() => {
        this.look().catch((error: unknown) => {
          this.deps.log?.(`Events couldn’t be looked at: ${String(error)}`);
        });
      }, ALERT_TICK_MS);
      return;
    }
    this.timer?.stop();
    this.timer = null;
    this.lastNext = null;
  }

  async state(): Promise<AlertsState> {
    await this.start();
    return {
      settings: { ...this.settings },
      menuBar: this.settings.menuBar
        ? menuBarLine(this.lastNext, this.now())
        : null,
      access: this.access,
    };
  }

  /** Changes what the person chose. Turning the notification off forgets
   *  on disk which events were told of. */
  async set(change: Partial<Omit<AlertSettings, 'v'>>): Promise<AlertsState> {
    await this.start();
    // A look under way finishes first, so what it keeps can't outlast this.
    await this.looking;
    const next: AlertSettings = { ...this.settings, ...change, v: 1 };
    const sent = next.on ? this.sent : [];
    await this.write(next, sent);
    this.settings = next;
    this.sent = sent;
    this.unreadableAt = null;
    this.run();
    if (next.on || next.menuBar) await this.look();
    return this.state();
  }

  private write(settings: AlertSettings, sent: SentAlert[]): Promise<void> {
    if (this.held) return Promise.resolve();
    const text = `${JSON.stringify({ ...settings, sent })}\n`;
    const write = this.writing.then(() =>
      writeTextAtomic(this.deps.file, text),
    );
    // The next write waits for this one whether or not it worked.
    this.writing = write.catch(() => {});
    return write;
  }

  /** Resolves once every change asked for is written, as the core quits. */
  written(): Promise<void> {
    return lastWrite(() => this.writing);
  }

  /** Looks at the week now, and tells of any event about to start. */
  look(): Promise<void> {
    if (this.looking || this.closed) return Promise.resolve();
    if (!this.settings.on && !this.settings.menuBar) return Promise.resolve();
    const now = this.now();
    if (
      this.unreadableAt !== null &&
      now >= this.unreadableAt &&
      now - this.unreadableAt < UNREADABLE_AGAIN_MS
    ) {
      return Promise.resolve();
    }
    const looking = this.lookNow(now).finally(() => {
      if (this.looking === looking) this.looking = null;
    });
    this.looking = looking;
    return looking;
  }

  private async lookNow(now: number): Promise<void> {
    const week = await this.deps.agenda.week();
    if (this.closed) return;
    this.access = week.access;
    this.unreadableAt = week.access === 'allowed' ? null : now;
    this.lastNext = week.next;
    const due = alertsDue(week.events, this.now(), this.settings, (event) =>
      this.told.has(sentKey(event)),
    );
    if (due.length === 0) return;
    for (const event of due) this.told.add(sentKey(event));
    const sent = keptSent(
      [
        ...this.sent,
        ...due.map((event) => ({ key: sentKey(event), start: event.start })),
      ],
      this.now(),
    );
    // Kept before anything shows: a notification missed, never twice.
    await this.write(this.settings, sent);
    this.sent = sent;
    if (this.closed || !this.settings.on) return;
    for (const event of due) this.tell(event);
  }

  /** Shows the notification for one event. */
  private tell(event: AgendaEvent): void {
    const buttons = alertButtons(event);
    const note = this.deps.make({
      ...alertWords(event, this.now()),
      buttons,
    });
    this.shown.add(note);
    const gone = () => void this.shown.delete(note);
    note.on('action', ({ actionIndex }) => {
      gone();
      const button = buttons[actionIndex];
      if (button === 'Join') this.join(event);
      if (button === 'Record This Meeting') this.deps.record();
    });
    note.on('click', gone);
    note.on('close', gone);
    note.on('failed', (_event, error) => {
      gone();
      this.deps.log?.(`A notification couldn’t be shown: ${error}`);
    });
    note.show();
  }

  /** Opens the event's call, checked again: only a known service's https
   *  link. */
  private join(event: AgendaEvent): void {
    const call = checkCallLink(event.call?.url);
    if (!call) return;
    this.deps.open(call.url).catch(() => {
      this.deps.log?.('A call couldn’t be opened');
    });
  }

  close(): void {
    this.closed = true;
    this.timer?.stop();
    this.timer = null;
    this.shown.clear();
  }
}
