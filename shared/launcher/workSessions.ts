// SPDX-License-Identifier: GPL-3.0-or-later
// Work Sessions: a goal, a length, and a list of apps and sites kept away
// meanwhile. Only the rules are here: what is kept, which app is kept away,
// the maths of breaks and of the time left, what a finished session leaves
// in the history, and the history's totals. The core's native part says
// which app starts or comes forward and asks it to quit. No Electron, Node
// or React imports, so every face and the unit tests load it.
import { FINDER_BUNDLE_ID } from './appActions';
import { DAY, wallTime } from './clock';
import { isBundleId } from './clipboard';

export const START_WORK_SESSION_COMMAND = {
  id: 'command:start-work-session',
  title: 'Start Work Session',
  keywords: ['focus', 'block apps', 'block sites', 'concentrate', 'deep work'],
} as const;

export const WORK_SESSION_COMMAND = {
  id: 'command:work-session',
  title: 'Work Sessions',
  keywords: ['focus', 'time left', 'history', 'time kept'],
} as const;

export const WORK_BREAK_COMMAND = {
  id: 'command:work-session-break',
  title: 'Take a Break',
  keywords: ['work session', 'rest', 'step away'],
} as const;

export const WORK_RESUME_COMMAND = {
  id: 'command:work-session-resume',
  title: 'End Break',
  keywords: ['work session', 'back to work'],
} as const;

export const END_WORK_SESSION_COMMAND = {
  id: 'command:end-work-session',
  title: 'End Work Session',
  keywords: ['focus', 'stop', 'finish'],
} as const;

export const NEW_WORK_LIST_COMMAND = {
  id: 'command:new-work-list',
  title: 'New Work Session List',
  keywords: ['block list', 'allow list', 'apps', 'sites', 'focus'],
} as const;

export const CLEAR_WORK_HISTORY_COMMAND = {
  id: 'command:clear-work-history',
  title: 'Clear Work Session History',
  keywords: ['forget', 'delete', 'focus'],
  // A stray ↵ shouldn't lose every session kept.
  confirm: true,
} as const;

export const WORK_SESSION_COMMANDS = [
  START_WORK_SESSION_COMMAND,
  WORK_SESSION_COMMAND,
  WORK_BREAK_COMMAND,
  WORK_RESUME_COMMAND,
  END_WORK_SESSION_COMMAND,
  NEW_WORK_LIST_COMMAND,
  CLEAR_WORK_HISTORY_COMMAND,
] as const;

const MINUTE = 60_000;

/** The shortest and the longest session. */
export const MIN_SESSION = 5 * MINUTE;
export const MAX_SESSION = 12 * 60 * MINUTE;

/** The lengths a break may have, in minutes. */
export const BREAK_MINUTES = [5, 10, 15, 30] as const;
export type BreakMinutes = (typeof BREAK_MINUTES)[number];
export const DEFAULT_BREAK_MINUTES: BreakMinutes = 5;

/** The most breaks one session may have. */
export const MAX_BREAKS = 24;

export const MAX_GOAL = 120;
export const MAX_LIST_NAME = 60;
export const MAX_LISTS = 50;
export const MAX_LIST_APPS = 200;
export const MAX_LIST_SITES = 200;
const MAX_SITE = 253;
/** The most finished sessions kept; the oldest go first. */
export const MAX_HISTORY = 2000;
/** The most a page of the history holds. */
export const HISTORY_PAGE = 100;

/** Whether a list keeps its apps and sites away, or keeps away all others. */
export type ListMode = 'block' | 'allow';

export const LIST_MODE_TITLES: Record<ListMode, string> = {
  block: 'Block These',
  allow: 'Allow Only These',
};

/** An app in a list, by its bundle id, with its name. */
export interface ListApp {
  bundleId: string;
  name: string;
}

/** What is kept away during a session: saved by name, or a session's own
 *  copy, so changing the saved one doesn't change a session under way. */
export interface WorkList {
  name: string;
  mode: ListMode;
  apps: ListApp[];
  /** Hosts, with a path or a leading "*." where given ("example.com",
   *  "*.example.com", "example.com/news"). Kept here; matched against the
   *  browsers' tabs in workSites.ts. */
  sites: string[];
}

/** A break: from `start` to `end`. Its end is when it was meant to end
 *  until it is ended early, which brings it forward. */
export interface WorkBreak {
  start: number;
  end: number;
}

/** The session under way. */
export interface RunningSession {
  id: string;
  goal: string;
  startedAt: number;
  /** How long the work is to take, breaks not counted. */
  length: number;
  /** What is kept away; null for nothing. */
  list: WorkList | null;
  breaks: WorkBreak[];
  /** How many times an app was asked to quit, or a site replaced. */
  blocked: number;
}

/** A session that ended, as the history keeps it. */
export interface PastSession {
  id: string;
  goal: string;
  /** The list's name; empty with none. */
  list: string;
  startedAt: number;
  endedAt: number;
  /** How long it was to take. */
  planned: number;
  /** The time kept on the goal: from start to end, breaks taken out. */
  worked: number;
  /** The time on breaks. */
  breaks: number;
  /** Ended before its time. */
  early: boolean;
  blocked: number;
}

/** What launcher.json keeps of Work Sessions. */
export interface WorkSessionsKept {
  lists: WorkList[];
  running: RunningSession | null;
  /** The newest first. */
  history: PastSession[];
}

export const WORK_SESSIONS_NONE: WorkSessionsKept = {
  lists: [],
  running: null,
  history: [],
};

// ---- Reading what is kept, or given

const isTime = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const isCount = isTime;

const isId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w-]{1,64}$/.test(value);

/** Text on one line, trimmed and cut to `max`. */
const line = (text: string, max: number) =>
  text.replace(/\s+/g, ' ').trim().slice(0, max);

/** A goal, made fit to keep; empty if there is none. */
export const readGoal = (value: unknown): string =>
  typeof value === 'string' ? line(value, MAX_GOAL) : '';

/** A list's name, made fit to keep; empty if there is none. */
export const readListName = (value: unknown): string =>
  typeof value === 'string' ? line(value, MAX_LIST_NAME) : '';

const isMode = (value: unknown): value is ListMode =>
  value === 'block' || value === 'allow';

/**
 * A site as typed, made the one form kept: lower case, without a scheme,
 * "www.", a port, a query or a closing slash. A leading "*." stays, for
 * every subdomain. Null for what isn't a host.
 */
export function readSite(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let text = value.trim().toLowerCase();
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  text = text.replace(/[?#].*$/, '').replace(/\/+$/, '');
  const slash = text.indexOf('/');
  let host = slash === -1 ? text : text.slice(0, slash);
  const path = slash === -1 ? '' : text.slice(slash);
  host = host.replace(/:\d+$/, '');
  const wild = host.startsWith('*.');
  if (wild) host = host.slice(2);
  host = host.replace(/^www\./, '');
  if (
    !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
      host,
    )
  ) {
    return null;
  }
  if (/\s/.test(path)) return null;
  const site = `${wild ? '*.' : ''}${host}${path}`;
  return site.length <= MAX_SITE ? site : null;
}

/** The sites given, each read as readSite does, without repeats; those
 *  that aren't sites are left out. */
export function readSites(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const sites = new Set<string>();
  for (const one of value as unknown[]) {
    if (sites.size >= MAX_LIST_SITES) break;
    const site = readSite(one);
    if (site) sites.add(site);
  }
  return [...sites];
}

/** Sites typed with commas, spaces or lines between: those that aren't
 *  sites are answered apart, so a form can say which. */
export function sitesTyped(text: string): { sites: string[]; bad: string[] } {
  const words = text.split(/[\s,]+/).filter(Boolean);
  const bad = words.filter((word) => readSite(word) === null);
  return { sites: readSites(words), bad };
}

function readApps(value: unknown): ListApp[] {
  if (!Array.isArray(value)) return [];
  const apps = new Map<string, ListApp>();
  for (const entry of value as unknown[]) {
    if (apps.size >= MAX_LIST_APPS) break;
    if (!entry || typeof entry !== 'object') continue;
    const { bundleId, name } = entry as Record<string, unknown>;
    const named = typeof name === 'string' ? line(name, 100) : '';
    if (!isBundleId(bundleId) || !named) continue;
    apps.set(bundleId, { bundleId, name: named });
  }
  return [...apps.values()];
}

/** A list, made safe to use; null without a name or a mode. */
export function readList(value: unknown): WorkList | null {
  if (!value || typeof value !== 'object') return null;
  const { name, mode, apps, sites } = value as Record<string, unknown>;
  const named = readListName(name);
  if (!named || !isMode(mode)) return null;
  return { name: named, mode, apps: readApps(apps), sites: readSites(sites) };
}

function readBreaks(value: unknown, from: number): WorkBreak[] {
  if (!Array.isArray(value)) return [];
  const breaks: WorkBreak[] = [];
  let after = from;
  for (const entry of value as unknown[]) {
    if (breaks.length >= MAX_BREAKS) break;
    if (!entry || typeof entry !== 'object') continue;
    const { start, end } = entry as Record<string, unknown>;
    // In order, and none inside another.
    if (!isTime(start) || !isTime(end) || start < after || end < start) {
      continue;
    }
    breaks.push({ start, end });
    after = end;
  }
  return breaks;
}

function readRunning(value: unknown): RunningSession | null {
  if (!value || typeof value !== 'object') return null;
  const { id, goal, startedAt, length, list, breaks, blocked } =
    value as Record<string, unknown>;
  const named = readGoal(goal);
  if (!isId(id) || !named || !isTime(startedAt)) return null;
  if (!isTime(length) || length < MIN_SESSION || length > MAX_SESSION) {
    return null;
  }
  return {
    id,
    goal: named,
    startedAt,
    length,
    list: list === null ? null : readList(list),
    breaks: readBreaks(breaks, startedAt),
    blocked: isCount(blocked) ? blocked : 0,
  };
}

function readPast(value: unknown): PastSession | null {
  if (!value || typeof value !== 'object') return null;
  const one = value as Record<string, unknown>;
  const goal = readGoal(one.goal);
  if (!isId(one.id) || !goal) return null;
  const { startedAt, endedAt, planned, worked, breaks, blocked } = one;
  if (!isTime(startedAt) || !isTime(endedAt) || endedAt < startedAt) {
    return null;
  }
  if (!isTime(planned) || !isTime(worked) || !isTime(breaks)) return null;
  // What was kept can't be more than the time it took.
  if (worked + breaks > endedAt - startedAt) return null;
  return {
    id: one.id,
    goal,
    list: readListName(one.list),
    startedAt,
    endedAt,
    planned,
    worked,
    breaks,
    early: one.early === true,
    blocked: isCount(blocked) ? blocked : 0,
  };
}

/** What the launcher's file has, made safe to use: what isn't sound is
 *  left out, lists keep the first of each name, and the history is the
 *  newest first. */
export function readWorkSessions(value: unknown): WorkSessionsKept {
  if (!value || typeof value !== 'object') {
    return { lists: [], running: null, history: [] };
  }
  const { lists, running, history } = value as Record<string, unknown>;
  const named = new Map<string, WorkList>();
  for (const entry of Array.isArray(lists) ? (lists as unknown[]) : []) {
    if (named.size >= MAX_LISTS) break;
    const list = readList(entry);
    const key = list?.name.toLowerCase();
    if (list && key && !named.has(key)) named.set(key, list);
  }
  const past = (Array.isArray(history) ? (history as unknown[]) : [])
    .map(readPast)
    .filter((one): one is PastSession => one !== null)
    .sort((a, b) => b.endedAt - a.endedAt)
    .slice(0, MAX_HISTORY);
  return {
    lists: [...named.values()],
    running: readRunning(running),
    history: past,
  };
}

/** The lists with `list` saved in place of any of its name, which is
 *  compared without case; refused once there are as many as may be. */
export function saveList(
  lists: readonly WorkList[],
  list: WorkList,
): WorkList[] {
  const key = list.name.toLowerCase();
  const at = lists.findIndex(({ name }) => name.toLowerCase() === key);
  if (at !== -1) return lists.map((one, index) => (index === at ? list : one));
  if (lists.length >= MAX_LISTS) {
    throw new Error(`There can be ${MAX_LISTS} lists at most`);
  }
  return [...lists, list];
}

/** The saved list of that name, compared without case. */
export const listNamed = (
  lists: readonly WorkList[],
  name: string,
): WorkList | null =>
  lists.find((one) => one.name.toLowerCase() === name.trim().toLowerCase()) ??
  null;

// ---- Which app is kept away

/**
 * Apps never kept away, whatever a list says: those the Mac needs to be
 * used at all, and to end the session. Offlane's own is added by the caller.
 */
export const NEVER_BLOCKED: ReadonlySet<string> = new Set([
  FINDER_BUNDLE_ID,
  'com.apple.dock',
  'com.apple.loginwindow',
  'com.apple.systempreferences',
  'com.apple.SecurityAgent',
  'com.apple.UserNotificationCenter',
  'com.apple.notificationcenterui',
  'com.apple.controlcenter',
  'com.apple.Spotlight',
  'com.apple.ScreenSaver.Engine',
  'com.apple.coreservices.uiagent',
]);

/**
 * Whether an app is kept away by a list: one of its apps with **block
 * these**, or one not among them with **allow only these**. An app with no
 * bundle id can't be named in a list, so it is never kept away, nor are
 * those the Mac needs, nor Offlane itself (`own`).
 */
export function listBlocks(
  list: Pick<WorkList, 'mode' | 'apps'> | null,
  bundleId: string,
  own = '',
): boolean {
  if (!list || !bundleId || NEVER_BLOCKED.has(bundleId)) return false;
  if (own && bundleId === own) return false;
  const listed = list.apps.some((app) => app.bundleId === bundleId);
  return list.mode === 'block' ? listed : !listed;
}

/** Whether an app is kept away now: the session is under way, and not on
 *  a break. */
export function sessionBlocks(
  session: RunningSession | null,
  bundleId: string,
  now: number,
  own = '',
): boolean {
  if (!session || now < session.startedAt || now >= endsAt(session)) {
    return false;
  }
  if (currentBreak(session, now)) return false;
  return listBlocks(session.list, bundleId, own);
}

// ---- The time

/** The break under way at `now`, if there is one. */
export const currentBreak = (
  { breaks }: Pick<RunningSession, 'breaks'>,
  now: number,
): WorkBreak | null =>
  breaks.find(({ start, end }) => start <= now && now < end) ?? null;

/** The time on breaks up to `now`: the part of each that has passed. */
export const breakTime = (breaks: readonly WorkBreak[], now: number): number =>
  breaks.reduce(
    (sum, { start, end }) => sum + Math.max(0, Math.min(end, now) - start),
    0,
  );

/** When the session ends: its length after its start, pushed out by each
 *  break, all of a break under way counted. */
export const endsAt = ({
  startedAt,
  length,
  breaks,
}: Pick<RunningSession, 'startedAt' | 'length' | 'breaks'>): number =>
  startedAt + length + breaks.reduce((sum, b) => sum + (b.end - b.start), 0);

/** The time kept on the goal by `now`: since the start, breaks taken out,
 *  and none after the end. */
export function workedBy(
  session: Pick<RunningSession, 'startedAt' | 'length' | 'breaks'>,
  now: number,
): number {
  const until = Math.min(now, endsAt(session));
  if (until <= session.startedAt) return 0;
  return Math.max(
    0,
    until - session.startedAt - breakTime(session.breaks, until),
  );
}

/** The work left at `now`. */
export const workLeft = (
  session: Pick<RunningSession, 'startedAt' | 'length' | 'breaks'>,
  now: number,
): number => Math.max(0, session.length - workedBy(session, now));

/** When the session next needs looking at: as a break ends, or as the
 *  session does. */
export const nextDue = (session: RunningSession, now: number): number =>
  currentBreak(session, now)?.end ?? endsAt(session);

/**
 * The session with a break of `minutes` from `now`. Refused with a reason
 * a person reads: on a break already, the session is over, or it has had as
 * many as it may.
 */
export function takeBreak(
  session: RunningSession,
  now: number,
  minutes: number,
): RunningSession {
  if (now >= endsAt(session)) throw new Error('The work session is over');
  if (currentBreak(session, now)) throw new Error('You are on a break');
  if (session.breaks.length >= MAX_BREAKS) {
    throw new Error(`A session can have ${MAX_BREAKS} breaks at most`);
  }
  if (!(BREAK_MINUTES as readonly number[]).includes(minutes)) {
    throw new Error('Not a break length');
  }
  const start = Math.max(now, session.startedAt);
  return {
    ...session,
    breaks: [...session.breaks, { start, end: start + minutes * MINUTE }],
  };
}

/** The session with the break under way ended at `now`; refused if there
 *  is none. The session's end comes forward by what is left of it. */
export function endBreak(session: RunningSession, now: number): RunningSession {
  const current = currentBreak(session, now);
  if (!current) throw new Error('You aren’t on a break');
  return {
    ...session,
    breaks: session.breaks.map((one) =>
      one === current ? { start: one.start, end: now } : one,
    ),
  };
}

/** The session as the history keeps it, ended at `now`, or at its own end
 *  if that came first. Early if ended with work left. A break under way is
 *  counted up to the end. */
export function finished(session: RunningSession, now: number): PastSession {
  const endedAt = Math.max(session.startedAt, Math.min(now, endsAt(session)));
  const worked = workedBy(session, endedAt);
  return {
    id: session.id,
    goal: session.goal,
    list: session.list?.name ?? '',
    startedAt: session.startedAt,
    endedAt,
    planned: session.length,
    worked,
    breaks: breakTime(session.breaks, endedAt),
    early: worked < session.length,
    blocked: session.blocked,
  };
}

/** The history with one more, the newest first, as long as it may be. */
export const addPast = (
  history: readonly PastSession[],
  past: PastSession,
): PastSession[] =>
  [past, ...history.filter(({ id }) => id !== past.id)]
    .sort((a, b) => b.endedAt - a.endedAt)
    .slice(0, MAX_HISTORY);

// ---- What is shown

/** The session as a face shows it: in the menu bar, and in its view. */
export interface WorkSessionLine {
  goal: string;
  /** The list's name; empty with none. */
  list: string;
  onBreak: boolean;
  /** When the countdown shown reaches nought (ms since 1970): the end of
   *  the break while on one, else the end of the session. */
  until: number;
  /** When the session ends, breaks counted. */
  endsAt: number;
  /** The work left, ms. */
  left: number;
}

export function sessionLine(
  session: RunningSession,
  now: number,
): WorkSessionLine {
  const pause = currentBreak(session, now);
  return {
    goal: session.goal,
    list: session.list?.name ?? '',
    onBreak: pause !== null,
    until: pause?.end ?? endsAt(session),
    endsAt: endsAt(session),
    left: workLeft(session, now),
  };
}

/** The time kept over some days. */
export interface WorkTotal {
  sessions: number;
  /** Those that ran their whole length. */
  completed: number;
  worked: number;
}

export interface WorkTotals {
  today: WorkTotal;
  /** Today and the six days before. */
  week: WorkTotal;
  all: WorkTotal;
}

const noTotal = (): WorkTotal => ({ sessions: 0, completed: 0, worked: 0 });

/**
 * The time kept today, over the last seven days and in all, by the day on
 * the Mac's clock that each session started. A session under way isn't in
 * the history yet, so isn't counted.
 */
export function historyTotals(
  history: readonly PastSession[],
  now: number,
  timeZone: string,
): WorkTotals {
  const dayOf = (at: number) => Math.floor(wallTime(at, timeZone) / DAY);
  const today = dayOf(now);
  const totals = { today: noTotal(), week: noTotal(), all: noTotal() };
  for (const past of history) {
    const ago = today - dayOf(past.startedAt);
    const into = [totals.all];
    if (ago >= 0 && ago < 7) into.push(totals.week);
    if (ago === 0) into.push(totals.today);
    for (const total of into) {
      total.sessions += 1;
      total.worked += past.worked;
      if (!past.early) total.completed += 1;
    }
  }
  return totals;
}

/** A page of the history, the newest first: those that ended before
 *  `before`, if given; `more` says whether older ones are left. */
export function historyPage(
  history: readonly PastSession[],
  before?: number,
  limit = HISTORY_PAGE,
): { sessions: PastSession[]; more: boolean } {
  const older =
    before === undefined
      ? history
      : history.filter(({ endedAt }) => endedAt < before);
  const size = Math.max(1, Math.min(limit, HISTORY_PAGE));
  return { sessions: older.slice(0, size), more: older.length > size };
}

/** "1 h 25 min", "40 min", "under a minute". */
export function writeKept(ms: number): string {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return 'under a minute';
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return [hours && `${hours} h`, rest && `${rest} min`]
    .filter(Boolean)
    .join(' ');
}

/** What a kept-away app is told, as a reminder of the goal. */
export function reminder(
  app: string,
  session: RunningSession,
  ends: string,
): { title: string; body: string } {
  return {
    title: 'Work Session',
    body: `${app} is kept away until ${ends}. Your goal: ${session.goal}`,
  };
}

/** What Work Sessions tells a face, for its own pages. */
export interface WorkSessionsState {
  running: WorkSessionLine | null;
  lists: WorkList[];
  totals: WorkTotals;
}
