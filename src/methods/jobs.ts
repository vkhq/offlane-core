// Tools' jobs as methods: listing and following them, cancelling, removing
// and undoing them, and reading what they made. A caller sees and touches
// only the jobs it started, unless it holds `jobs.all`; one it may not see
// is treated as one that isn't there, so it can't be told apart from a job
// that never was. Paths never leave here except through the methods the app
// alone may call (`files.tokens`), which it needs to show a file in Finder
// or open it.
//
// No Electron import: what needs a window is passed in.
import { existsSync, statSync } from 'node:fs';
import { open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { type OwnerKey } from '../../shared/core/owner';
import { mayHold } from '../../shared/core/principal';
import type { Scope } from '../../shared/core/scopes';
import type { OutputText } from '../../shared/textResult';
import { showsOriginal } from '../../shared/textResult';
import { videoUnderSubtitles } from '../../shared/text/subtitleVideo';
import { gifDelays } from '../../shared/gif';
import type { ToolJob, ToolPreview } from '../../shared/tools';
import type { FilePreview, SavedFile } from '../../shared/types';
import type { CallContext } from '../api/method';
import type { Registry } from '../api/registry';
import {
  checkOutputIndex,
  readOriginalText,
  readOutputText,
} from '../tools/outputs';
import type { RunOwner, ToolQueue } from '../tools/queue';

export type JobMethodsDeps = {
  queue: Pick<
    ToolQueue,
    | 'list'
    | 'ownerOf'
    | 'cancel'
    | 'remove'
    | 'undo'
    | 'outputsOf'
    | 'shownFiles'
    | 'inputOf'
    | 'sourceOf'
    | 'preview'
  >;
  /** Whether the page `owner` names is open now; a closed page's runs are
   *  anyone's who may see every job. */
  pageOpen: (owner: OwnerKey) => boolean;
  /** Registers a file like a dropped one, so it is named by a token. */
  saveFile: (
    file: string,
    info: { name: string; size: number; type: string },
  ) => SavedFile;
  /** Where a saved file's token points, or null. */
  fileOfToken: (token: string) => string | null;
  /** An editor's file (a token or an earlier output) as a path; throws if
   *  it is gone. */
  mediaFile: (ref: unknown) => string;
  /** A file's picture and length. */
  previewFile: (file: string) => Promise<FilePreview>;
  /** The picture of the video a file was made from, if that was downloaded. */
  sourceThumbnail: (file: string) => Promise<string | null>;
  /** Tells the caller how far its preview has got. */
  previewProgress: (
    owner: OwnerKey,
    progress: { id: string; percent: number | null },
  ) => void;
  /** Where previews are written, each deleted once it is read. */
  previewDir: string;
};

const isString = (value: unknown, max = 4096): value is string =>
  typeof value === 'string' && value.length <= max;

/** A job's id, as every job and download has: a random UUID. */
export function checkJobId(value: unknown): string {
  if (!isString(value, 64) || !/^[0-9a-f-]{36}$/i.test(value)) {
    throw new Error('Invalid job id');
  }
  return value;
}

/** The fields of a params object, or none for anything else. */
const fields = (raw: unknown): Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};

const byId = (raw: unknown) => ({ id: checkJobId(fields(raw).id) });

/** The most of a GIF sent in one piece: well inside a binary frame. */
export const GIF_PIECE_BYTES = 8 * 1024 * 1024;

/**
 * Up to `most` bytes of `file` from `start`, and the file's whole size, read
 * through one opened file, so the size and the bytes are of the same file.
 * A start past the end gives no bytes.
 */
async function readPiece(
  file: string,
  start: number,
  most: number,
): Promise<{ bytes: Uint8Array; size: number }> {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.max(0, Math.min(most, size - start));
    const bytes = new Uint8Array(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(
        bytes,
        read,
        length - read,
        start + read,
      );
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    return { bytes: bytes.subarray(0, read), size };
  } finally {
    await handle.close();
  }
}

const byOutput = (raw: unknown) => {
  const { id, index } = fields(raw);
  return { id: checkJobId(id), index: checkOutputIndex(index) };
};

/**
 * Whether a caller holds `scope`, for a method that does more for a caller
 * holding it than its own scope allows. As the registry does for a method's
 * scope, a scope the caller's kind may never hold doesn't count, so a grant
 * handed one by mistake still can't use it.
 */
export function holds(
  ctx: Pick<CallContext, 'principal' | 'scopes'>,
  scope: Scope,
): boolean {
  return ctx.scopes.has(scope) && mayHold(ctx.principal, scope);
}

/** Whether `run` is the caller's own: started by it, on a connection that
 *  is still open. */
const ownRun = (ctx: CallContext, run: RunOwner) =>
  run.held && run.owner === ctx.owner;

/**
 * Whether a caller may see a job at all: follow it, cancel it, remove it or
 * use what it made. Its own, or anyone's with `jobs.all`.
 */
export function mayFollow(
  ctx: CallContext,
  run: RunOwner | undefined,
): run is RunOwner {
  return !!run && (holds(ctx, 'jobs.all') || ownRun(ctx, run));
}

/**
 * Whether a caller may read the words a job made, or play the file they
 * came from: stricter than seeing it, as a page never gets the text of a
 * file it didn't run a tool on. Its own run; or, for a caller that sees
 * every job, a run no open page holds (its page or connection has gone,
 * or it is from before), as History shows those to anyone.
 */
export function mayReadText(
  ctx: CallContext,
  run: RunOwner | undefined,
  pageOpen: (owner: OwnerKey) => boolean,
): run is RunOwner {
  if (!run) return false;
  if (ownRun(ctx, run)) return true;
  return holds(ctx, 'jobs.all') && (!run.held || !pageOpen(run.owner));
}

/** A finished output given to a page by a token, as What's Next? does. */
function saveOutput(deps: JobMethodsDeps, file: string, type = ''): SavedFile {
  return deps.saveFile(file, {
    name: path.basename(file),
    size: statSync(file).size,
    type,
  });
}

/** Checks a preview's params: its id, the tool, the editor's file and the
 *  token chosen for each file option. */
function previewParams(raw: unknown) {
  const { id, toolId, media, values, attachments = {} } = fields(raw);
  const previewId = checkJobId(id);
  if (!isString(toolId, 128)) throw new Error('Invalid request');
  if (
    typeof attachments !== 'object' ||
    attachments === null ||
    Array.isArray(attachments)
  ) {
    throw new Error('Invalid request');
  }
  const given = Object.entries(attachments);
  if (
    given.length > 20 ||
    !given.every(([key, token]) => isString(key, 128) && isString(token, 64))
  ) {
    throw new Error('Invalid request');
  }
  return {
    id: previewId,
    toolId,
    media,
    values,
    attachments: given as [string, string][],
  };
}

const none: FilePreview = { thumbnail: null, duration: null };

/** Adds the jobs' methods to `registry`. */
export function addJobMethods(registry: Registry, deps: JobMethodsDeps) {
  const { queue } = deps;
  /** The job `id`, if the caller may see it. */
  const seen = (ctx: CallContext, id: string) =>
    mayFollow(ctx, queue.ownerOf(id));
  /**
   * As `seen`, for a method that answers a job it can't see as if the job
   * weren't there: an AI app asking after another's job is written down as
   * refused all the same, as every refusal of one is. The audit log keeps
   * only an AI app's calls.
   */
  const seenFor = (ctx: CallContext, id: string, method: string) => {
    if (seen(ctx, id)) return true;
    ctx.audit({ method, outcome: 'refused' });
    return false;
  };
  /** Refused unless the caller may read the job's words. */
  const readable = (ctx: CallContext, id: string) => {
    if (!mayReadText(ctx, queue.ownerOf(id), deps.pageOpen)) {
      throw new Error('Forbidden');
    }
  };
  /** A seen job's `index`th output, or undefined. */
  const output = (
    ctx: CallContext,
    id: string,
    index: number,
    method: string,
  ) => (seenFor(ctx, id, method) ? queue.outputsOf(id)[index] : undefined);

  // A frame of a finished output, for its card: made once per file.
  const outputPreviews = new Map<string, Promise<FilePreview>>();
  const previewOf = (file: string) => {
    let preview = outputPreviews.get(file);
    if (!preview) {
      // The picture of the video it came from, if that was downloaded;
      // else a frame of its own. Its length is always its own.
      preview = Promise.all([
        deps.previewFile(file).catch(() => none),
        deps.sourceThumbnail(file).catch(() => null),
      ]).then(async ([own, source]) => {
        // A GIF: its frames, and its length from their delays (FFmpeg
        // reads it as a still picture).
        const gif =
          path.extname(file).toLowerCase() === '.gif'
            ? await readFile(file)
                .then((bytes) => gifDelays(bytes))
                .catch(() => null)
            : null;
        return {
          thumbnail: source ?? own.thumbnail,
          duration: gif
            ? gif.reduce((total, delay) => total + delay, 0) / 1000
            : own.duration,
          ...(gif && { frames: gif.length }),
        };
      });
      outputPreviews.set(file, preview);
    }
    return preview;
  };

  // Previews under way, by their caller and id: a new one with the same id
  // stops the last, and no caller can stop another's.
  const previewRuns = new Map<string, AbortController>();
  const previewKey = (owner: OwnerKey, id: string) => `${owner}|${id}`;

  registry.add({
    name: 'jobs.list',
    scope: 'jobs.own',
    params: () => undefined,
    run: (ctx): ToolJob[] => queue.list().filter((job) => seen(ctx, job.id)),
  });
  registry.add({
    name: 'jobs.cancel',
    scope: 'jobs.own',
    params: byId,
    run: (ctx, { id }) => {
      const own = seen(ctx, id);
      if (own) queue.cancel(id);
      // An AI app's cancel is written down, as its runs are.
      if (ctx.principal.kind === 'grant') {
        ctx.audit({ method: 'jobs.cancel', outcome: own ? 'done' : 'refused' });
      }
    },
  });
  registry.add({
    name: 'jobs.remove',
    scope: 'jobs.own',
    params: byId,
    run: (ctx, { id }) => {
      if (seenFor(ctx, id, 'jobs.remove')) queue.remove(id);
    },
  });
  // Batch Rename's Undo: what it renamed is renamed back, by the queue's
  // own journal of it.
  registry.add({
    name: 'jobs.undo',
    scope: 'jobs.own',
    params: byId,
    run: (ctx, { id }): string =>
      // One it can't see has nothing to undo, as one never run hasn't.
      queue.undo(seenFor(ctx, id, 'jobs.undo') ? id : ''),
  });
  // What a finished job made: names and sizes. Where they are is told only
  // to an AI app, which names its files by path and sees only its own
  // jobs, whose results are in its own folder or beside files it was given;
  // the app names files by token and asks for a path when it needs one.
  registry.add({
    name: 'jobs.outputs',
    scope: 'jobs.own',
    params: byId,
    run: (ctx, { id }) => {
      const byPath = holds(ctx, 'files.granted');
      return (seenFor(ctx, id, 'jobs.outputs') ? queue.outputsOf(id) : []).map(
        (file) => {
          let size: number | null = null;
          try {
            size = statSync(file).size;
          } catch {
            // Gone since: listed without a size.
          }
          return {
            name: path.basename(file),
            size,
            ...(byPath && { path: file }),
          };
        },
      );
    },
  });
  // A text result's words, for its card: only for a run the caller may
  // read (see mayReadText), and only a text file of a run that finished;
  // the path comes from the queue's own record. See readOutputText for
  // what is read.
  registry.add({
    name: 'jobs.outputText',
    scope: 'jobs.own',
    params: byOutput,
    run: (ctx, { id, index }): Promise<OutputText> => {
      readable(ctx, id);
      const file = queue.outputsOf(id)[index];
      if (!file) throw new Error('That result is no longer there.');
      return readOutputText(file);
    },
  });
  // What a translation was made from, beside it on its card: by the same
  // rules, and only for a tool whose card shows it. The input is the one
  // the queue ran it on; the caller never names it.
  registry.add({
    name: 'jobs.originalText',
    scope: 'jobs.own',
    params: byId,
    run: (ctx, { id }): Promise<OutputText> => {
      readable(ctx, id);
      const job = queue.list().find((one) => one.id === id);
      const file = queue.outputsOf(id)[0];
      const input = file && queue.inputOf(file);
      if (!job || !showsOriginal(job.toolId) || !input) {
        throw new Error('That result is no longer there.');
      }
      return readOriginalText(input, file);
    },
  });
  // The video a subtitle output's times are from, for Burn In Subtitles
  // offered under it: by the same rules, for this run and every run it
  // came through, and found from the queue's own records. Given as a
  // saved file's token, never its path.
  registry.add({
    name: 'jobs.subtitledVideo',
    scope: 'files.tokens',
    params: byOutput,
    run: (ctx, { id, index }): SavedFile | null => {
      readable(ctx, id);
      const file = queue.outputsOf(id)[index];
      if (!file) throw new Error('That result is no longer there.');
      const video = videoUnderSubtitles(
        file,
        {
          // The latest, should a file have been made again where one was.
          madeBy: (made) =>
            queue
              .list()
              .filter((job) => queue.outputsOf(job.id).includes(made))
              .at(-1),
          sourceOf: (run) => queue.sourceOf(run),
          inputOf: (made) => queue.inputOf(made),
        },
        (run) => mayReadText(ctx, queue.ownerOf(run), deps.pageOpen),
      );
      if (!video || !existsSync(video)) return null;
      return saveOutput(deps, video);
    },
  });
  // The file a transcript was made from, to play from its times: held to
  // the same rules as its words. Only the app plays files, so only it
  // gets the path.
  registry.add({
    name: 'jobs.sourcePath',
    scope: 'files.tokens',
    params: byId,
    run: (ctx, { id }): string => {
      readable(ctx, id);
      const source = queue.sourceOf(id);
      if (!source) throw new Error('This transcript has no file to play.');
      if (!existsSync(source)) {
        throw new Error('The file it was made from is no longer there.');
      }
      return source;
    },
  });
  // A finished output given to another tool's page, as What's Next? does:
  // registered like a dropped file, so the page names it by a token.
  registry.add({
    name: 'jobs.outputFile',
    scope: 'files.tokens',
    params: byOutput,
    run: (ctx, { id, index }): SavedFile => {
      const file = output(ctx, id, index, 'jobs.outputFile');
      if (!file || !existsSync(file)) {
        throw new Error('That result is no longer there.');
      }
      return saveOutput(
        deps,
        file,
        path.extname(file).toLowerCase() === '.pdf' ? 'application/pdf' : '',
      );
    },
  });
  // Where an output is, for the app to open it or play it; none for one
  // that isn't there.
  registry.add({
    name: 'jobs.outputPath',
    scope: 'files.tokens',
    params: byOutput,
    run: (ctx, { id, index }): string | null =>
      output(ctx, id, index, 'jobs.outputPath') ?? null,
  });
  // What Show in Finder shows of a finished job: its outputs, or for one
  // that renamed in place, the files it renamed, where they are now.
  registry.add({
    name: 'jobs.revealPath',
    scope: 'files.tokens',
    params: byOutput,
    run: (ctx, { id, index }): string | null =>
      (seen(ctx, id) ? queue.shownFiles(id)[index] : undefined) ?? null,
  });
  // A frame of a finished output, and its length, for its card.
  registry.add({
    name: 'jobs.preview',
    scope: 'jobs.own',
    params: byId,
    run: (ctx, { id }): FilePreview | Promise<FilePreview> => {
      const file = output(ctx, id, 0, 'jobs.preview');
      return file && existsSync(file) ? previewOf(file) : none;
    },
  });
  // A tool run on an editor's file without a job (see
  // ToolQueue.preview), its file handed back as bytes and then deleted.
  registry.add({
    name: 'jobs.makePreview',
    scope: 'files.tokens',
    params: previewParams,
    run: async (ctx, request): Promise<ToolPreview> => {
      const file = deps.mediaFile(request.media);
      // The file chosen for each file option, by the token it was saved
      // with: its path comes from our own records, never from the caller.
      const attachments = Object.fromEntries(
        request.attachments.map(([key, token]) => {
          const found = deps.fileOfToken(token);
          if (!found) throw new Error('A saved file is no longer known.');
          return [key, found];
        }),
      );
      const key = previewKey(ctx.owner, request.id);
      previewRuns.get(key)?.abort();
      const controller = new AbortController();
      previewRuns.set(key, controller);
      // The caller going away stops it too.
      const stop = () => controller.abort();
      ctx.signal.addEventListener('abort', stop);
      try {
        const { output: made, note } = await queue.preview(
          request.toolId,
          { file, values: request.values, attachments },
          {
            dir: deps.previewDir,
            signal: controller.signal,
            onProgress: (percent) =>
              deps.previewProgress(ctx.owner, { id: request.id, percent }),
          },
        );
        try {
          const bytes = await readFile(made);
          return {
            bytes: new Uint8Array(bytes),
            size: bytes.byteLength,
            ...(note && { note }),
          };
        } finally {
          await rm(made, { force: true });
        }
      } finally {
        ctx.signal.removeEventListener('abort', stop);
        if (previewRuns.get(key) === controller) previewRuns.delete(key);
      }
    },
  });
  registry.add({
    name: 'jobs.cancelPreview',
    scope: 'files.tokens',
    params: byId,
    run: (ctx, { id }) => {
      previewRuns.get(previewKey(ctx.owner, id))?.abort();
    },
  });
  // A finished GIF, for the app's GIF player, which draws its frames
  // itself: sent as binary after the answer, which says only its size.
  // Asked from `start`, it is one piece of at most GIF_PIECE_BYTES, which
  // fits in one binary frame over the socket, and the answer says the whole
  // file's size, so a client asks piece after piece until it has it all.
  registry.add({
    name: 'jobs.gifBytes',
    scope: 'jobs.own',
    params: (raw: unknown) => {
      const { start } = fields(raw);
      if (
        start !== undefined &&
        (!Number.isSafeInteger(start) || (start as number) < 0)
      ) {
        throw new Error('Invalid request');
      }
      return { ...byId(raw), start: start as number | undefined };
    },
    // One object, `binary` at its top, which is how a client reading the
    // API's description knows bytes follow: the whole file's size, and, for
    // a piece, where it starts and how long it is.
    run: async (
      ctx,
      { id, start },
    ): Promise<{
      binary: true;
      size: number;
      start?: number;
      length?: number;
    }> => {
      if (!ctx.binary) throw new Error('This needs a binary answer.');
      const file = output(ctx, id, 0, 'jobs.gifBytes');
      if (!file || path.extname(file).toLowerCase() !== '.gif') {
        throw new Error('This isn’t a GIF.');
      }
      if (!existsSync(file)) {
        throw new Error('The file is no longer where it was saved.');
      }
      if (statSync(file).size > 1024 * 1024 * 1024) {
        throw new Error('This GIF is too large to play in the app.');
      }
      if (start === undefined) {
        const bytes = new Uint8Array(await readFile(file));
        ctx.binary(bytes);
        return { binary: true as const, size: bytes.byteLength };
      }
      const piece = await readPiece(file, start, GIF_PIECE_BYTES);
      ctx.binary(piece.bytes);
      return {
        binary: true as const,
        size: piece.size,
        start,
        length: piece.bytes.byteLength,
      };
    },
  });
}
