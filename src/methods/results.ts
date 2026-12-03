// What runs and downloads made, as methods: which files a result has, for
// the app to copy or drag them, and moving them to the Trash once the person
// has said so. A caller names a result by its job, never by path, and gets
// paths back, so both need `files.tokens`, which no AI app may hold. A
// result counts only if the caller may see the job that made it.
//
// Asking the person first, and copying or dragging, are the app's screen
// work (see results.ts beside methods/). No Electron import: how a file goes
// to the Trash is passed in.
import { existsSync } from 'node:fs';

import { checkResult, type ResultRef, resultFiles } from '../../shared/results';
import { defineMethod, type CallContext } from '../api/method';
import type { Registry } from '../api/registry';
import type { ToolQueue } from '../tools/queue';
import { mayTouchDownload } from './downloads';
import { mayFollow } from './jobs';

export type ResultMethodsDeps = {
  queue: Pick<ToolQueue, 'outputsOf' | 'ownerOf'>;
  /** The file a download saved, once it has finished. */
  downloadFile: (id: string) => string | undefined;
  /** Moves a file to the Trash. */
  trash: (file: string) => Promise<void>;
  /** Takes it off its list: nothing of it is left. */
  forget: (source: ResultRef['source'], id: string) => void;
  exists?: (file: string) => boolean;
};

const gone = () => new Error('The file is no longer where it was saved.');

/**
 * Every file a result saved, or none if `ctx` may not see it. A tool's run
 * counts if it is the caller's or the caller holds `jobs.all`; a download
 * only for a caller that may see every one, as which grant queued it isn't
 * known here.
 */
export function savedFiles(
  deps: Pick<ResultMethodsDeps, 'queue' | 'downloadFile'>,
  ctx: CallContext,
  ref: ResultRef,
): string[] {
  if (ref.source === 'tool') {
    return mayFollow(ctx, deps.queue.ownerOf(ref.id))
      ? [...deps.queue.outputsOf(ref.id)]
      : [];
  }
  const file = mayTouchDownload(ctx.principal, undefined)
    ? deps.downloadFile(ref.id)
    : undefined;
  return file === undefined ? [] : [file];
}

/** Adds the results' methods to `registry`. */
export function addResultMethods(
  registry: Registry,
  deps: ResultMethodsDeps,
): void {
  const exists = deps.exists ?? existsSync;

  /** A result's files, all of them still there. */
  const filesOf = (ctx: CallContext, ref: ResultRef) => {
    const saved = savedFiles(deps, ctx, ref);
    const files = resultFiles(saved, ref.index);
    if (files.length === 0 || !files.every((file) => exists(file))) {
      throw gone();
    }
    return { saved, files };
  };

  registry.add(
    defineMethod({
      name: 'results.files',
      scope: 'files.tokens',
      params: checkResult,
      run: (ctx, ref): string[] => filesOf(ctx, ref).files,
    }),
  );

  // Found again here, not taken from the caller, so only what our own
  // records name ever goes. Once none of its files is left, it comes off
  // its list.
  registry.add(
    defineMethod({
      name: 'results.trash',
      scope: 'files.tokens',
      params: checkResult,
      run: async (ctx, ref): Promise<true> => {
        const { saved, files } = filesOf(ctx, ref);
        for (const file of files) await deps.trash(file);
        if (!saved.some((file) => exists(file))) {
          deps.forget(ref.source, ref.id);
        }
        return true;
      },
    }),
  );
}
