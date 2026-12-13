// SPDX-License-Identifier: GPL-3.0-or-later
// Reading a project back, from the core's own file, a backup or a face,
// each as untrusted as the others: every part is checked, anything
// misshapen is left out, and no more is kept than may be. Also what is
// missing from a project on this Mac now: an app not installed, a file gone
// or a window on a display that isn't connected. No Electron, Node or React
// imports, so every face and the unit tests load it.
import { isBundleId } from '../launcher/clipboard';
import { isTrayPath, nameOf } from '../launcher/edgeTray';
import {
  isAppPath,
  keepableUrl,
  namesLine,
  plainTitle,
} from '../launcher/shelf';
import { type Display, type Rect, readRect } from '../windows/layout';
import { nameProblem } from '../windows/saved';
import { isRecipeId } from '../recipes/types';
import {
  isProjectId,
  MAX_PROJECT_APPS,
  MAX_PROJECT_FILES,
  MAX_PROJECT_LINKS,
  MAX_PROJECT_RECIPES,
  MAX_PROJECT_WINDOWS,
  type Project,
  type ProjectApp,
  type ProjectColour,
  PROJECT_COLOURS,
  PROJECT_VERSION,
  type ProjectFile,
  type ProjectLink,
  type ProjectWindow,
} from './types';

const MAX_APP_NAME = 120;
const MAX_LIST_NAME = 60;
const MAX_BOOKMARK = 16_384;
const DISK_NUMBER = /^\d{1,20}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isText = (value: unknown, most: number): value is string =>
  typeof value === 'string' && value.length <= most && !/[\p{Cc}]/u.test(value);

/** A link a project may open: a web page, http or https, and nothing
 *  else, so a project can never start a program or open a file by a link.
 *  Null for anything else. */
export function projectUrl(value: unknown): string | null {
  const url = keepableUrl(value);
  if (!url) return null;
  return /^https?:/i.test(url) ? url : null;
}

/** Why a project's name can't be used; null if it can. `taken` are the
 *  other projects' names. */
export const projectNameProblem = (
  name: string,
  taken: readonly string[],
): string | null => nameProblem(name, taken);

function readApp(value: unknown): ProjectApp | null {
  if (!isRecord(value)) return null;
  const { bundleId, name, path } = value;
  if (!isBundleId(bundleId) || !isAppPath(path)) return null;
  return {
    bundleId,
    name:
      isText(name, MAX_APP_NAME) && name.trim() !== ''
        ? name
        : nameOf(path).replace(/\.app$/i, ''),
    path,
  };
}

/** Files that run something as they are opened, rather than show it: a
 *  program, a script, an installer or a link file. A project never keeps
 *  one, so opening a project can't run anything it doesn't name as an
 *  app. */
const RUNS = new Set([
  'app',
  'command',
  'tool',
  'sh',
  'bash',
  'zsh',
  'csh',
  'ksh',
  'fish',
  'py',
  'pl',
  'rb',
  'js',
  'jar',
  'pkg',
  'mpkg',
  'terminal',
  'workflow',
  'action',
  'scpt',
  'scptd',
  'applescript',
  'osax',
  'prefpane',
  'kext',
  'webloc',
  'inetloc',
  'fileloc',
  'url',
  'shortcut',
  'mobileconfig',
  'configprofile',
]);

/** Whether a file opened would run something; one with no name ending,
 *  which may be a program, is taken to. Folders run nothing. */
export function opensAsProgram(where: string, folder: boolean): boolean {
  const name = nameOf(where);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return !folder;
  const ending = name.slice(dot + 1).toLowerCase();
  // A bundle opened as a folder is still the program.
  return RUNS.has(ending);
}

/** A kept file. Who it is on its disk may be unknown (empty), as for one
 *  restored from a backup: it is learnt again the next time it is found. */
export function readProjectFile(value: unknown): ProjectFile | null {
  if (!isRecord(value)) return null;
  const { path, folder, dev, ino, bookmark, app } = value;
  if (!isTrayPath(path) || opensAsProgram(path, folder === true)) return null;
  const known =
    typeof dev === 'string' &&
    typeof ino === 'string' &&
    DISK_NUMBER.test(dev) &&
    DISK_NUMBER.test(ino);
  const marked =
    typeof bookmark === 'string' &&
    bookmark.length <= MAX_BOOKMARK &&
    BASE64.test(bookmark);
  return {
    path,
    folder: folder === true,
    dev: known ? dev : '',
    ino: known ? ino : '',
    ...(marked && { bookmark }),
    ...(isBundleId(app) && { app }),
  };
}

function readLink(value: unknown): ProjectLink | null {
  if (!isRecord(value)) return null;
  const url = projectUrl(value.url);
  if (!url) return null;
  return {
    url,
    title: typeof value.title === 'string' ? plainTitle(value.title) : '',
    ...(isBundleId(value.browser) && { browser: value.browser }),
  };
}

function readWindow(value: unknown): ProjectWindow | null {
  if (!isRecord(value)) return null;
  const { bundleId, title, frame } = value;
  const rect = readRect(frame);
  if (!isBundleId(bundleId) || !rect) return null;
  return {
    bundleId,
    title: typeof title === 'string' ? plainTitle(title) : '',
    frame: rect,
  };
}

/** Each of a list read, misshapen ones left out, each `key` once, and no
 *  more than `most`. */
function readList<T>(
  value: unknown,
  read: (one: unknown) => T | null,
  most: number,
  key?: (one: T) => string,
): T[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const one of value as unknown[]) {
    if (kept.length >= most) break;
    const item = read(one);
    if (!item) continue;
    if (key) {
      const k = key(item);
      if (seen.has(k)) continue;
      seen.add(k);
    }
    kept.push(item);
  }
  return kept;
}

/** What reading a project came to: the project, one written by a later
 *  version of Offlane (kept as it is, but not offered), or nothing. */
export type ReadProject =
  | { ok: true; project: Project }
  | { ok: false; later: boolean };

/**
 * A project as it was kept, made sound. Every part is optional, so one
 * kept before a part existed reads with that part empty. One whose id or
 * name isn't sound isn't one. One of a later version is said to be, so
 * that it can be kept untouched rather than lost. Never throws.
 */
export function readProject(value: unknown): ReadProject {
  if (!isRecord(value)) return { ok: false, later: false };
  const { v, id, name, colour } = value;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > PROJECT_VERSION) {
    return { ok: false, later: true };
  }
  if (v !== PROJECT_VERSION && v !== undefined) {
    return { ok: false, later: false };
  }
  if (!isProjectId(id) || typeof name !== 'string') {
    return { ok: false, later: false };
  }
  if (projectNameProblem(name, []) !== null || name !== name.trim()) {
    return { ok: false, later: false };
  }
  const notes = readProjectFile(value.notes);
  const list = value.workList;
  return {
    ok: true,
    project: {
      v: PROJECT_VERSION,
      id,
      name,
      colour: PROJECT_COLOURS.includes(colour as ProjectColour)
        ? (colour as ProjectColour)
        : 'grey',
      apps: readList(
        value.apps,
        readApp,
        MAX_PROJECT_APPS,
        ({ bundleId }) => bundleId,
      ),
      files: readList(
        value.files,
        readProjectFile,
        MAX_PROJECT_FILES,
        ({ path }) => path,
      ),
      links: readList(
        value.links,
        readLink,
        MAX_PROJECT_LINKS,
        ({ url }) => url,
      ),
      windows: readList(value.windows, readWindow, MAX_PROJECT_WINDOWS),
      ...(isText(list, MAX_LIST_NAME) &&
        list.trim() !== '' && { workList: list }),
      ...(notes && !notes.folder && /\.md$/i.test(notes.path) && { notes }),
      recipes: readList(
        value.recipes,
        (one) => (isRecipeId(one) ? one : null),
        MAX_PROJECT_RECIPES,
        (one) => one,
      ),
    },
  };
}

/** A project's file as it goes into a backup or to another Mac: who it is
 *  on this disk and macOS's bookmark mean nothing elsewhere, so only where
 *  it was goes. */
export const portableFile = ({
  path,
  folder,
  app,
}: ProjectFile): ProjectFile => ({
  path,
  folder,
  dev: '',
  ino: '',
  ...(app && { app }),
});

/** A project with its files made portable, for a backup. */
export const portableProject = (project: Project): Project => ({
  ...project,
  files: project.files.map(portableFile),
  ...(project.notes && { notes: portableFile(project.notes) }),
});

// ---- What is missing on this Mac now

/** Whether a window kept was on no display connected now: it then goes on
 *  the nearest one as it is put back. */
export const offDisplay = (frame: Rect, displays: readonly Display[]) =>
  !displays.some(
    ({ frame: on }) =>
      frame.x < on.x + on.width &&
      frame.x + frame.width > on.x &&
      frame.y < on.y + on.height &&
      frame.y + frame.height > on.y,
  );

/** What is missing from a project, as it was looked for. */
export interface ProjectMissing {
  /** Apps not installed. */
  apps: readonly ProjectApp[];
  /** Files and folders not found anywhere. */
  files: readonly ProjectFile[];
  /** How many windows were on a display that isn't connected. */
  offDisplay: number;
}

/** What is missing, in plain lines; none when nothing is. */
export function missingLines({
  apps,
  files,
  offDisplay: off,
}: ProjectMissing): string[] {
  const lines: string[] = [];
  if (apps.length > 0) {
    const names = apps.map(({ name }) => name);
    lines.push(
      `${namesLine(names)} ${names.length === 1 ? 'isn’t' : 'aren’t'} installed`,
    );
  }
  if (files.length > 0) {
    const names = files.map(({ path }) => nameOf(path));
    lines.push(`${namesLine(names)} can’t be found`);
  }
  if (off > 0) {
    lines.push(
      off === 1
        ? '1 window was on a display that isn’t connected, so it goes on the nearest one'
        : `${off} windows were on a display that isn’t connected, so they go on the nearest one`,
    );
  }
  return lines;
}
