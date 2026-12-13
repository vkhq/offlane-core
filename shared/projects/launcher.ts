// SPDX-License-Identifier: GPL-3.0-or-later
// Projects in the launcher: their commands and rows, the rows of the open
// project's files and links, the order search lists things in while a
// project is open, and the form that makes or changes one. Only the rules:
// the core keeps the projects and opens them. No Electron, Node or React
// imports, so every face and the unit tests load it.
import { nameOf } from '../launcher/edgeTray';
import type { FormField, FormValues } from '../launcher/views';
import type { ActionId, LauncherItem, ScoredItem } from '../launcher/types';
import { projectNameProblem, projectUrl } from './read';
import { SAVE_AS_PROJECT_COMMAND } from './save';
import {
  MAX_PROJECT_LINKS,
  type Project,
  PROJECT_COLOUR_TITLES,
  PROJECT_COLOURS,
  type ProjectColour,
  projectIdOfItem,
  projectItemId,
} from './types';

export const NEW_PROJECT_COMMAND = {
  id: 'command:new-project',
  title: 'New Project',
  keywords: ['project', 'workspace', 'make', 'add'],
} as const;

export const CLOSE_PROJECT_COMMAND = {
  id: 'command:close-project',
  title: 'Close Project',
  keywords: ['project', 'put away', 'quit apps', 'workspace'],
} as const;

export const PROJECTS_COMMAND = {
  id: 'command:projects',
  title: 'Projects',
  keywords: ['project', 'workspace', 'switch', 'open'],
} as const;

export const PROJECT_COMMANDS = [
  SAVE_AS_PROJECT_COMMAND,
  NEW_PROJECT_COMMAND,
  CLOSE_PROJECT_COMMAND,
  PROJECTS_COMMAND,
] as const;

/** What can be done to a project's row. A file's or link's row only
 *  opens. */
export const PROJECT_ACTIONS = [
  'open',
  'edit',
  'set-alias',
  'set-hotkey',
  'copy-deep-link',
  'pin',
  'unpin',
  'hide-item',
  'reset-ranking',
  'delete',
] as const satisfies readonly ActionId[];

/** The line under a project's name. */
export const PROJECT_SUBTITLE = 'Project';
export const OPEN_PROJECT_SUBTITLE = 'Project · Open';

// ---- Parts of the open project, as rows

/** A part of a project: one of its files or links, by its place. */
export interface ProjectPart {
  id: string;
  part: 'file' | 'link';
  at: number;
}

const PART = /^project:([0-9a-f]{32}):(file|link):(\d{1,3})$/;

/** The item id of one of a project's files or links. */
export const projectPartItemId = (
  id: string,
  part: 'file' | 'link',
  at: number,
): string => `${projectItemId(id)}:${part}:${at}`;

/** The part an item id names, if it names one. */
export function projectPartOf(itemId: string): ProjectPart | null {
  const found = PART.exec(itemId);
  if (!found) return null;
  return {
    id: found[1],
    part: found[2] as 'file' | 'link',
    at: Number(found[3]),
  };
}

/** The project an item id is of: its own row, or one of its parts. */
export const projectOfItem = (itemId: string): string | null =>
  projectIdOfItem(itemId) ?? projectPartOf(itemId)?.id ?? null;

/** What a project's actions are called; null for those named as they are
 *  everywhere. */
export function projectActionTitle(
  action: ActionId,
  itemId: string,
): string | null {
  if (action !== 'open' && action !== 'edit' && action !== 'delete') {
    return null;
  }
  if (projectPartOf(itemId)) return 'Open';
  if (action === 'delete') return 'Delete Project';
  return action === 'open' ? 'Open Project' : 'Edit Project';
}

/** A web address's host, for a link with no title. */
const hostOf = (url: string): string => {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url;
  }
};

/** A project as a launcher row: found by its name, and by its apps'. */
export function projectItem(project: Project, open: boolean): LauncherItem {
  const apps = project.apps.map(({ name }) => name);
  const parts = [
    apps.length > 0 && apps.slice(0, 4).join(', '),
    project.files.length > 0 &&
      `${project.files.length} ${project.files.length === 1 ? 'file' : 'files'}`,
    project.links.length > 0 &&
      `${project.links.length} ${project.links.length === 1 ? 'link' : 'links'}`,
  ].filter((one): one is string => typeof one === 'string');
  return {
    id: projectItemId(project.id),
    source: 'project',
    title: project.name,
    subtitle: open ? OPEN_PROJECT_SUBTITLE : PROJECT_SUBTITLE,
    keywords: ['project', ...new Set(apps)],
    ...(parts.length > 0 && { description: parts.join(' · ') }),
    actions: [...PROJECT_ACTIONS],
  };
}

/** The open project's files and links, as rows that open them. */
export function projectPartItems(project: Project): LauncherItem[] {
  const subtitle = `In ${project.name}`;
  return [
    ...project.files.map(
      (file, at): LauncherItem => ({
        id: projectPartItemId(project.id, 'file', at),
        source: 'project',
        title: nameOf(file.path),
        subtitle,
        keywords: ['project', project.name],
        label: file.folder ? 'Folder' : 'File',
        actions: ['open'],
      }),
    ),
    ...project.links.map(
      (link, at): LauncherItem => ({
        id: projectPartItemId(project.id, 'link', at),
        source: 'project',
        title: link.title || hostOf(link.url),
        subtitle,
        keywords: ['project', project.name, hostOf(link.url)],
        label: 'Link',
        actions: ['open'],
      }),
    ),
  ];
}

/**
 * Search's rows, with those of the open project (its own row, its files,
 * its links and its recipes, by id in `first`) before the rest, each group
 * in the order it had. Nothing is added or left out: only the order moves.
 */
export function openProjectFirst(
  items: readonly ScoredItem[],
  first: ReadonlySet<string>,
): ScoredItem[] {
  if (first.size === 0) return [...items];
  return [
    ...items.filter(({ item }) => first.has(item.id)),
    ...items.filter(({ item }) => !first.has(item.id)),
  ];
}

/** The open project, as the menu bar shows it. */
export interface ProjectMenuLine {
  id: string;
  name: string;
  colour: ProjectColour;
}

// ---- The form that makes or changes one

const APP_FIELD = 'app:';
const FILE_FIELD = 'file:';

/** The form's fields for a project, or a new one. Its apps and files are
 *  ticked to keep, as Save as Project adds them. */
export function projectFormFields(
  project: Project | null,
  workLists: readonly string[],
): FormField[] {
  const fields: FormField[] = [
    {
      id: 'name',
      kind: 'text',
      label: 'Name',
      value: project?.name ?? '',
      required: true,
    },
    {
      id: 'colour',
      kind: 'dropdown',
      label: 'Colour',
      value: project?.colour ?? 'grey',
      options: PROJECT_COLOURS.map((colour) => ({
        value: colour,
        label: PROJECT_COLOUR_TITLES[colour],
      })),
    },
    {
      id: 'links',
      kind: 'text',
      label: 'Links',
      value: (project?.links ?? []).map(({ url }) => url).join('\n'),
      multiline: true,
      maxLength: 40_000,
      hint: 'Web addresses to open, one on each line',
    },
    {
      id: 'workList',
      kind: 'dropdown',
      label: 'Work Session List',
      value:
        project?.workList && workLists.includes(project.workList)
          ? project.workList
          : '',
      options: [
        { value: '', label: 'None' },
        ...workLists.map((name) => ({ value: name, label: name })),
      ],
    },
  ];
  for (const app of project?.apps ?? []) {
    fields.push({
      id: `${APP_FIELD}${app.bundleId}`,
      kind: 'checkbox',
      label: app.name,
      value: true,
    });
  }
  (project?.files ?? []).forEach((file, at) =>
    fields.push({
      id: `${FILE_FIELD}${at}`,
      kind: 'checkbox',
      label: nameOf(file.path),
      value: true,
    }),
  );
  const first = fields[4];
  if (first) first.hint = 'Untick what this project shouldn’t open';
  return fields;
}

/**
 * What the form came to: the project to keep (checked again by the store),
 * or what is wrong, by field. The form's values were checked against its
 * fields already. `taken` are the other projects' names.
 */
export function readProjectForm(
  values: FormValues,
  project: Project | null,
  taken: readonly string[],
): { project: Record<string, unknown> } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const name = String(values.name ?? '').trim();
  const problem = projectNameProblem(name, taken);
  if (problem) errors.name = problem;
  const lines = String(values.links ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const urls = lines.map(projectUrl);
  if (urls.some((url) => url === null)) {
    errors.links =
      'Use web addresses that start with http:// or https://, one on each line';
  } else if (urls.length > MAX_PROJECT_LINKS) {
    errors.links = `Use up to ${MAX_PROJECT_LINKS} links`;
  }
  if (Object.keys(errors).length > 0) return { errors };
  const before = new Map(
    (project?.links ?? []).map((link) => [link.url, link]),
  );
  const colour = PROJECT_COLOURS.includes(values.colour as ProjectColour)
    ? values.colour
    : 'grey';
  const workList = typeof values.workList === 'string' ? values.workList : '';
  return {
    project: {
      ...project,
      ...(project ? {} : { apps: [], files: [], windows: [], recipes: [] }),
      name,
      colour,
      links: [...new Set(urls as string[])].map(
        (url) => before.get(url) ?? { url, title: '' },
      ),
      apps: (project?.apps ?? []).filter(
        ({ bundleId }) => values[`${APP_FIELD}${bundleId}`] !== false,
      ),
      files: (project?.files ?? []).filter(
        (_, at) => values[`${FILE_FIELD}${at}`] !== false,
      ),
      workList: workList || undefined,
    },
  };
}
