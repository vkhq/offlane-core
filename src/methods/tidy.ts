// SPDX-License-Identifier: GPL-3.0-or-later
// Disk Tidy as methods: its three parts' scans, the pages of what each
// found, and moving what the person ticks to the Trash, for the view that
// draws them. Every one needs `launcher`, which only Offlane's own app
// holds and no grant ever may: the answers say what is in the person's home
// folder, and the Trash takes it away.
//
// Every argument is untrusted: each is checked here for its shape, and
// each part checks it again against what its last scan found. Things are
// named only by the ids a scan gave them, so nothing a caller sends can
// point at a path. No Electron import.
import type { TidyMethods, TidyReports } from '../../shared/tidy/api';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { AppTidy } from '../tidy/apps';
import type { DuplicateFinder } from '../tidy/duplicates';
import type { DiskTidy } from '../tidy/scan';
import { none } from './toolkits';

export type TidyMethodsDeps = {
  tidy: {
    disk: Pick<
      DiskTidy,
      'scan' | 'report' | 'items' | 'moveToTrash' | 'emptyTrash'
    >;
    duplicates: Pick<
      DuplicateFinder,
      'scan' | 'report' | 'groups' | 'moveToTrash'
    >;
    apps: Pick<AppTidy, 'scan' | 'report' | 'items' | 'moveToTrash'>;
  };
};

type Result<Name extends keyof TidyMethods> = TidyMethods[Name]['result'];

/** Most ids named in one move: as many as one part moves in one go. */
const MOST_IDS = 10_000;

/** The longest id a scan gives: "<scan>-<number>". */
const MOST_ID_LENGTH = 32;

/** A params object's fields; anything else, or a field not among `names`,
 *  is refused, so a caller can't hide data in a call. */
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

/** A whole number, if given: the part checks it against what it offers. */
function count(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value)) throw new Error('Invalid request');
  return value as number;
}

/** A short name, if given: the part checks it against those it has. */
function name(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 64) {
    throw new Error('Invalid request');
  }
  return value;
}

/** A page: where it starts, and how long it is. */
function page(raw: unknown, key: string) {
  const given = fields(raw, [key, 'offset', 'limit']);
  return {
    [key]: name(given[key]),
    offset: count(given.offset),
    limit: count(given.limit),
  };
}

/** The ids of what a scan found, to move. */
function ids(raw: unknown): { ids: string[] } {
  const { ids: given } = fields(raw, ['ids']);
  if (
    !Array.isArray(given) ||
    given.length > MOST_IDS ||
    !given.every(
      (id) =>
        typeof id === 'string' && id.length > 0 && id.length <= MOST_ID_LENGTH,
    )
  ) {
    throw new Error('Invalid request');
  }
  return { ids: given as string[] };
}

/** Leaves out what wasn't given, so each part's defaults hold. */
const given = <T extends Record<string, unknown>>(params: T) =>
  Object.fromEntries(
    Object.entries(params).filter(([, value]) => value !== undefined),
  ) as Partial<T>;

export function tidyMethods(deps: TidyMethodsDeps): Method<unknown, unknown>[] {
  const { disk, duplicates, apps } = deps.tidy;
  const methods = [
    defineMethod({
      name: 'tidy.reports',
      scope: 'launcher',
      params: none,
      run: (): TidyReports => ({
        disk: disk.report(),
        duplicates: duplicates.report(),
        apps: apps.report(),
      }),
    }),
    defineMethod({
      name: 'tidy.scan',
      scope: 'launcher',
      params: (raw) =>
        given({ downloadAge: count(fields(raw, ['downloadAge']).downloadAge) }),
      run: (_ctx, options): Promise<Result<'tidy.scan'>> => disk.scan(options),
    }),
    defineMethod({
      name: 'tidy.items',
      scope: 'launcher',
      params: (raw) => given(page(raw, 'rule')),
      run: (_ctx, query): Result<'tidy.items'> => disk.items(query),
    }),
    defineMethod({
      name: 'tidy.trash',
      scope: 'launcher',
      params: ids,
      run: (_ctx, { ids: named }): Promise<Result<'tidy.trash'>> =>
        disk.moveToTrash(named),
    }),
    defineMethod({
      name: 'tidy.emptyTrash',
      scope: 'launcher',
      params: none,
      run: (): Promise<void> => disk.emptyTrash(),
    }),
    defineMethod({
      name: 'tidy.duplicates.scan',
      scope: 'launcher',
      params: (raw) => {
        const { places, smallest, pictures } = fields(raw, [
          'places',
          'smallest',
          'pictures',
        ]);
        if (
          places !== undefined &&
          (!Array.isArray(places) ||
            places.length > 16 ||
            !places.every((one) => typeof one === 'string' && one.length < 64))
        ) {
          throw new Error('Invalid request');
        }
        if (pictures !== undefined && typeof pictures !== 'boolean') {
          throw new Error('Invalid request');
        }
        return given({
          places: places as string[] | undefined,
          smallest: count(smallest),
          pictures,
        });
      },
      run: (_ctx, options): Promise<Result<'tidy.duplicates.scan'>> =>
        duplicates.scan(options),
    }),
    defineMethod({
      name: 'tidy.duplicates.groups',
      scope: 'launcher',
      params: (raw) => given(page(raw, 'kind')),
      run: (_ctx, query): Result<'tidy.duplicates.groups'> =>
        duplicates.groups(query),
    }),
    defineMethod({
      name: 'tidy.duplicates.trash',
      scope: 'launcher',
      params: ids,
      run: (_ctx, { ids: named }): Promise<Result<'tidy.duplicates.trash'>> =>
        duplicates.moveToTrash(named),
    }),
    defineMethod({
      name: 'tidy.apps.scan',
      scope: 'launcher',
      params: (raw) => given({ months: count(fields(raw, ['months']).months) }),
      run: (_ctx, options): Promise<Result<'tidy.apps.scan'>> =>
        apps.scan(options),
    }),
    defineMethod({
      name: 'tidy.apps.items',
      scope: 'launcher',
      params: (raw) => given(page(raw, 'section')),
      run: (_ctx, query): Result<'tidy.apps.items'> => apps.items(query),
    }),
    defineMethod({
      name: 'tidy.apps.trash',
      scope: 'launcher',
      params: ids,
      run: (_ctx, { ids: named }): Promise<Result<'tidy.apps.trash'>> =>
        apps.moveToTrash(named),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** Adds Disk Tidy's methods to `registry`. */
export function addTidyMethods(
  registry: Registry,
  deps: TidyMethodsDeps,
): void {
  for (const method of tidyMethods(deps)) registry.add(method);
}
