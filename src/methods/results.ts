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

import {
  checkResult,
  leftNote,
  RESULT_GONE,
  type ResultRef,
  resultFiles,
} from '../../shared/results';
import { defineMethod, type CallContext } from '../api/method';
import type { Registry } from '../api/registry';
import type { SavedFiles, SavedRecord } from '../storage/savedFiles';
import type { ToolQueue } from '../tools/queue';
import { mayTouchDownload } from './downloads';
import { mayFollow } from './jobs';

export type ResultMethodsDeps = {
  queue: Pick<ToolQueue, 'outputsOf' | 'ownerOf'>;
  /** The file a download saved, once it has finished. */
  downloadFile: (id: string) => string | undefined;
  /** What a result noted of its files as it saved them. */
  recordOf: (
    source: ResultRef['source'],
    id: string,
  ) => SavedRecord | undefined;
  /** Moves only files known to be those Offlane saved. */
  saved: Pick<SavedFiles, 'moveOf'>;
  /** Moves a file to the Trash. */
  trash: (file: string) => Promise<void>;
  /** Takes it off its list: nothing of it is left. */
  forget: (source: ResultRef['source'], id: string) => void;
  exists?: (file: string) => boolean;
};

const gone = () => new Error(RESULT_GONE);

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
    const files = resultFiles(savedFiles(deps, ctx, ref), ref.index);
    if (files.length === 0 || !files.every((file) => exists(file))) {
      throw gone();
    }
    return files;
  };

  registry.add(
    defineMethod({
      name: 'results.files',
      scope: 'files.tokens',
      params: checkResult,
      run: (ctx, ref): string[] => filesOf(ctx, ref),
    }),
  );

  // Found again here, not taken from the caller, so only what our own
  // records name ever goes, and only while it is as it was saved: a name
  // may since be another file's, the person's own. What is left is said as
  // an error: the answer is only true, and a caller shows an error already.
  // Files gone since are passed over, unless all are. Once none of its own
  // files is left, it comes off its list, whatever is under their names.
  registry.add(
    defineMethod({
      name: 'results.trash',
      scope: 'files.tokens',
      params: checkResult,
      run: async (ctx, ref): Promise<true> => {
        const files = resultFiles(savedFiles(deps, ctx, ref), ref.index);
        const record = deps.recordOf(ref.source, ref.id);
        if (files.length === 0 || !record) throw gone();
        const { left, ...said } = await deps.saved.moveOf(
          record,
          files,
          deps.trash,
        );
        if (said.moved + said.changed + said.unknown === 0) throw gone();
        if (!left) deps.forget(ref.source, ref.id);
        const note = leftNote(said);
        if (note) throw new Error(note);
        return true;
      },
    }),
  );
}
