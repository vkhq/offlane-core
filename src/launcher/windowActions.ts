// SPDX-License-Identifier: GPL-3.0-or-later
// The rows of tools offered for files dropped or pasted on the main
// window's Home or History: the same rows the launcher offers when it holds
// them (rowsForFiles), each with the values its tool opens with; for what
// runs made, what those runs offer next comes first. Nothing
// is held and nothing is kept: the files are named by the preload's paths
// or by tokens main handed out, and are forgotten once answered. No
// Electron import, so unit tests can load it.
import { randomBytes } from 'node:crypto';
import { stat as statFile } from 'node:fs/promises';
import path from 'node:path';

import type { FileKind } from '../../shared/fileKinds';
import {
  type FileRowsDeps,
  rowsForFiles,
} from '../../shared/launcher/fileRows';
import {
  displayName,
  type HeldFacts,
  heldFilesOf,
  heldNote,
  type HeldRow,
  selectionLabel,
  commonKind,
} from '../../shared/launcher/held';
import { namedFacts } from '../../shared/launcher/heldRows';
import {
  type Launch,
  type NextStep,
  sameStep,
  type Values,
} from '../../shared/launcher/launch';
import type { OutputRef } from '../../shared/tools';
import {
  type GivenFile,
  MAX_GIVEN,
  type WindowActions,
  type WindowRow,
} from '../../shared/launcher/window';
import { lookedKinds } from './facts';

export interface WindowActionsDeps {
  /** What the rows are worked out from: the launcher's own. */
  rows: FileRowsDeps & { launchOf: (toolId: string) => Launch | undefined };
  /** A saved file's path by its token, if main handed it out. */
  filePath: (token: string) => string | null;
  /** What a run or a download made, from main's own records; throws for
   *  one it has no record of. */
  outputPath?: (ref: unknown) => string;
  /** What the run that made an output offers next (see Launch.next), from
   *  main's own records: none for a download, or a run it has no record
   *  of. */
  nextOf?: (ref: OutputRef) => readonly NextStep[];
  /** The values a row's tool opens with, as a run of it would use. */
  valuesOf: (row: HeldRow, facts: HeldFacts | undefined) => Values | undefined;
  /** What is learnt of the files, until `signal` aborts; what isn't known
   *  by then is left as their names say. */
  learn?: (
    files: readonly { path: string; kind: FileKind }[],
    signal: AbortSignal,
  ) => Promise<(HeldFacts | undefined)[]>;
  kindsOf?: (paths: readonly string[]) => Promise<FileKind[]>;
  stat?: (file: string) => Promise<{ isFile(): boolean }>;
  /** How long what is learnt of the files is waited for. */
  ms?: number;
}

/** How long the files are looked at before the rows are answered. */
export const LEARN_MS = 1500;

/** The longest path taken: macOS's own limit. */
const MAX_PATH = 1024;

/** What the page sent, which is untrusted: real Files' paths, from the
 *  preload, or tokens, and not too many. */
export function checkGiven(given: unknown): GivenFile[] {
  if (!Array.isArray(given) || given.length === 0) {
    throw new Error('Nothing was given');
  }
  if (given.length > MAX_GIVEN) {
    throw new Error(
      `Offlane takes at most ${MAX_GIVEN.toLocaleString('en-US')} files at once`,
    );
  }
  return given.map((one: unknown): GivenFile => {
    const { path: file, token } = (one ?? {}) as Record<string, unknown>;
    if (
      typeof file === 'string' &&
      file.length <= MAX_PATH &&
      path.isAbsolute(file) &&
      !file.includes('\0')
    ) {
      return { path: path.normalize(file) };
    }
    if (typeof token === 'string' && token.length > 0 && token.length <= 64) {
      return { token };
    }
    // Checked as it is looked up, against main's own records.
    const { output } = (one ?? {}) as Record<string, unknown>;
    if (output && typeof output === 'object' && !Array.isArray(output)) {
      const { source, jobId, index } = output as Record<string, unknown>;
      // Only these, and only as far as main's records bear them out.
      return { output: { source, jobId, index } as OutputRef };
    }
    throw new Error('Not a file');
  });
}

/**
 * The paths of the files given, from the preload's paths, the tokens main
 * handed out, or main's records of what runs made; each looked at, so one
 * that isn't a file there is refused, saying which.
 */
export async function resolveGiven(
  given: unknown,
  deps: Pick<WindowActionsDeps, 'filePath' | 'outputPath' | 'stat'>,
): Promise<string[]> {
  return resolveChecked(checkGiven(given), deps);
}

/** The paths of the files given, once checked (see resolveGiven). */
async function resolveChecked(
  given: readonly GivenFile[],
  deps: Pick<WindowActionsDeps, 'filePath' | 'outputPath' | 'stat'>,
): Promise<string[]> {
  const { stat = statFile } = deps;
  const paths = given.map((one) => {
    if ('path' in one) return one.path;
    if ('output' in one) {
      if (!deps.outputPath) throw new Error('Not a file');
      return deps.outputPath(one.output);
    }
    const found = deps.filePath(one.token);
    if (!found) throw new Error('A file given is no longer known');
    return found;
  });
  await Promise.all(
    paths.map(async (file) => {
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) {
        throw new Error(`Couldn’t find ${displayName(path.basename(file))}`);
      }
    }),
  );
  return paths;
}

/**
 * What is offered first for the files given: what the runs that made them
 * all offer next, as far as every one of them offers it. None when any of
 * them wasn't made by a run. Only an offer, so a run whose offer can't be
 * told offers nothing, rather than failing the rows.
 */
export function nextFor(
  given: readonly GivenFile[],
  nextOf: WindowActionsDeps['nextOf'],
): NextStep[] {
  if (!nextOf || given.length === 0) return [];
  const offers = given.map((one): readonly NextStep[] => {
    if (!('output' in one)) return [];
    try {
      return nextOf(one.output);
    } catch {
      return [];
    }
  });
  return offers[0].filter((step) =>
    offers.every((offer) => offer.some((other) => sameStep(step, other))),
  );
}

/** A tool job's id, as the queue makes them. */
const JOB_ID = /^[0-9a-f-]{36}$/i;

/**
 * What ⌘⇧K in the main window hands the launcher to hold: what the page's
 * runs made, by their jobs, from the queue's own records, else the page's
 * files; none for neither. Untrusted, and checked as `actionsFor` checks.
 */
export async function launcherPaths(
  request: unknown,
  deps: Pick<WindowActionsDeps, 'filePath' | 'outputPath' | 'stat'> & {
    jobOutputs: (jobId: string) => string[];
  },
): Promise<string[]> {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Nothing was given');
  }
  const { files, jobs } = request as Record<string, unknown>;
  if (jobs !== undefined) {
    if (
      !Array.isArray(jobs) ||
      jobs.length > MAX_GIVEN ||
      !jobs.every((id) => typeof id === 'string' && JOB_ID.test(id))
    ) {
      throw new Error('Not runs of this page');
    }
    const made = (jobs as string[]).flatMap((id) => deps.jobOutputs(id));
    if (made.length > 0) {
      return resolveGiven(
        made.slice(0, MAX_GIVEN).map((file) => ({ path: file })),
        deps,
      );
    }
  }
  if (files === undefined) return [];
  return resolveGiven(files, deps);
}

/**
 * The rows for the files given, as the launcher would offer them if it held
 * them, each with the values its tool opens with and which of the files it
 * is for. Throws for anything not given as a file, a token main didn't hand
 * out, or a file that isn't there.
 */
export async function actionsFor(
  given: unknown,
  deps: WindowActionsDeps,
): Promise<WindowActions> {
  const { kindsOf = lookedKinds } = deps;
  const checked = checkGiven(given);
  const paths = await resolveChecked(checked, deps);
  const kinds = await kindsOf(paths);
  const named = paths.map((file, at) =>
    namedFacts(path.basename(file), kinds[at] ?? 'file'),
  );
  // What is learnt in time; the rest is as the names say.
  const learnt = deps.learn
    ? await deps
        .learn(
          paths.map((file, at) => ({ path: file, kind: kinds[at] ?? 'file' })),
          AbortSignal.timeout(deps.ms ?? LEARN_MS),
        )
        .catch(() => [])
    : [];
  const facts = named.map((name, at) => learnt[at] ?? name);
  const holdId = randomBytes(9).toString('base64url');
  // Dimmed where what was learnt shows a row can't help, as in the launcher.
  const rows = rowsForFiles(
    holdId,
    kinds,
    facts,
    deps.rows,
    nextFor(checked, deps.nextOf),
  );
  const kind = commonKind(kinds);
  return {
    label: displayName(
      selectionLabel(
        paths.map((file) => path.basename(file)),
        kinds,
      ),
    ),
    kind,
    count: paths.length,
    rows: rows.map((row): WindowRow => {
      const mine = heldFilesOf(row.id, kinds);
      const values = deps.valuesOf(
        row,
        mine.length === 1 ? facts[mine[0]] : undefined,
      );
      return {
        ...row,
        ...(values && { values }),
        ...(mine.length !== paths.length && { files: mine }),
        ...(row.toolId &&
          deps.rows.launchOf(row.toolId)?.kind === 'combine' && {
            byName: true as const,
          }),
      };
    }),
    ...(rows.length === 0 && { note: heldNote(kinds) }),
  };
}
