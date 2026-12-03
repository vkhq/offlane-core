// SPDX-License-Identifier: GPL-3.0-or-later
// The engines each tool offers, and downloading them, as methods. Anyone who
// may read the tool list may see which engines this Mac has, why one can't
// run, and what a download would take (names, sizes and states; never a
// path). The download sheet, which also tells how much room the disk has,
// and downloading, stopping, removing and updating an engine's parts need
// `toolkits`, which only Offlane's own app holds.
//
// An engine is named by its area and id, one of its languages by the
// engine and the language's code, a part by its id: each is checked
// against what the app knows by EngineDownloads, as before. A failure's
// words never name a path (a system error from the disk would). This file
// imports no Electron, so the core can carry it as it is.
import type {
  EngineDownloadsView,
  EngineLanguages,
  EngineSheet,
} from '../../shared/engineDownloads';
import type { EngineView } from '../../shared/engines';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import { type EngineDownloads, pageMessage } from '../engines/downloads';
import type { Engines } from '../engines/index';
import { none } from './toolkits';

export type EngineMethodsDeps = {
  engines: Pick<Engines, 'view'>;
  downloads: Pick<
    EngineDownloads,
    'view' | 'languages' | 'sheet' | 'start' | 'cancel' | 'remove' | 'update'
  >;
};

/** `raw` as an object of params, or refused. */
const fields = (raw: unknown): Record<string, unknown> => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Invalid request');
  }
  return raw as Record<string, unknown>;
};

/** An engine (area and id) or one of its languages. Each value's meaning
 *  is checked by EngineDownloads; here only that it is short text. */
export function engineParams(raw: unknown): {
  area: unknown;
  id: unknown;
  language?: unknown;
} {
  const { area, id, language } = fields(raw);
  const short = (value: unknown) =>
    typeof value === 'string' && value.length <= 64;
  if (!short(area) || !short(id)) {
    throw new Error('That engine can’t be downloaded here.');
  }
  if (language !== undefined && !short(language)) {
    throw new Error('That language can’t be downloaded here.');
  }
  return { area, id, ...(language !== undefined && { language }) };
}

/** A part, or an engine's program, by id: `{ id }`. */
export function partParams(raw: unknown): { id: unknown } {
  const { id } = fields(raw);
  if (typeof id !== 'string' || id.length > 64) {
    throw new Error('That isn’t a part of an engine.');
  }
  return { id };
}

/** Runs `work`; a failure's words are said plainly if they name a path. */
async function safe<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new Error(
      pageMessage(error instanceof Error ? error.message : String(error)),
    );
  }
}

/** The language as EngineDownloads takes it: left out when not named. */
const languageOf = (params: { language?: unknown }) =>
  'language' in params ? [params.language] : [];

export function engineMethods(
  deps: EngineMethodsDeps,
): Method<unknown, unknown>[] {
  const { downloads } = deps;
  return [
    defineMethod({
      name: 'engines.view',
      scope: 'catalog.read',
      params: none,
      run: (): EngineView => deps.engines.view(),
    }),
    defineMethod({
      name: 'engines.downloads',
      scope: 'catalog.read',
      params: none,
      run: (): EngineDownloadsView => downloads.view(),
    }),
    defineMethod({
      name: 'engines.languages',
      scope: 'catalog.read',
      params: engineParams,
      run: (_ctx, { area, id }): Promise<EngineLanguages> =>
        safe(() => downloads.languages(area, id)),
    }),
    defineMethod({
      name: 'engines.sheet',
      scope: 'toolkits',
      params: engineParams,
      run: (_ctx, params): Promise<EngineSheet> =>
        safe(() =>
          downloads.sheet(params.area, params.id, ...languageOf(params)),
        ),
    }),
    // Resolves once it has started, or at once if it is already under way.
    defineMethod({
      name: 'engines.download',
      scope: 'toolkits',
      params: engineParams,
      run: (_ctx, params): Promise<void> =>
        safe(() =>
          downloads.start(params.area, params.id, ...languageOf(params)),
        ),
    }),
    defineMethod({
      name: 'engines.cancel',
      scope: 'toolkits',
      params: engineParams,
      run: (_ctx, params): Promise<void> =>
        safe(() =>
          downloads.cancel(params.area, params.id, ...languageOf(params)),
        ),
    }),
    // Refused while a queued or running job needs the part.
    defineMethod({
      name: 'engines.remove',
      scope: 'toolkits',
      params: partParams,
      run: (_ctx, { id }): Promise<void> => safe(() => downloads.remove(id)),
    }),
    defineMethod({
      name: 'engines.update',
      scope: 'toolkits',
      params: partParams,
      run: (_ctx, { id }): Promise<void> => safe(() => downloads.update(id)),
    }),
  ] as Method<unknown, unknown>[];
}

/** Adds the engines' methods to `registry`. */
export function addEngineMethods(
  registry: Registry,
  deps: EngineMethodsDeps,
): void {
  for (const method of engineMethods(deps)) registry.add(method);
}
