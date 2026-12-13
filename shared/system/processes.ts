// SPDX-License-Identifier: GPL-3.0-or-later
// The Mac's processes as `ps` and `lsof` print them: each one's number, its
// parent, its owner, when it started, its program and the folder it runs
// in. A command line can hold a password or a token, so what is kept of one
// is only ever its program's name, its script's file name and its folder's
// name: the rest is read here and let go of at once. Pure: what the
// programs printed is passed in, so the reading is tested on fixed texts.

/** Where `ps` is, and how it is asked for each process: its number, its
 *  parent's, its owner, when it started, its terminal and its program, last
 *  because a program's path can hold spaces. */
export const PS_FILE = '/bin/ps';
export const PS_TABLE_ARGS: readonly string[] = [
  '-axww',
  '-o',
  'pid=,ppid=,uid=,lstart=,tty=,comm=',
];
/** And for each process's command line, read only for its script's name. */
export const PS_ARGS_ARGS: readonly string[] = ['-axww', '-o', 'pid=,args='];

/** Where `lsof` is. */
export const LSOF_FILE = '/usr/sbin/lsof';
/** The most processes whose folders are asked for at once. */
export const MAX_FOLDER_PIDS = 200;

/** What `lsof` is asked for the working folders of some processes: only
 *  where each is, never what is in it, so macOS asks the person nothing. */
export function folderArgs(pids: readonly number[]): string[] {
  const asked = [...new Set(pids.filter(isPid))].slice(0, MAX_FOLDER_PIDS);
  return ['-nP', '-a', '-d', 'cwd', '-p', asked.join(','), '-F', 'pn'];
}

/** Where macOS's own programs are: what runs from them is never ended. */
export const SYSTEM_FOLDERS: readonly string[] = [
  '/System/',
  '/usr/libexec/',
  '/usr/sbin/',
  '/sbin/',
];

/** One process, with only what may be shown of it. */
export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** Its owner's user number. */
  uid: number;
  /** When it started, in the Mac's own time, to the second:
   *  "2026-12-13T10:22:01". With the number, this tells it apart from a
   *  later process given the same number. */
  started: string;
  /** Its program's file name: "node", "Google Chrome Helper". */
  name: string;
  /** The app it is part of, by the outermost app its program is in; null
   *  for one that isn't in an app. */
  app: string | null;
  /** Whether it is that app's own program, not one of its helpers, so it
   *  can be asked to quit as an app is. */
  isApp: boolean;
  /** The file name of the script it runs, for a program that runs one:
   *  "server.js" for node, "http.server" for python's -m. */
  script: string | null;
  /** Its working folder's name, where that was read. */
  folder: string | null;
  /** It runs in a terminal's window, rather than behind one. */
  terminal?: true;
  /** Whether it runs from one of macOS's own folders. */
  system: boolean;
  /** Whether it is one of Offlane's own. */
  own: boolean;
}

/** One line of `ps`'s table, before the command lines are read. */
export interface PsRow {
  pid: number;
  ppid: number;
  uid: number;
  started: string;
  /** Its program as `ps` names it: a full path for most, and only a name
   *  for some started from a shell. */
  program: string;
  /** It runs in a terminal's window. */
  terminal?: true;
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

const isPid = (n: number) => Number.isInteger(n) && n > 0 && n < 2 ** 31;

const two = (n: number) => String(n).padStart(2, '0');

/**
 * When a process started, from `ps`'s lstart in the C locale ("Sat Dec 13
 * 10:22:01 2026"), as "2026-12-13T10:22:01"; null for anything else.
 */
export function readStart(words: readonly string[]): string | null {
  if (words.length !== 5) return null;
  const [, monthName, dayText, time, yearText] = words;
  const month = MONTHS.indexOf(monthName);
  const day = Number(dayText);
  const year = Number(yearText);
  const clock = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(time);
  if (month < 0 || !clock || !Number.isInteger(day) || day < 1 || day > 31) {
    return null;
  }
  if (!Number.isInteger(year) || year < 1970 || year > 9999) return null;
  const [hour, minute, second] = clock.slice(1).map(Number);
  if (hour > 23 || minute > 59 || second > 60) return null;
  return `${year}-${two(month + 1)}-${two(day)}T${two(hour)}:${two(minute)}:${two(second)}`;
}

/** When a process started, in milliseconds, read in the Mac's own time;
 *  null if `started` isn't one `readStart` gave. */
export function startedAt(started: string): number | null {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(
    started,
  );
  if (!parts) return null;
  const [year, month, day, hour, minute, second] = parts.slice(1).map(Number);
  return new Date(year, month - 1, day, hour, minute, second).getTime();
}

/** How long something has run, in short words: "40 s", "12 min", "2 h",
 *  "3 days". */
export function runningFor(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  return days === 1 ? '1 day' : `${days} days`;
}

/** What `ps -axww -o pid=,ppid=,uid=,lstart=,tty=,comm=` printed, a row for
 *  each line it could read. */
export function readPsTable(text: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of text.split('\n')) {
    const words = line.trim().split(/\s+/);
    if (words.length < 9) continue;
    const [pid, ppid, uid] = words.slice(0, 3).map(Number);
    if (!isPid(pid) || !Number.isInteger(ppid) || ppid < 0) continue;
    if (!Number.isInteger(uid) || uid < 0) continue;
    const started = readStart(words.slice(3, 8));
    if (started === null) continue;
    const rest = line.trim().replace(/^(\S+\s+){8}/, '');
    // Which terminal it runs in, "ttys003", or "??" for none.
    const tty = /^(\?\?|ttys?\w+|console)\s+/.exec(rest);
    // The program is the rest of the line, spaces and all; in brackets,
    // for one that has ended and is only waited for by what started it.
    const program = rest.slice(tty?.[0].length ?? 0).trim();
    if (program.length === 0 || /^\(.*\)$/.test(program)) continue;
    rows.push({
      pid,
      ppid,
      uid,
      started,
      program,
      ...(tty?.[1].startsWith('tty') && { terminal: true }),
    });
  }
  return rows;
}

/** A path's last part. */
const lastPart = (path: string) => path.split('/').at(-1) ?? path;

/**
 * A program's file name; a login shell's "-zsh" is "zsh". A program can
 * give itself any title in place of its path, its whole command line
 * included ("npm exec serve --token=…"), so of what isn't a full path only
 * the first word is ever kept.
 */
export function programName(program: string): string {
  const path = program.startsWith('/')
    ? program.replace(/\/+$/, '')
    : (program.trim().split(/\s+/)[0] ?? '').replace(/:+$/, '');
  return lastPart(path).replace(/^-/, '') || 'Unknown';
}

/** Programs that are in an app's folders without being part of an app a
 *  person opens: Python runs as an app inside its own framework, and Xcode
 *  carries command-line tools. */
function carriedTool(program: string): boolean {
  const app = program.indexOf('.app/');
  const framework = program.indexOf('.framework/');
  return (
    (framework >= 0 && framework < app) ||
    program.includes('.app/Contents/Developer/')
  );
}

/** The outermost app a program is in, by its name; null if none. */
export function appIn(program: string): string | null {
  if (carriedTool(program)) return null;
  const part = program
    .split('/')
    .find((one) => one.endsWith('.app') && one.length > 4);
  return part ? part.slice(0, -4) : null;
}

/** Whether a program is an app's own, not a helper inside it: the only
 *  app in its path, and right in its Contents/MacOS. */
export function isAppProgram(program: string): boolean {
  if (appIn(program) === null) return false;
  if (program.split('/').filter((one) => one.endsWith('.app')).length !== 1) {
    return false;
  }
  return /^\/(?:[^/]+\/)*[^/]+\.app\/Contents\/MacOS\/[^/]+$/.test(program);
}

/** Whether a program runs from one of macOS's own folders. */
export const isSystemProgram = (program: string) =>
  SYSTEM_FOLDERS.some((folder) => program.startsWith(folder));

/** Programs that run a script, which is named in place of them. */
const RUNS_SCRIPT =
  /^(node|nodejs|bun|deno|python[\d.]*|Python|ruby|perl[\d.]*|php|java|bash|sh|zsh|dash|fish|osascript)$/;

/** Their options that take the next word as their value. */
const TAKES_VALUE = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-W',
  '-X',
  '-I',
  '-cp',
  '-classpath',
  '--config',
]);

/** Their options after which code follows, not a script. */
const CODE_FOLLOWS = new Set(['-e', '--eval', '-p', '--print', '-c']);

/** What a script's file name may look like; anything else isn't kept. */
const SCRIPT_NAME = /^[\w@+.,-]{1,80}$/;

/** A script's path, which may hold spaces, ends in one of these. */
const SCRIPT_END = /\.(?:[cm]?[jt]sx?|py|rb|pl|php|sh|jar)$/;

/**
 * The file name of the script a program runs, from its command line, or
 * null. Only the words before the script are looked at, and only its file
 * name is given back: nothing after it is read, so no argument is kept.
 */
export function scriptOf(program: string, args: string): string | null {
  const name = programName(program);
  if (!RUNS_SCRIPT.test(name)) return null;
  let rest = args.trim();
  // The program itself comes first: by the path ps gave, or a first word.
  if (rest === program || rest.startsWith(`${program} `)) {
    rest = rest.slice(program.length);
  } else {
    rest = rest.replace(/^\S+/, '');
  }
  const words = rest.trim().split(/\s+/).filter(Boolean);
  for (let at = 0; at < words.length && at < 12; at += 1) {
    const word = words[at];
    if (CODE_FOLLOWS.has(word)) return null;
    if (word === '-m' || word === '-jar') return nameOf(words[at + 1]);
    if (TAKES_VALUE.has(word)) {
      at += 1;
      continue;
    }
    if (word.startsWith('-')) continue;
    // deno and bun take what to do first.
    if ((name === 'deno' || name === 'bun') && word === 'run') continue;
    if (word.includes('/') && !SCRIPT_END.test(word)) {
      // A path with spaces in it: as far as a word a script's name ends in.
      for (let more = at + 1; more < words.length && more < at + 8; more += 1) {
        const joined = words.slice(at, more + 1).join(' ');
        if (SCRIPT_END.test(joined)) return nameOf(joined);
      }
    }
    return nameOf(word);
  }
  return null;
}

/** A script's file name, if it reads as one. */
function nameOf(path: string | undefined): string | null {
  if (path === undefined) return null;
  const name = lastPart(path);
  return SCRIPT_NAME.test(name) && !name.startsWith('-') ? name : null;
}

/**
 * Each process's script, from what `ps -axww -o pid=,args=` printed and the
 * table's programs. Only the scripts' names leave here.
 */
export function readScripts(
  text: string,
  programs: ReadonlyMap<number, string>,
): Map<number, string> {
  const scripts = new Map<number, string>();
  for (const line of text.split('\n')) {
    const found = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!found) continue;
    const pid = Number(found[1]);
    const program = programs.get(pid);
    if (program === undefined) continue;
    const script = scriptOf(program, found[2]);
    if (script !== null) scripts.set(pid, script);
  }
  return scripts;
}

/**
 * The processes, from `ps`'s table and its command lines. `ownApps` are
 * Offlane's own bundles, whose programs are its own.
 */
export function readProcesses(
  table: string,
  args: string | null,
  ownApps: readonly string[] = [],
): ProcessInfo[] {
  const rows = readPsTable(table);
  const scripts =
    args === null
      ? new Map<number, string>()
      : readScripts(args, new Map(rows.map((row) => [row.pid, row.program])));
  const own = ownApps
    .filter((app) => app.startsWith('/') && app.length > 1)
    .map((app) => `${app.replace(/\/+$/, '')}/`);
  return rows.map((row) => ({
    pid: row.pid,
    ppid: row.ppid,
    uid: row.uid,
    started: row.started,
    name: programName(row.program),
    ...(row.terminal && { terminal: true }),
    app: appIn(row.program),
    isApp: isAppProgram(row.program),
    script: scripts.get(row.pid) ?? null,
    folder: null,
    system: isSystemProgram(row.program),
    own: own.some((app) => row.program.startsWith(app)),
  }));
}

/**
 * Each process's working folder, by its name only, from what `lsof -d cwd
 * -F pn` printed: a "p" line for each process, then its "n" line.
 */
export function readFolders(text: string): Map<number, string> {
  const folders = new Map<number, string>();
  let pid: number | null = null;
  for (const line of text.split('\n')) {
    const field = line[0];
    const value = line.slice(1);
    if (field === 'p') {
      const n = Number(value);
      pid = isPid(n) ? n : null;
    } else if (field === 'n' && pid !== null && value.startsWith('/')) {
      // The root folder has no name to show.
      const name = lastPart(value.replace(/\/+$/, ''));
      if (name) folders.set(pid, name);
    }
  }
  return folders;
}

/** Scripts that are a package manager's own, which go by its name. */
const MANAGER_SCRIPT = /^(npm|npx|yarn|pnpm|pnpx|corepack)(?:-cli)?\.[cm]?js$/;

/** What a process is called in a list: its app for an app's own program,
 *  its script for one that runs one ("npm" for npm's own), else its
 *  program's name. */
export function shownName(process: ProcessInfo): string {
  if (process.isApp && process.app) return process.app;
  if (process.script === null) return process.name;
  return MANAGER_SCRIPT.exec(process.script)?.[1] ?? process.script;
}
