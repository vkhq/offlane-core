// SPDX-License-Identifier: GPL-3.0-or-later
// Work Sessions: a goal, a length, and apps kept away meanwhile. An app kept
// away is asked to quit, as ⌘Q asks, when it starts or comes forward, and
// the person is reminded of the goal. Breaks push the end out; ending early
// is asked for twice. A finished session goes into a history of time kept.
// The one owner of what is kept of Work Sessions, of its jobs on the
// scheduler and of the watch on apps starting. The rules are in
// shared/launcher/workSessions.ts; the native part, passed in, tells of
// apps and does the quitting. No Electron import.
import { randomUUID } from 'node:crypto';

import { durationOf } from '../../../shared/launcher/calc/time';
import { formatWall, wallTime } from '../../../shared/launcher/clock';
import { Confirm } from '../../../shared/launcher/confirm';
import type { Job } from '../../../shared/launcher/timers';
import type { RunDone, RunResult } from '../../../shared/launcher/types';
import type { FormField, FormResult } from '../../../shared/launcher/views';
import {
  addPast,
  DEFAULT_BREAK_MINUTES,
  END_WORK_SESSION_COMMAND,
  endBreak,
  endsAt,
  finished,
  historyPage,
  historyTotals,
  LIST_MODE_TITLES,
  listNamed,
  type ListMode,
  MAX_GOAL,
  MAX_LIST_NAME,
  MAX_SESSION,
  MIN_SESSION,
  NEVER_BLOCKED,
  NEW_WORK_LIST_COMMAND,
  type PastSession,
  readGoal,
  readList,
  readListName,
  reminder,
  type RunningSession,
  saveList,
  sessionBlocks,
  sessionLine,
  sitesTyped,
  START_WORK_SESSION_COMMAND,
  takeBreak,
  type WorkList,
  type WorkSessionsKept,
  type WorkSessionsState,
  WORK_SESSION_COMMAND,
  writeKept,
  CLEAR_WORK_HISTORY_COMMAND,
} from '../../../shared/launcher/workSessions';
import type { FrontApp, LauncherNative } from '../../native/launcher';
import type { RunScript } from '../applescript';
import type { Scheduler } from '../scheduler';
import type { Views } from '../views';
import { type SiteBridge, WorkSites } from './workSites';

/** The scheduler's job for a session: as a break ends, or the session. */
export const WORK_SESSION_JOB = 'work-session';

/** An app kept away again within this long isn't reminded of the goal
 *  again: one that starts over and over would fill the screen. */
export const REMIND_EVERY_MS = 60_000;

/** The form's fields for apps start so, before the bundle id. */
const APP_FIELD = 'app:';

/** The list dropdown's value for none. */
const NO_LIST = '';

export interface WorkSessionsDeps {
  native: () => Pick<
    LauncherNative,
    'runningApps' | 'quitApp' | 'watchAppStarts'
  > | null;
  kept: () => WorkSessionsKept;
  /** The lists as they are listed, where that may differ from what is
   *  kept: a folder being taken in shows only once it is all in. */
  listed?: () => readonly WorkList[];
  keep: (kept: WorkSessionsKept) => void;
  scheduler: Pick<Scheduler, 'schedule' | 'cancel' | 'list'>;
  views: Pick<Views, 'push' | 'pushForm'>;
  /** Tells the person, as a notification. */
  tell: (title: string, body: string) => void;
  /** The menu bar is to be drawn again. */
  changed: () => void;
  /** An installed app's name, by its bundle id; null if it isn't known. */
  nameOf?: (bundleId: string) => string | null;
  /** Offlane's own bundle id: it is never kept away. */
  ownBundleId?: string;
  /** The tests' hidden mode: no app is ever watched or quit, and no
   *  browser asked. */
  hidden: boolean;
  locale: () => string;
  timeZone?: () => string;
  now?: () => number;
  confirm?: Confirm;
  /** The app in front, for the tab a browser shows; without it no site is
   *  kept away. */
  front?: () => FrontApp | null;
  /** Runs the scripts that ask a browser for its tab and replace it. */
  run?: RunScript;
  /** The paired browser add-on, if there is one: it keeps sites away first. */
  bridge?: () => SiteBridge | null;
  /** Calls `fn` every `ms`; what it gives back stops it. */
  every?: (fn: () => void, ms: number) => () => void;
}

const note = (toast: string): RunDone => ({ kind: 'done', hide: false, toast });

export class WorkSessions {
  /** Whether it may watch: the launcher is on. */
  private on = false;
  /** Whether apps starting are watched now. */
  private watched = false;
  /** When each app was last reminded of the goal, by bundle id. Kept in
   *  memory only, and forgotten as the watch ends. */
  private reminded = new Map<string, number>();
  private readonly confirm: Confirm;
  /** The look at the browsers' tabs, while sites are kept away. */
  private readonly sites: WorkSites;

  constructor(private readonly deps: WorkSessionsDeps) {
    this.confirm = deps.confirm ?? new Confirm(() => this.now());
    this.sites = new WorkSites({
      session: () => this.running(),
      front: () => deps.front?.() ?? null,
      run: deps.run,
      bridge: deps.bridge,
      keptAway: (id) => {
        const session = this.running();
        if (session?.id !== id) return;
        this.keep({ running: { ...session, blocked: session.blocked + 1 } });
      },
      tell: deps.tell,
      now: () => this.now(),
      every: deps.every,
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private timeZone(): string {
    return (
      this.deps.timeZone?.() ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    );
  }

  /** The native part, if it can do all it needs. */
  private native() {
    const native = this.deps.native();
    return native?.watchAppStarts && native.quitApp ? native : null;
  }

  /** The session under way, if there is one. */
  running(): RunningSession | null {
    return this.deps.kept().running;
  }

  private keep(change: Partial<WorkSessionsKept>): void {
    this.deps.keep({ ...this.deps.kept(), ...change });
  }

  /** "15:42", as the Mac writes it. */
  private clock(at: number): string {
    return formatWall(wallTime(at, this.timeZone()), this.deps.locale(), {
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  // ---- Its life

  /** The launcher turned on, or the core started: a session that ended
   *  meanwhile is put in the history, and apps are watched if one runs. */
  start(): void {
    this.on = true;
    this.settle();
  }

  /** The launcher turned off, or the core stops: no app is watched or
   *  quit. A session under way stays, for when it is on again. */
  stop(): void {
    this.on = false;
    this.sync();
  }

  /**
   * What is kept was changed, here or by something else (a reset, a
   * restored backup): a session over by now goes into the history, the
   * scheduler has one job for what is under way and none otherwise, and
   * the watch follows.
   */
  settle(): void {
    const session = this.running();
    if (session && this.now() >= endsAt(session)) {
      this.finish(session, false);
      return;
    }
    this.reschedule();
    this.sync();
    this.deps.changed();
  }

  /** The scheduler's job came due; whether it was this feature's. */
  due(job: Job): boolean {
    if (job.kind !== WORK_SESSION_JOB) return false;
    const session = this.running();
    if (!session || job.payload.session !== session.id) {
      // One left from a session gone: nothing more is to be done for it.
      this.reschedule();
      return true;
    }
    if (this.now() >= endsAt(session)) {
      this.finish(session, false);
      return true;
    }
    if (job.payload.what === 'break') {
      this.deps.tell('Break Over', `Back to: ${session.goal}`);
    }
    this.reschedule();
    this.sync();
    this.deps.changed();
    return true;
  }

  /** One job for what comes next, in place of any before. */
  private reschedule(): void {
    for (const job of this.deps.scheduler.list()) {
      if (job.kind === WORK_SESSION_JOB) this.deps.scheduler.cancel(job.id);
    }
    const session = this.running();
    if (!session) return;
    const line = sessionLine(session, this.now());
    this.deps.scheduler.schedule(WORK_SESSION_JOB, line.until, {
      session: session.id,
      what: line.onBreak ? 'break' : 'end',
    });
  }

  /** Apps are watched exactly while a session keeps any away, the launcher
   *  is on, and this isn't the tests' hidden mode; browsers' tabs are looked
   *  at while it keeps sites away, on the same terms. */
  private sync(): void {
    this.sites.update(this.on && !this.deps.hidden);
    const session = this.running();
    const want =
      this.on && !this.deps.hidden && session !== null && session.list !== null;
    if (want === this.watched) return;
    const native = this.native();
    if (!want) {
      this.watched = false;
      this.reminded.clear();
      try {
        native?.watchAppStarts?.(null);
      } catch (error) {
        console.warn('[launcher] Apps starting are still watched:', error);
      }
      return;
    }
    if (!native) return;
    try {
      this.watched =
        native.watchAppStarts?.((pid, bundleId) =>
          this.started(pid, bundleId),
        ) === true;
    } catch (error) {
      console.warn('[launcher] Apps starting couldn’t be watched:', error);
      return;
    }
    // The app in front as it starts is looked at too.
    if (this.watched) this.lookAtFront();
  }

  /** Whether apps are watched now. */
  watching(): boolean {
    return this.watched;
  }

  /** Whether browsers' tabs are looked at now. */
  lookingAtSites(): boolean {
    return this.sites.looking();
  }

  private lookAtFront(): void {
    let running: unknown;
    try {
      running = this.deps.native()?.runningApps?.();
    } catch (error) {
      console.warn('[launcher] The running apps couldn’t be listed:', error);
      return;
    }
    if (!Array.isArray(running)) return;
    const front = (
      running as { pid?: unknown; bundleId?: unknown; front?: unknown }[]
    ).find((one) => one?.front === true);
    if (front) this.started(front.pid, front.bundleId);
  }

  /** macOS says an app started or came forward: one kept away is asked to
   *  quit, and the person is reminded of the goal. */
  started(pid: unknown, bundleId: unknown): void {
    if (!this.watched) return;
    if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return;
    if (typeof bundleId !== 'string') return;
    const session = this.running();
    const now = this.now();
    if (!sessionBlocks(session, bundleId, now, this.deps.ownBundleId)) return;
    try {
      this.native()?.quitApp?.(pid as number, false);
    } catch (error) {
      console.warn('[launcher] An app couldn’t be kept away:', error);
      return;
    }
    this.keep({ running: { ...session!, blocked: session!.blocked + 1 } });
    const last = this.reminded.get(bundleId);
    if (last !== undefined && now - last < REMIND_EVERY_MS) return;
    this.reminded.set(bundleId, now);
    const name = this.nameOf(bundleId, session!);
    const { title, body } = reminder(
      name,
      session!,
      this.clock(endsAt(session!)),
    );
    this.deps.tell(title, body);
  }

  private nameOf(bundleId: string, session: RunningSession): string {
    return (
      session.list?.apps.find((app) => app.bundleId === bundleId)?.name ??
      this.deps.nameOf?.(bundleId) ??
      'That app'
    );
  }

  // ---- What the person does

  /** Starts a session; refused while one runs, or with a list not saved. */
  begin(asked: { goal: unknown; length: unknown; list?: unknown }): RunDone {
    if (this.running()) throw new Error('A work session is running');
    const goal = readGoal(asked.goal);
    if (!goal) throw new Error('Say what the session is for');
    const { length } = asked;
    if (
      !Number.isSafeInteger(length) ||
      (length as number) < MIN_SESSION ||
      (length as number) > MAX_SESSION
    ) {
      throw new Error('A session lasts from 5 minutes to 12 hours');
    }
    let list: WorkList | null = null;
    if (asked.list !== undefined && asked.list !== NO_LIST) {
      list = listNamed(this.deps.kept().lists, readListName(asked.list));
      if (!list) throw new Error('There is no list by that name');
    }
    const session: RunningSession = {
      id: randomUUID(),
      goal,
      startedAt: this.now(),
      length: length as number,
      list,
      breaks: [],
      blocked: 0,
    };
    this.keep({ running: session });
    this.settle();
    const toast = `Work session until ${this.clock(endsAt(session))}`;
    // The session still runs and counts down; only the watch is missing.
    if (list && !this.native() && !this.deps.hidden) {
      return note(`${toast}. Apps can’t be kept away on this Mac.`);
    }
    return note(toast);
  }

  /** A break of `minutes`; refused without a session, or on a break. */
  pause(minutes: number = DEFAULT_BREAK_MINUTES): RunDone {
    const session = this.running();
    if (!session) throw new Error('No work session is running');
    const next = takeBreak(session, this.now(), minutes);
    this.keep({ running: next });
    this.settle();
    const end = next.breaks.at(-1)!.end;
    return note(`Break until ${this.clock(end)}`);
  }

  /** Ends the break under way. */
  resume(): RunDone {
    const session = this.running();
    if (!session) throw new Error('No work session is running');
    const next = endBreak(session, this.now());
    this.keep({ running: next });
    this.settle();
    return note(`Back to: ${next.goal}`);
  }

  /** Ends the session. With work left it is asked for twice. */
  end(): RunDone {
    const session = this.running();
    if (!session) throw new Error('No work session is running');
    const id = END_WORK_SESSION_COMMAND.id;
    const line = sessionLine(session, this.now());
    if (line.left > 0 && !this.confirm.again(id)) {
      this.confirm.note(id);
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: `${writeKept(line.left)} left. Press ↵ again to end early`,
      };
    }
    const past = this.finish(session, line.left > 0);
    return note(`Kept ${writeKept(past.worked)} on your goal`);
  }

  /** Puts the session in the history, and lets go of all it held. */
  private finish(session: RunningSession, early: boolean): PastSession {
    const past = finished(session, this.now());
    // Ended by hand with work left is early, whatever the clock says.
    const kept = early ? { ...past, early: true } : past;
    const { history } = this.deps.kept();
    this.keep({ running: null, history: addPast(history, kept) });
    this.reschedule();
    this.sync();
    this.deps.changed();
    if (!early) {
      this.deps.tell(
        'Work Session Done',
        `You kept ${writeKept(kept.worked)} on: ${kept.goal}`,
      );
    }
    return kept;
  }

  /** Forgets every session that ended; asked for twice. */
  clearHistory(): RunDone {
    const id = CLEAR_WORK_HISTORY_COMMAND.id;
    if (!this.confirm.again(id)) {
      this.confirm.note(id);
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: 'Press ↵ again to forget every work session',
      };
    }
    this.forgetHistory();
    return note('Work session history cleared');
  }

  /** The same, from a face that asked the person itself. */
  forgetHistory(): void {
    this.keep({ history: [] });
    this.deps.changed();
  }

  // ---- Lists

  /** Saves a list in place of any of its name; the list is untrusted. */
  saveList(given: unknown): WorkList {
    const list = readList(given);
    if (!list) throw new Error('A list needs a name and a mode');
    this.keep({ lists: saveList(this.deps.kept().lists, list) });
    return list;
  }

  /** Deletes the list of that name. A session under way keeps its copy. */
  deleteList(name: unknown): void {
    const lists = this.deps.kept().lists;
    const gone = listNamed(lists, readListName(name));
    if (!gone) throw new Error('There is no list by that name');
    this.keep({ lists: lists.filter((one) => one !== gone) });
  }

  /** The lists as they are shown. */
  private lists(): WorkList[] {
    return [...(this.deps.listed?.() ?? this.deps.kept().lists)];
  }

  // ---- For a face

  state(): WorkSessionsState {
    const { running, history } = this.deps.kept();
    const now = this.now();
    return {
      running: running ? sessionLine(running, now) : null,
      lists: this.lists(),
      totals: historyTotals(history, now, this.timeZone()),
    };
  }

  /** A page of the history; `before` is untrusted. */
  history(before: unknown): { sessions: PastSession[]; more: boolean } {
    if (before !== undefined && !Number.isSafeInteger(before)) {
      throw new Error('Not a time');
    }
    return historyPage(this.deps.kept().history, before as number | undefined);
  }

  /** What the menu bar shows while a session runs. */
  menuLine() {
    const session = this.running();
    return session ? sessionLine(session, this.now()) : null;
  }

  // ---- In the panel

  /** Start Work Session: a form, or the session if one runs. */
  form(): RunResult {
    if (this.running()) return this.view();
    const lists = this.lists();
    const fields: FormField[] = [
      {
        id: 'goal',
        kind: 'text',
        label: 'Goal',
        value: '',
        placeholder: 'Write the report',
        required: true,
        maxLength: MAX_GOAL,
      },
      {
        id: 'length',
        kind: 'text',
        label: 'Length',
        value: '50m',
        required: true,
        hint: 'Such as 25m, 1h or 1h 30m. Breaks are added on.',
      },
      {
        id: 'list',
        kind: 'dropdown',
        label: 'Keep Away',
        value: NO_LIST,
        options: [
          { value: NO_LIST, label: 'Nothing' },
          ...lists.map(({ name }) => ({ value: name, label: name })),
        ],
        hint:
          lists.length === 0
            ? 'Make a list of apps and sites with New Work Session List.'
            : 'Apps on the list are asked to quit, and its sites are replaced with your goal, while the session runs.',
      },
    ];
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: START_WORK_SESSION_COMMAND.title,
        submit: 'Start',
        fields,
      },
      (values): FormResult => {
        const goal = readGoal(values.goal);
        if (!goal)
          return { kind: 'errors', errors: { goal: 'Say what it is for' } };
        const length = durationOf(String(values.length), this.deps.locale());
        if (length === null || length < MIN_SESSION || length > MAX_SESSION) {
          return {
            kind: 'errors',
            errors: { length: 'From 5 minutes to 12 hours, such as 50m' },
          };
        }
        const result = this.begin({ goal, length, list: values.list });
        return { ...result, pop: true };
      },
    );
  }

  /** New Work Session List: a name, a mode, apps to tick and sites. */
  listForm(): RunResult {
    const choices = this.choices();
    const fields: FormField[] = [
      {
        id: 'name',
        kind: 'text',
        label: 'Name',
        value: '',
        placeholder: 'Distractions',
        required: true,
        maxLength: MAX_LIST_NAME,
        hint: 'A list with the name of one saved before takes its place.',
      },
      {
        id: 'mode',
        kind: 'dropdown',
        label: 'Apps and Sites',
        value: 'block',
        options: (Object.keys(LIST_MODE_TITLES) as ListMode[]).map((mode) => ({
          value: mode,
          label: LIST_MODE_TITLES[mode],
        })),
        hint: 'Allow Only These keeps every other app away. Finder and Offlane are never kept away.',
      },
      {
        id: 'sites',
        kind: 'tags',
        label: 'Sites',
        value: '',
        placeholder: 'example.com, *.example.org',
      },
      ...choices.map(({ bundleId, name }): FormField => ({
        id: `${APP_FIELD}${bundleId}`,
        kind: 'checkbox',
        label: name,
        value: false,
      })),
    ];
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: NEW_WORK_LIST_COMMAND.title,
        submit: 'Save',
        fields,
      },
      (values): FormResult => {
        const name = readListName(values.name);
        if (!name)
          return { kind: 'errors', errors: { name: 'Give it a name' } };
        const { sites, bad } = sitesTyped(String(values.sites ?? ''));
        if (bad.length > 0) {
          return {
            kind: 'errors',
            errors: { sites: `Not a site: ${bad[0].slice(0, 60)}` },
          };
        }
        const list = this.saveList({
          name,
          mode: values.mode,
          apps: choices.filter(
            ({ bundleId }) => values[`${APP_FIELD}${bundleId}`] === true,
          ),
          sites,
        });
        return {
          kind: 'done',
          hide: false,
          pop: true,
          toast: `“${list.name}” saved`,
        };
      },
    );
  }

  /** The apps there are to tick: those that run now, by name. Those never
   *  kept away aren't offered. */
  private choices(): { bundleId: string; name: string }[] {
    const own = this.deps.ownBundleId ?? '';
    let running: unknown;
    try {
      running = this.deps.native()?.runningApps?.();
    } catch (error) {
      console.warn('[launcher] The running apps couldn’t be listed:', error);
    }
    const names = new Map<string, string>();
    for (const one of Array.isArray(running) ? running : []) {
      const bundleId = (one as { bundleId?: unknown })?.bundleId;
      if (typeof bundleId !== 'string' || !bundleId || names.has(bundleId)) {
        continue;
      }
      if (bundleId === own || NEVER_BLOCKED.has(bundleId)) continue;
      const path = String((one as { path?: unknown }).path ?? '');
      const name =
        this.deps.nameOf?.(bundleId) ??
        (path
          .split('/')
          .at(-1)
          ?.replace(/\.app$/, '') ||
          '');
      if (name) names.set(bundleId, name);
    }
    return [...names]
      .sort(([, a], [, b]) => a.localeCompare(b))
      .map(([bundleId, name]) => ({ bundleId, name }));
  }

  /** Work Sessions: the one under way, the time kept, and the latest. The
   *  person's own words (goals, list names) go only where nothing reads
   *  them as markdown. */
  view(): RunResult {
    const { running, history } = this.deps.kept();
    const now = this.now();
    const totals = historyTotals(history, now, this.timeZone());
    const metadata: { label: string; value: string }[] = [];
    let markdown: string;
    if (running) {
      const line = sessionLine(running, now);
      metadata.push({ label: 'Goal', value: running.goal });
      if (line.list) metadata.push({ label: 'Keeping Away', value: line.list });
      metadata.push(
        line.onBreak
          ? { label: 'On a Break Until', value: this.clock(line.until) }
          : { label: 'Time Left', value: writeKept(line.left) },
        { label: 'Ends At', value: this.clock(line.endsAt) },
      );
      markdown = line.onBreak
        ? '**On a break.** Run **End Break** to go back to work.'
        : '**A work session is running.** Run **Take a Break** for 5 minutes, or **End Work Session**.';
    } else {
      markdown =
        'No work session is running. Run **Start Work Session** to start one.';
    }
    metadata.push(
      { label: 'Today', value: kept(totals.today) },
      { label: 'Last 7 Days', value: kept(totals.week) },
      { label: 'In All', value: kept(totals.all) },
    );
    const latest = history
      .slice(0, 10)
      .map(
        (past) =>
          `${this.clock(past.startedAt)}  ${writeKept(past.worked)}${past.early ? ' (ended early)' : ''}  ${past.goal}`,
      )
      .join('\n');
    return this.deps.views.push({
      type: 'detail',
      title: WORK_SESSION_COMMAND.title,
      markdown,
      ...(latest && { text: latest }),
      metadata,
    });
  }
}

/** "3 sessions, 2 h 10 min". */
function kept({ sessions, worked }: { sessions: number; worked: number }) {
  if (sessions === 0) return 'None yet';
  const count = sessions === 1 ? '1 session' : `${sessions} sessions`;
  return `${count}, ${writeKept(worked)}`;
}
