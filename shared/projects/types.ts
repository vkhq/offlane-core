// SPDX-License-Identifier: GPL-3.0-or-later
// A project: the apps, files, folders, links and windows that belong to one
// piece of work, kept so they can be opened together and put away again.
// Every part is optional. Only the shapes and limits are here; reading one
// back is read.ts's, and the core keeps them. No Electron, Node or React
// imports, so every face and the unit tests load it.
import type { SettleableFile } from '../launcher/edgeTray';
import type { Rect } from '../windows/layout';

/** The format of a project as it is kept, bumped with each change to it. */
export const PROJECT_VERSION = 1;

/** The colours a project may have, as names: each face draws them with its
 *  own theme's tokens. */
export const PROJECT_COLOURS = [
  'grey',
  'red',
  'orange',
  'yellow',
  'green',
  'teal',
  'blue',
  'purple',
  'pink',
] as const;
export type ProjectColour = (typeof PROJECT_COLOURS)[number];

export const PROJECT_COLOUR_TITLES: Record<ProjectColour, string> = {
  grey: 'Grey',
  red: 'Red',
  orange: 'Orange',
  yellow: 'Yellow',
  green: 'Green',
  teal: 'Teal',
  blue: 'Blue',
  purple: 'Purple',
  pink: 'Pink',
};

/** The most of each kept: far more than one piece of work needs. */
export const MAX_PROJECTS = 50;
export const MAX_PROJECT_APPS = 30;
export const MAX_PROJECT_FILES = 100;
export const MAX_PROJECT_LINKS = 200;
export const MAX_PROJECT_WINDOWS = 60;
export const MAX_PROJECT_RECIPES = 20;
/** The largest project kept, as JSON: well under what one answer over the
 *  socket may be. */
export const MAX_PROJECT_BYTES = 256 * 1024;

/** An app the project opens, by its bundle id, with its name and where its
 *  bundle was, to open it by if macOS no longer knows it. */
export interface ProjectApp {
  bundleId: string;
  name: string;
  path: string;
}

/** A file or folder the project opens, kept so that it is found again
 *  after it is moved or renamed (see fileFinder.ts). */
export interface ProjectFile extends SettleableFile {
  /** The app to open it in, by bundle id; its own app where absent. */
  app?: string;
}

/** A web page the project opens: http or https only. */
export interface ProjectLink {
  url: string;
  /** Its title, to show; empty where it had none. */
  title: string;
  /** The browser to open it in, by bundle id; the default one where
   *  absent. */
  browser?: string;
}

/** One window of the project's layout: its app, its title as it was saved,
 *  which it is found again by, and where it was. */
export interface ProjectWindow {
  bundleId: string;
  title: string;
  frame: Rect;
}

export interface Project {
  v: typeof PROJECT_VERSION;
  id: string;
  name: string;
  colour: ProjectColour;
  apps: ProjectApp[];
  files: ProjectFile[];
  links: ProjectLink[];
  windows: ProjectWindow[];
  /** A Work Session list, by its name, to start a session with. */
  workList?: string;
  /** A Markdown file in the Notes Folder for this piece of work. */
  notes?: ProjectFile;
  /** Recipes kept, by id, offered first while the project is open. */
  recipes: string[];
}

const PROJECT_ID = /^[0-9a-f]{32}$/;

/** Whether `value` looks like a project's id: the core makes them. */
export const isProjectId = (value: unknown): value is string =>
  typeof value === 'string' && PROJECT_ID.test(value);

const ITEM_START = 'project:';

/** A project's launcher item id. */
export const projectItemId = (id: string): string => `${ITEM_START}${id}`;

/** The project a launcher item id names, if it names one; whether it is
 *  still kept is the core's to say. */
export function projectIdOfItem(itemId: string): string | null {
  if (!itemId.startsWith(ITEM_START)) return null;
  const id = itemId.slice(ITEM_START.length);
  return isProjectId(id) ? id : null;
}
