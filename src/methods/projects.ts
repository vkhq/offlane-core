// SPDX-License-Identifier: GPL-3.0-or-later
// Projects as methods: listing, keeping and deleting them, and opening,
// closing and switching them. Every one needs `launcher`, which only
// Offlane's own app holds and no grant ever may: a project names the
// person's apps, files and sites, and opening one starts apps.
//
// Each refuses a params object with any field it doesn't name, and an id
// that isn't one a project could have; the store checks a project itself,
// as untrusted as anything else. No Electron import.
import { isProjectId, MAX_PROJECT_BYTES } from '../../shared/projects/types';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { ProjectOpener } from '../projects/opener';
import type { ProjectStore } from '../projects/store';

export interface ProjectMethodsDeps {
  store: Pick<
    ProjectStore,
    'list' | 'get' | 'save' | 'remove' | 'browsers' | 'allowBrowser'
  >;
  opener: Pick<ProjectOpener, 'switchTo' | 'close' | 'currentId'>;
}

/** A params object's fields; anything else is refused. */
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

const byId = (raw: unknown) => {
  const { id } = fields(raw, ['id']);
  if (!isProjectId(id)) throw new Error('Invalid request');
  return { id };
};

/** A project as sent: only its shape and size are looked at here. */
function projectOf(raw: unknown): { project: unknown } {
  const { project } = fields(raw, ['project']);
  if (
    typeof project !== 'object' ||
    project === null ||
    Array.isArray(project)
  ) {
    throw new Error('Invalid request');
  }
  let size: number;
  try {
    size = Buffer.byteLength(JSON.stringify(project));
  } catch {
    throw new Error('Invalid request');
  }
  if (size > MAX_PROJECT_BYTES) throw new Error('That project is too large');
  return { project };
}

export function projectMethods(
  deps: ProjectMethodsDeps,
): Method<unknown, unknown>[] {
  const { store, opener } = deps;
  const methods = [
    // Every project, and which is open now.
    defineMethod({
      name: 'projects.list',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async () => ({
        projects: await store.list(),
        open: opener.currentId(),
      }),
    }),
    defineMethod({
      name: 'projects.get',
      scope: 'launcher',
      params: byId,
      run: async (_ctx, { id }) => ({ project: await store.get(id) }),
    }),
    // Keeps a project: a new one without an id, else in place of its own.
    defineMethod({
      name: 'projects.save',
      scope: 'launcher',
      params: projectOf,
      run: async (_ctx, { project }) => ({
        project: await store.save(project),
      }),
    }),
    // Deletes a project; its apps, files and links are left alone.
    defineMethod({
      name: 'projects.remove',
      scope: 'launcher',
      params: byId,
      run: async (_ctx, { id }) => {
        await store.remove(id);
        return {};
      },
    }),
    // Opens a project, closing the one open before; what it says once it
    // has. The work goes on if the caller goes.
    defineMethod({
      name: 'projects.open',
      scope: 'launcher',
      params: byId,
      run: async (_ctx, { id }) => ({ said: await opener.switchTo(id) }),
    }),
    // Puts away what opening a project started; nothing is forced.
    defineMethod({
      name: 'projects.close',
      scope: 'launcher',
      params: byId,
      run: async (_ctx, { id }) => ({ said: await opener.close(id) }),
    }),
    // The browsers Save as Project may read the tabs of: none until the
    // person allows one. Private windows are never read.
    defineMethod({
      name: 'projects.browsers',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async () => ({ browsers: await store.browsers() }),
    }),
    // Allows a browser, or stops reading it. Only a browser Offlane can
    // read may be allowed; anything else is refused by the store.
    defineMethod({
      name: 'projects.allowBrowser',
      scope: 'launcher',
      params: (raw) => {
        const { bundleId, allowed } = fields(raw, ['bundleId', 'allowed']);
        if (typeof bundleId !== 'string' || typeof allowed !== 'boolean') {
          throw new Error('Invalid request');
        }
        return { bundleId, allowed };
      },
      run: async (_ctx, { bundleId, allowed }) => ({
        browsers: await store.allowBrowser(bundleId, allowed),
      }),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

export function addProjectMethods(
  registry: Registry,
  deps: ProjectMethodsDeps,
): void {
  for (const method of projectMethods(deps)) registry.add(method);
}
