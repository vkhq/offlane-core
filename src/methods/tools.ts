// The tool list and running a tool, as methods. Whoever calls, a run's files
// are named in one of the ways its caller may use: a saved file's token or a
// file the person dropped or picked in the app's own window (`files.tokens`,
// the app's alone), or a path (`files.granted`, for an AI app, inside the
// folders it was given and checked as grants/paths.ts says). Earlier outputs
// are named by job, and only jobs the caller may see count. An AI app may
// run only a tool it was granted, with no password and no saved signature
// (see grants/tools.ts), and its results go in its own folder.
//
// No Electron import: what needs the app is passed in.
import path from 'node:path';

import type { FileKind } from '../../shared/fileKinds';
import { MAX_PAGE_FILES } from '../../shared/pageInput';
import {
  keptWhy,
  type SaveTargets,
  saveTargets,
  type SaveWhy,
} from '../../shared/saveTargets';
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
import type { FolderInUse } from '../../shared/folder/keptOut';
import type { CallContext } from '../api/method';
import type { Registry } from '../api/registry';
import {
  closeAll,
  grantOutputFolder,
  type HeldInput,
  openGrantedInputs,
  PathError,
} from '../grants/paths';
import { checkGrantRun, ToolRefusedError } from '../grants/tools';
import { TICKET_GONE } from '../pdf/secrets';
import { validateUrl } from '../engine/args';
import type { RecipeSavedAway } from '../recipes/runner';
import { resolveOutputs } from '../tools/outputs';
import type { SavesTo, ToolHandler, ToolQueue } from '../tools/queue';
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
  /** The only extensions it takes, lower case and without the dot, for a
   *  tool that takes only some files of its kinds (or a named file of
   *  another kind); left out for a tool that takes any file it accepts. */
  extensions?: readonly string[];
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
  about: (toolId: string) =>
    | {
        name: string;
        group: string;
        accepts: readonly FileKind[];
        extensions?: readonly string[];
      }
    | undefined;
  /** Why this Mac can't run it now, in words, or null. */
  macReason: (toolId: string) => string | null;
  /** The name of the first toolkit it needs that isn't installed, or null. */
  missingToolkit: (toolId: string) => string | null;
};

export type ToolMethodsDeps = {
  queue: Pick<
    ToolQueue,
    | 'connected'
    | 'optionsOf'
    | 'takes'
    | 'run'
    | 'ownerOf'
    | 'outputsOf'
    | 'savesTo'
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
  /** What an AI app's paths are checked against, and where its results
   *  go. Without it, no caller may name a file by path. */
  grantFiles?: GrantFiles;
};

/** What a grant's files are checked against (see grants/paths.ts). */
export type GrantFiles = {
  /** The grant as it is now, or null once it has ended. */
  grantOf: (
    grant: string,
  ) => Pick<Grant, 'id' | 'name' | 'scopes' | 'folders' | 'outputs'> | null;
  /** The person's home folder. */
  home: string;
  /** Offlane's own data folder, which no grant reads from. */
  userData: string;
  /** More folders no grant reads from. */
  alsoRefused?: readonly string[];
  /** The Offlane folder in use now, if any, whose `support` no grant reads
   *  from or saves in. */
  offlaneFolder?: () => FolderInUse | null;
  /** The person's save folder, as it is now. */
  saveDir: () => string;
  /** Whether results can be written in a folder. */
  writable: (dir: string) => boolean;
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
  // A path is checked, and opened, only as a whole run's files are (see
  // grantedFiles), never one at a time here.
  if ('path' in ref) throw new Error('Files can’t be named by path here.');
  if (!holds(ctx, 'files.tokens')) throw new Error('Forbidden');
  return 'token' in ref ? fileOfToken(ref.token) : ref.picked;
}

/**
 * An AI app's files for one run, named by path: each checked to lie in a
 * folder it was given and opened, so the file the queue is given is the
 * one that was checked; and the folder its results go in. Refused for a
 * caller that isn't a grant holding `files.granted`, whatever it holds
 * besides. Close what is held once the run is queued.
 */
export async function grantedFiles(
  ctx: Pick<CallContext, 'principal' | 'scopes'>,
  paths: readonly string[],
  rules: GrantFiles | undefined,
): Promise<{ held: HeldInput[]; saveDir: string }> {
  if (
    ctx.principal.kind !== 'grant' ||
    !holds(ctx, 'files.granted') ||
    !rules
  ) {
    throw new Error('Files can’t be named by path here.');
  }
  const grant = rules.grantOf(ctx.principal.grant);
  if (!grant) throw new Error('This app’s access has ended.');
  const held = await openGrantedInputs(paths, {
    grant,
    home: rules.home,
    userData: rules.userData,
    ...(rules.alsoRefused && { alsoRefused: rules.alsoRefused }),
    offlaneFolder: rules.offlaneFolder?.() ?? null,
  });
  try {
    const { dir } = await grantOutputFolder({
      grant,
      saveDir: rules.saveDir(),
      inputs: held,
      writable: rules.writable,
      offlaneFolder: rules.offlaneFolder?.() ?? null,
    });
    return { held, saveDir: dir };
  } catch (error) {
    await closeAll(held);
    throw error;
  }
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

/** An earlier output as a caller names it, echoed back as checked. */
type OutputName = { source: 'tool' | 'download'; jobId: string; index: number };

/** One input of a run, as its caller named it. */
export type RunInput = FileRef | OutputName | string;

/** Checks the shape of a question about where a run would save: the
 *  inputs as tools.run names them, and the tool if it is known. */
function targetParams(raw: unknown) {
  const { toolId, files = [], links = [], outputs, ...rest } = fields(raw);
  if (
    Object.keys(rest).length > 0 ||
    (toolId !== undefined && !isString(toolId, 128)) ||
    !Array.isArray(files) ||
    files.length > MAX_RUN_FILES ||
    !Array.isArray(links) ||
    links.length > MAX_RUN_FILES ||
    !links.every((link) => isString(link))
  ) {
    throw new Error('Invalid request');
  }
  return {
    ...(toolId !== undefined && { toolId }),
    files: files.map(checkFileRef),
    links: links as string[],
    outputs,
  };
}

/**
 * The word a caller is given for why results aren't saved beside an input:
 * the queue's or the runner's own, but a file kept for a moment or in a
 * folder Offlane clears is named for what it is, by its kind.
 */
export function saveWhyOf(
  why: SavesTo['why'] | RecipeSavedAway | undefined,
  input: string,
): SaveWhy | undefined {
  switch (why) {
    case 'temporary':
      return keptWhy(path.basename(input), 'pasted');
    case 'cleared':
      return keptWhy(path.basename(input), 'capture');
    default:
      return why;
  }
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
      ...(about?.extensions && { extensions: about.extensions }),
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
    run: async (ctx, request): Promise<ToolJob[]> => {
      if (ctx.principal.kind !== 'grant') return run(ctx, request);
      // What an AI app asked to run is written down, whether it ran or not:
      // the tool, and the paths and links it named (never a value it sent).
      const entry = {
        method: 'tools.run',
        tool: request.toolId,
        inputs: [
          ...request.files.flatMap((ref) => ('path' in ref ? [ref.path] : [])),
          ...request.links,
        ],
      };
      try {
        const jobs = await run(ctx, request);
        ctx.audit({ ...entry, outcome: 'done' });
        return jobs;
      } catch (error) {
        ctx.audit({
          ...entry,
          outcome:
            error instanceof ToolRefusedError ||
            error instanceof PathError ||
            (error as Error | null)?.message === 'Forbidden'
              ? 'refused'
              : 'failed',
        });
        throw error;
      }
    },
  });

  /** A run, checked as its caller may make it, its files found, queued. */
  const run = async (
    ctx: CallContext,
    request: ReturnType<typeof runParams>,
  ): Promise<ToolJob[]> => {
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
    // A run names its files by path or by the app's own references, never
    // both; a file option's file is never named by path.
    const byPath = request.files.flatMap((ref) =>
      'path' in ref ? [ref.path] : [],
    );
    if (
      (byPath.length > 0 && byPath.length !== request.files.length) ||
      request.attachments.some(([, ref]) => 'path' in ref)
    ) {
      throw new Error('Files can’t be named by path here.');
    }
    const granted =
      byPath.length > 0
        ? await grantedFiles(ctx, byPath, deps.grantFiles)
        : null;
    try {
      return await start(ctx, request, granted);
    } finally {
      // Held only while the run is checked and queued: the queue looks
      // each file up again as it does.
      if (granted) await closeAll(granted.held);
    }
  };

  /** Queues a run that has passed its caller's checks, its files found. */
  const start = async (
    ctx: CallContext,
    request: ReturnType<typeof runParams>,
    granted: { held: HeldInput[]; saveDir: string } | null,
  ): Promise<ToolJob[]> => {
    const pathOf = (ref: FileRef) => {
      const found = fileFor(ctx, ref, deps.fileOfToken);
      if (!found) throw new Error('A saved file is no longer known.');
      return found;
    };
    let files: string[];
    if (granted) {
      // Asked again just before the queue is given them: a file swapped
      // since it was opened is refused.
      const same = await Promise.all(
        granted.held.map((one) => one.stillSame()),
      );
      if (same.some((ok) => !ok)) {
        throw new Error('That file changed while Offlane was opening it.');
      }
      files = granted.held.map((one) => one.path);
    } else {
      files = request.files.map(pathOf);
    }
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
        ...(granted && { saveDir: granted.saveDir }),
      },
      { owner: ctx.owner, by: ctx.principal },
    );
    // Started: what it was run with is remembered, of what it keeps, by a
    // caller that may change what tools start from.
    if (holds(ctx, 'settings')) {
      deps.noteSettings?.(request.toolId, request.values);
    }
    return jobs;
  };

  // Where a run would save its results, for each input, before it is
  // started, so a page can say so beside Run. Its inputs are named as
  // tools.run names them, and looked up the same way; then the queue
  // answers by the code its jobs choose their folder with, looking only at
  // folders. Nothing is made, written or queued. Only the app's pages ask:
  // an AI app's results always go in its own folder.
  registry.add({
    name: 'tools.saveTargets',
    scope: 'tools.run',
    params: targetParams,
    run: (
      ctx,
      request,
    ): SaveTargets<RunInput, 'beside' | 'download-folder'> => {
      if (ctx.principal.kind !== 'app') throw new Error('Forbidden');
      const files = request.files.map((ref) => {
        const found = fileFor(ctx, ref, deps.fileOfToken);
        if (!found) throw new Error('A saved file is no longer known.');
        // Never a folder found from wherever the core was started.
        if (!path.isAbsolute(found)) {
          throw new Error(`Can't read ${path.basename(found) || 'that file'}.`);
        }
        return found;
      });
      const earlier = resolveOutputs(request.outputs, {
        toolOutputs: (id) =>
          mayFollow(ctx, queue.ownerOf(id)) ? queue.outputsOf(id) : [],
        download: (id) =>
          holds(ctx, 'files.tokens') ? deps.download(id) : undefined,
      });
      // Each checked by resolveOutputs; told back with nothing else sent.
      const named = ((request.outputs ?? []) as OutputName[]).map(
        ({ source, jobId, index }): OutputName => ({ source, jobId, index }),
      );
      const links = request.links.map(validateUrl);
      // In the order a run gives them to the queue.
      const inputs = [...files, ...earlier, ...links];
      if (inputs.length === 0) throw new Error('Nothing to work on.');
      const asked: RunInput[] = [...request.files, ...named, ...request.links];
      const answers = queue.savesTo(inputs, request.toolId);
      return saveTargets(
        answers.map(({ to, why }, at) => {
          const input = asked[at];
          // A download is in the save folder already: its results are too.
          const download =
            typeof input === 'object' &&
            'source' in input &&
            input.source === 'download' &&
            to === 'download-folder';
          const said =
            saveWhyOf(why, inputs[at]) ?? (download ? 'download' : undefined);
          return { input, to, ...(said && { why: said }) };
        }),
      );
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
