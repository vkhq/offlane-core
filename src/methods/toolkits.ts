// SPDX-License-Identifier: GPL-3.0-or-later
// Toolkits and the programs the person installed, as methods. Anyone who may
// read the tool list may see how each toolkit stands (names, sizes, states;
// never a path), but installing, cancelling, removing and updating them, and
// everything to do with yt-dlp, needs `toolkits`, which only Offlane's own
// app holds: what is on this Mac, and which program a download runs, is the
// person's to decide in Offlane. yt-dlp's file is set only by Offlane's own
// app, after the person chose it in a dialog.
//
// Also here: what each job under way needs, worked out once, so that nothing
// a queued or running job uses is removed, or switched for another variant,
// under it. This file imports no Electron, so the core can carry it as it is.
import path from 'node:path';

import { ENGINES, type EngineArea } from '../../shared/engines';
import type { ExternalToolsStatus } from '../../shared/externalTools';
import {
  isToolkitId,
  type ToolkitId,
  type ToolkitStatus,
} from '../../shared/toolkits';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { ExternalTools } from '../engine/external';
import { InstallCanceled } from '../toolkits/installer';
import type { Toolkits } from '../toolkits/service';
import { toolkitInstallAction, type UsageEmitter } from '../usage/emit';

/** A job queued or running, as the queue tells it (see underWay). */
export type RunUnderWay = {
  job: { toolId: string; input: string };
  engine: { area: EngineArea; id: string } | null;
  /** Toolkits its programs come from, besides its tool's own. */
  toolkits?: readonly ToolkitId[];
};

/** A job under way, by its tool's name and what it runs on, with the
 *  toolkits and engine parts it needs. */
export type RunNeeds = {
  name: string;
  input: string;
  toolkits: readonly ToolkitId[];
  parts: readonly string[];
};

/** What is known of a published part, to tell a program's languages. */
type PartOf = { id: string; program: string | null; role: string };

/**
 * What each job under way needs: its tool's toolkits, the toolkit of the
 * engine it runs on, and that engine's parts with every language its
 * program reads (a job reads the language it was given, which isn't
 * looked at here, so all of them are held). A job on macOS's engine is
 * still held to its tool's toolkits, which it may not use: it is safer to
 * refuse a removal that would have done no harm than to allow one that
 * breaks a job.
 */
export function runNeeds(
  runs: readonly RunUnderWay[],
  deps: {
    nameOf: (toolId: string) => string | undefined;
    requires: (toolId: string) => readonly ToolkitId[];
    catalog: readonly PartOf[];
  },
): RunNeeds[] {
  return runs.map(({ job, engine, toolkits }) => {
    const definition = engine
      ? ENGINES.find((one) => one.area === engine.area && one.id === engine.id)
      : undefined;
    const program = definition?.parts?.[0];
    const languages = program
      ? deps.catalog
          .filter(
            (part) => part.program === program && part.role === 'language',
          )
          .map((part) => part.id)
      : [];
    return {
      name: deps.nameOf(job.toolId) ?? 'A tool',
      input: job.input,
      toolkits: [
        ...new Set([
          ...deps.requires(job.toolId),
          ...(definition?.toolkit ? [definition.toolkit] : []),
          ...(toolkits ?? []),
        ]),
      ],
      parts: [...new Set([...(definition?.parts ?? []), ...languages])],
    };
  });
}

/** How many jobs a refusal names; the rest are counted. */
const named = 3;

/** A file name or link as a refusal shows it: never long. */
const shortInput = (input: string) =>
  input.length > 60 ? `${input.slice(0, 59)}…` : input;

/**
 * Why something can't be removed or changed now, naming the jobs that
 * need it: "In use by 2 jobs: Compress Video (holiday.mov) and Transcribe
 * (talk.m4a). Try again once they end." Null when no job needs it.
 */
export function inUseWords(
  runs: readonly Pick<RunNeeds, 'name' | 'input'>[],
): string | null {
  if (runs.length === 0) return null;
  const shown = runs
    .slice(0, named)
    .map((run) => `${run.name} (${shortInput(run.input)})`);
  const more = runs.length - shown.length;
  if (more > 0) shown.push(`${more} more`);
  const list =
    shown.length === 1
      ? shown[0]
      : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
  const one = runs.length === 1;
  return `In use by ${runs.length} ${one ? 'job' : 'jobs'}: ${list}. Try again once ${one ? 'it ends' : 'they end'}.`;
}

/** Methods that take nothing still refuse anything but nothing or `{}`,
 *  so a caller can't hide data in a call that ignores it. */
export const none = (raw: unknown): void => {
  if (raw === undefined || raw === null) return;
  if (
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    Object.keys(raw).length > 0
  ) {
    throw new Error('Invalid request');
  }
};

/** `raw` as an object of params, or refused. */
const fields = (raw: unknown): Record<string, unknown> => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Invalid request');
  }
  return raw as Record<string, unknown>;
};

const checkToolkit = (value: unknown): ToolkitId => {
  if (!isToolkitId(value)) throw new Error('Unknown toolkit');
  return value;
};

/** A toolkit by id: `{ id }`. */
export const toolkitParams = (raw: unknown): { id: ToolkitId } => ({
  id: checkToolkit(fields(raw).id),
});

/** A toolkit and, if named, a variant of it from its offers. */
export function installParams(raw: unknown): {
  id: ToolkitId;
  variant?: string;
} {
  const { id, variant } = fields(raw);
  if (
    variant !== undefined &&
    (typeof variant !== 'string' || variant.length > 64)
  ) {
    throw new Error('Unknown variant');
  }
  return {
    id: checkToolkit(id),
    ...(variant !== undefined && { variant }),
  };
}

/** yt-dlp's file, as the app's dialog gave it: a whole path. */
export function pathParams(raw: unknown): { path: string } {
  const file = fields(raw).path;
  if (
    typeof file !== 'string' ||
    file.length === 0 ||
    file.length > 4096 ||
    file.includes('\0') ||
    !path.isAbsolute(file)
  ) {
    throw new Error('Invalid file');
  }
  return { path: file };
}

/** Download Video turned on or off: `{ id: 'ytdlp', on }`. */
export function enabledParams(raw: unknown): { id: 'ytdlp'; on: boolean } {
  const { id, on } = fields(raw);
  if (id !== 'ytdlp' || typeof on !== 'boolean') {
    throw new Error('Unknown program');
  }
  return { id, on };
}

export type ToolkitMethodsDeps = {
  toolkits: Pick<
    Toolkits,
    'list' | 'install' | 'cancel' | 'remove' | 'checkForUpdates'
  >;
  /** Counts installs, updates and removals, if the person shares usage
   *  data: the toolkit's id and how it went, never why it failed. */
  usage?: Pick<UsageEmitter, 'toolkit'>;
};

export type ExternalMethodsDeps = {
  externalTools: Pick<
    ExternalTools,
    'status' | 'scan' | 'choose' | 'forgetChosen' | 'setEnabled'
  >;
};

export function toolkitMethods(
  deps: ToolkitMethodsDeps,
): Method<unknown, unknown>[] {
  const { toolkits, usage } = deps;
  return [
    defineMethod({
      name: 'toolkits.list',
      scope: 'catalog.read',
      params: none,
      run: (): ToolkitStatus[] => toolkits.list(),
    }),
    // Answered once it is installed, with every toolkit's status. Asked
    // again while it installs, the same install is waited on.
    defineMethod({
      name: 'toolkits.install',
      scope: 'toolkits',
      params: installParams,
      run: async (_ctx, { id, variant }): Promise<ToolkitStatus[]> => {
        // Worked out before it starts, from how the toolkit stands now.
        const action =
          usage &&
          toolkitInstallAction(
            toolkits.list().find((kit) => kit.id === id),
            variant,
          );
        try {
          await toolkits.install(id, variant);
        } catch (error) {
          if (action) {
            usage?.toolkit(
              id,
              action,
              error instanceof InstallCanceled ? 'cancelled' : 'failed',
            );
          }
          throw error;
        }
        if (action) usage?.toolkit(id, action, 'done');
        return toolkits.list();
      },
    }),
    defineMethod({
      name: 'toolkits.cancel',
      scope: 'toolkits',
      params: toolkitParams,
      run: (_ctx, { id }): void => toolkits.cancel(id),
    }),
    defineMethod({
      name: 'toolkits.remove',
      scope: 'toolkits',
      params: toolkitParams,
      run: async (_ctx, { id }): Promise<ToolkitStatus[]> => {
        try {
          await toolkits.remove(id);
        } catch (error) {
          usage?.toolkit(id, 'remove', 'failed');
          throw error;
        }
        usage?.toolkit(id, 'remove', 'done');
        return toolkits.list();
      },
    }),
    defineMethod({
      name: 'toolkits.checkUpdates',
      scope: 'toolkits',
      params: none,
      run: async (ctx): Promise<ToolkitStatus[]> => {
        await toolkits.checkForUpdates(ctx.signal);
        return toolkits.list();
      },
    }),
  ] as Method<unknown, unknown>[];
}

export function externalMethods(
  deps: ExternalMethodsDeps,
): Method<unknown, unknown>[] {
  const { externalTools } = deps;
  return [
    // Says where yt-dlp was found, so only Offlane's own app may ask.
    defineMethod({
      name: 'external.status',
      scope: 'toolkits',
      params: none,
      run: (): ExternalToolsStatus => externalTools.status(),
    }),
    defineMethod({
      name: 'external.rescan',
      scope: 'toolkits',
      params: none,
      run: (): Promise<ExternalToolsStatus> => externalTools.scan(),
    }),
    // The file comes from the system's own dialog, which only Offlane's
    // own app shows; it is used only if it runs as yt-dlp.
    defineMethod({
      name: 'external.setPath',
      scope: 'toolkits',
      params: pathParams,
      run: (ctx, { path: file }): Promise<ExternalToolsStatus> => {
        if (ctx.principal.kind !== 'app') {
          throw new Error('Only Offlane can choose which yt-dlp is used.');
        }
        return externalTools.choose(file);
      },
    }),
    defineMethod({
      name: 'external.forget',
      scope: 'toolkits',
      params: none,
      run: (): Promise<ExternalToolsStatus> => externalTools.forgetChosen(),
    }),
    defineMethod({
      name: 'external.setEnabled',
      scope: 'toolkits',
      params: enabledParams,
      run: (_ctx, { id, on }): ExternalToolsStatus =>
        externalTools.setEnabled(id, on),
    }),
  ] as Method<unknown, unknown>[];
}

/** Adds the toolkits' and yt-dlp's methods to `registry`. */
export function addToolkitMethods(
  registry: Registry,
  deps: ToolkitMethodsDeps & ExternalMethodsDeps,
): void {
  for (const method of [...toolkitMethods(deps), ...externalMethods(deps)]) {
    registry.add(method);
  }
}
