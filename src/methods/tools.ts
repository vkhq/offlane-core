// The tool list and running a tool, as methods. Whoever calls, a run's files
// are named in one of the ways its caller may use: a saved file's token or a
// file the person dropped or picked in the app's own window (`files.tokens`,
// the app's alone), or a path (`files.granted`, for an AI app, refused until
// the folders it was granted can be checked). Earlier outputs are named by
// job, and only jobs the caller may see count. Paths never go back out.
// An AI app may run only a tool it was granted, with no password and no
// saved signature (see grants/tools.ts).
//
// No Electron import: what needs the app is passed in.
import path from 'node:path';

import type { FileKind } from '../../shared/fileKinds';
import { MAX_PAGE_FILES } from '../../shared/pageInput';
import type { RenameInfo } from '../../shared/rename/info';
import {
  checkListShown,
  engineOption,
  isSecretTicket,
  type Options,
  secretKeys,
  type ToolJob,
} from '../../shared/tools';
import type { Job } from '../../shared/types';
import type { ToolExposure } from '../../shared/core/exposure';
import type { Grant } from '../../shared/core/grants';
import type { CallContext } from '../api/method';
import type { Registry } from '../api/registry';
import { checkGrantRun } from '../grants/tools';
import { TICKET_GONE } from '../pdf/secrets';
import { resolveOutputs } from '../tools/outputs';
import type { ToolHandler, ToolQueue } from '../tools/queue';
import { holds, mayFollow } from './jobs';

/** What the tool list says of one tool. */
export type CatalogEntry = {
  id: string;
  name: string;
  /** The group its folder is in: "video", "pdf"… */
  group: string;
  /** The kinds of file it takes, from its manifest; none for one that
   *  takes only links. */
  accepts: readonly FileKind[];
  /** Whether its runs take files, links or both. */
  takes: NonNullable<ToolHandler['accepts']>;
  /** Its options, which a run's values are checked against. */
  options: Options;
  /** Why it can't run on this Mac now, in words; null when it can. */
  reason: string | null;
};

/** What the tool list is made from: each tool's manifest, as main reads it. */
export type ToolCatalog = {
  /** A tool's name, group and the kinds of file it takes; none for an id
   *  that isn't a tool. */
  about: (
    toolId: string,
  ) =>
    | { name: string; group: string; accepts: readonly FileKind[] }
    | undefined;
  /** Why this Mac can't run it now, in words, or null. */
  macReason: (toolId: string) => string | null;
  /** The name of the first toolkit it needs that isn't installed, or null. */
  missingToolkit: (toolId: string) => string | null;
};

export type ToolMethodsDeps = {
  queue: Pick<
    ToolQueue,
    'connected' | 'optionsOf' | 'takes' | 'run' | 'ownerOf' | 'outputsOf'
  >;
  catalog: ToolCatalog;
  /** Where a saved file's token points, or null. */
  fileOfToken: (token: string) => string | null;
  /** A download job, for a run on what it saved. */
  download: (id: string) => Job | undefined;
  /** Tickets for passwords, which a run names in place of a password (see
   *  pdf/secrets.ts). None: a run can't name one. */
  secrets?: {
    claim: (owner: CallContext['owner'], ticket: unknown) => boolean;
  };
  /** Notes what a tool was run with, as the settings it starts from next. */
  noteSettings?: (toolId: string, values: unknown) => void;
  /** What Batch Rename's list needs to know of files (tools/renameInfo.ts). */
  renameInfo: (files: readonly (string | null)[]) => Promise<RenameInfo>;
  /** A grant as it stands now, or null once it has ended, looked up on each
   *  run a grant asks for. Without it, no grant may run a tool. */
  grantOf?: (grant: string) => Pick<Grant, 'tools'> | null;
  /** How a tool is classed for AI apps; the shared table unless a test
   *  says otherwise. */
  exposureOf?: (toolId: string) => ToolExposure;
};

/** The most files one run, or one Batch Rename list, may name. */
export const MAX_RUN_FILES = 1000;

const isString = (value: unknown, max = 4096): value is string =>
  typeof value === 'string' && value.length <= max;

const fields = (raw: unknown): Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};

/**
 * How a caller names one file: a saved file's token; a file the person
 * dropped or picked in the app's own window (only the app's preload can
 * see where one is); or a path the caller chose itself.
 */
export type FileRef = { token: string } | { picked: string } | { path: string };

/** Checks the shape of one file a caller names; refused if it is none of
 *  the three, or holds more than one. */
export function checkFileRef(value: unknown): FileRef {
  const ref = fields(value);
  const keys = Object.keys(ref);
  if (keys.length !== 1) throw new Error('Invalid request');
  if (isString(ref.token, 64)) return { token: ref.token };
  // Checked as a run looks it up, so one that isn't a file on disk is told
  // as such.
  if (isString(ref.picked)) return { picked: ref.picked };
  if (isString(ref.path) && path.isAbsolute(ref.path)) {
    return { path: ref.path };
  }
  throw new Error('Invalid request');
}

/**
 * The file a caller names, by what it may use: a token, or a file the
 * person gave the app's window, with `files.tokens`; a path it chose itself
 * with `files.granted`, which no caller can use until the folders a grant
 * names are checked, so it is refused whoever asks. Null for a token no
 * longer known.
 */
export function fileFor(
  ctx: Pick<CallContext, 'principal' | 'scopes'>,
  ref: FileRef,
  fileOfToken: (token: string) => string | null,
): string | null {
  if ('path' in ref) {
    throw new Error('Files can’t be named by path here yet.');
  }
  if (!holds(ctx, 'files.tokens')) throw new Error('Forbidden');
  return 'token' in ref ? fileOfToken(ref.token) : ref.picked;
}

/** Checks a run's request: its shape only; what it names is looked up as it
 *  runs. */
function runParams(raw: unknown) {
  const {
    toolId,
    files = [],
    links = [],
    outputs,
    values,
    attachments = {},
    shown,
  } = fields(raw);
  if (
    !isString(toolId, 128) ||
    !Array.isArray(files) ||
    files.length > MAX_RUN_FILES ||
    !Array.isArray(links) ||
    links.length > MAX_RUN_FILES ||
    !links.every((link) => isString(link)) ||
    typeof attachments !== 'object' ||
    attachments === null ||
    Array.isArray(attachments)
  ) {
    throw new Error('Invalid request');
  }
  const attached = Object.entries(attachments);
  if (attached.length > 20 || !attached.every(([key]) => isString(key, 128))) {
    throw new Error('Invalid request');
  }
  return {
    toolId,
    files: files.map(checkFileRef),
    links: links as string[],
    outputs,
    values,
    attachments: attached.map(
      ([key, file]) => [key, checkFileRef(file)] as const,
    ),
    shown,
  };
}

/** The tool list: the tools a run can be started for, each with what a
 *  caller needs to offer it. Never a path. */
export function catalogList(
  deps: Pick<ToolMethodsDeps, 'queue' | 'catalog'>,
): CatalogEntry[] {
  return deps.queue.connected().map((id) => {
    // Every tool has a manifest; one without would still be listed, by its
    // id, rather than look as if it couldn't run.
    const about = deps.catalog.about(id);
    const options = deps.queue.optionsOf(id) ?? {};
    // A tool with an Engine option needs a toolkit only on an engine that
    // uses it, which its run decides; it isn't said here.
    const toolkit = engineOption(options)
      ? null
      : deps.catalog.missingToolkit(id);
    return {
      id,
      name: about?.name ?? id,
      group: about?.group ?? '',
      accepts: about?.accepts ?? [],
      takes: deps.queue.takes(id),
      options,
      reason:
        deps.catalog.macReason(id) ??
        (toolkit ? `This needs the ${toolkit} toolkit.` : null),
    };
  });
}

/** Adds the tool list, a run and Batch Rename's look at files to `registry`. */
export function addToolMethods(registry: Registry, deps: ToolMethodsDeps) {
  const { queue } = deps;

  registry.add({
    name: 'catalog.list',
    scope: 'catalog.read',
    params: () => undefined,
    run: () => catalogList(deps),
  });

  registry.add({
    name: 'tools.run',
    scope: 'tools.run',
    params: runParams,
    run: (ctx, request): ToolJob[] => {
      // An AI app's run is checked against its grant before anything it
      // names is looked at. A first-party face other than the app has no
      // tools yet.
      if (ctx.principal.kind === 'grant') {
        checkGrantRun({
          grant: deps.grantOf?.(ctx.principal.grant) ?? null,
          // Only scopes a grant may ever hold count, as everywhere else.
          scopes: new Set([...ctx.scopes].filter((scope) => holds(ctx, scope))),
          toolId: request.toolId,
          options: queue.optionsOf(request.toolId) ?? {},
          values: request.values,
          ...(deps.exposureOf && { exposure: deps.exposureOf(request.toolId) }),
        });
      } else if (ctx.principal.kind !== 'app') {
        throw new Error('Forbidden');
      }
      const pathOf = (ref: FileRef) => {
        const found = fileFor(ctx, ref, deps.fileOfToken);
        if (!found) throw new Error('A saved file is no longer known.');
        return found;
      };
      const files = request.files.map(pathOf);
      // The file chosen for each file option, the same way.
      const attachments = Object.fromEntries(
        request.attachments.map(([key, ref]) => [key, pathOf(ref)]),
      );
      // Earlier outputs, as in a chain of steps, come as references to the
      // jobs that wrote them; their paths come from our own records, and a
      // job the caller can't see is as gone as one taken off the list. What
      // a download saved is the app's to name.
      const earlier = resolveOutputs(request.outputs, {
        toolOutputs: (id) =>
          mayFollow(ctx, queue.ownerOf(id)) ? queue.outputsOf(id) : [],
        download: (id) =>
          holds(ctx, 'files.tokens') ? deps.download(id) : undefined,
      });
      // A password is named by a ticket this caller was given, good for this
      // one run; any other value there is let go of in the queue.
      for (const key of secretKeys(queue.optionsOf(request.toolId) ?? {})) {
        const ticket = fields(request.values)[key];
        if (isSecretTicket(ticket) && !deps.secrets?.claim(ctx.owner, ticket)) {
          throw new Error(TICKET_GONE);
        }
      }
      // What a tool's list showed of the files it was given: its shape is
      // checked here, and what it says is held to by the tool's handler.
      const shown =
        request.shown === undefined
          ? undefined
          : checkListShown(request.shown, files.length);
      if (shown === null || (shown && earlier.length > 0)) {
        throw new Error('Invalid request');
      }
      // The queue checks each file exists and each link is http(s), and
      // checks the values against the tool's own options.
      const jobs = queue.run(
        request.toolId,
        {
          files: [...files, ...earlier],
          links: request.links,
          values: request.values,
          attachments,
          ...(shown && { shown }),
        },
        { owner: ctx.owner, by: ctx.principal },
      );
      // Started: what it was run with is remembered, of what it keeps, by a
      // caller that may change what tools start from.
      if (holds(ctx, 'settings')) {
        deps.noteSettings?.(request.toolId, request.values);
      }
      return jobs;
    },
  });

  // Batch Rename's list: what is known of the caller's files and the names
  // in their folders, by keys in place of paths (see tools/renameInfo.ts).
  // A file no longer known is told as gone; the others still answer.
  registry.add({
    name: 'tools.renameInfo',
    scope: 'files.tokens',
    params: (raw) => {
      const { files } = fields(raw);
      if (!Array.isArray(files) || files.length > MAX_PAGE_FILES) {
        throw new Error('Invalid request');
      }
      return files.map(checkFileRef);
    },
    run: (ctx, files) =>
      deps.renameInfo(
        files.map((ref) => {
          const found = fileFor(ctx, ref, deps.fileOfToken);
          return found && path.isAbsolute(found) ? found : null;
        }),
      ),
  });
}
