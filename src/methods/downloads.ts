// Downloads as methods: looking a link up, queueing it, and following,
// pausing, retrying or removing what was queued. Every check the page's
// requests went through before is here, unchanged, so a caller on any
// connection is held to the same rules as the app's own page.
//
// What touches the screen (showing a file in Finder, opening it, playing it,
// copying text) stays with the app, which asks `dl.outputPath` for the file
// and does the rest itself. This file imports no Electron.
import { existsSync } from 'node:fs';

import type { Principal } from '../../shared/core/principal';
import type { DownloadRequest, FilePreview, Job } from '../../shared/types';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { DownloadManager } from '../downloads/manager';
import { cleanDownloadRequest } from '../downloads/requests';

export type DownloadMethodsDeps = {
  manager: Pick<
    DownloadManager,
    | 'probe'
    | 'enqueue'
    | 'list'
    | 'get'
    | 'cancel'
    | 'pause'
    | 'resume'
    | 'retry'
    | 'remove'
    | 'entryThumbnail'
    | 'debugInfo'
    | 'on'
  >;
  /** Throws while Download Video is off or yt-dlp is gone. */
  ytdlpReady: () => void;
  /** A video's own picture from the site it came from, fetched once. */
  siteThumbnail: (url: string) => Promise<string | null>;
  /** A file's picture and length. */
  previewFile: (file: string) => Promise<FilePreview>;
  /** Whether a file is still there; the disk unless a test says. */
  exists?: (file: string) => boolean;
};

/** The file a download saved, for the app to show, open or play. */
export type DownloadFile = {
  path: string;
  completed: boolean;
  /** The audio language chosen, played first. */
  audioLanguage?: string;
  /** The video's original audio language, saved beside it. */
  originalLanguage?: string;
};

const isString = (value: unknown, max = 4096): value is string =>
  typeof value === 'string' && value.length <= max;

/** The params as an object, or nothing when they aren't one. */
const fields = (raw: unknown): Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};

/** A download's id, as the manager makes them. */
export function checkDownloadId(value: unknown): string {
  if (!isString(value, 64) || !/^[0-9a-f-]{36}$/i.test(value)) {
    throw new Error('Invalid job id');
  }
  return value;
}

const idParams = (raw: unknown) => ({ id: checkDownloadId(fields(raw).id) });

/** At most this many links are queued in one call. */
const maxRequests = 1000;

/** Requests to queue, each made safe before it reaches the manager. */
export function checkDownloadRequests(value: unknown): DownloadRequest[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > maxRequests
  ) {
    throw new Error('Nothing to download');
  }
  return value.map(cleanDownloadRequest);
}

/**
 * Whether a caller may see or act on a download. The app sees every one, as
 * the person's own window does. A grant sees only those it queued itself, so
 * an AI app can never follow, stop or remove the person's downloads, or
 * learn where they were saved. Any other caller sees none.
 */
export function mayTouchDownload(
  principal: Principal,
  queuedBy: string | undefined,
): boolean {
  if (principal.kind === 'app') return true;
  if (principal.kind === 'grant') return queuedBy === principal.grant;
  return false;
}

/** Adds the downloads methods, all under `downloads` but the file's own
 *  path, which is `files.tokens`. */
export function addDownloadMethods(
  registry: Registry,
  deps: DownloadMethodsDeps,
): void {
  const { manager } = deps;
  const exists = deps.exists ?? existsSync;

  // Which grant queued each download, for those a grant queued. It lives
  // only as long as this process: after a restart such a download is the
  // app's alone, which errs on the side of the grant seeing less.
  const queuedBy = new Map<string, string>();
  manager.on('job-removed', (id) => queuedBy.delete(id));

  const grantOf = (principal: Principal) =>
    principal.kind === 'grant' ? principal.grant : undefined;

  /** The download, if there is one and the caller may touch it. */
  const visible = (principal: Principal, id: string): Job | undefined =>
    mayTouchDownload(principal, queuedBy.get(id)) ? manager.get(id) : undefined;

  /** Each frame made for a finished download's card, once per file. */
  const frames = new Map<string, Promise<string | null>>();

  /** A method that acts on one download the caller may touch, and does
   *  nothing for one it may not, as for one that doesn't exist. */
  const onOne = (
    name: string,
    act: (id: string) => void,
  ): Method<{ id: string }, void> =>
    defineMethod({
      name,
      scope: 'downloads',
      params: idParams,
      run: (ctx, { id }) => {
        if (visible(ctx.principal, id)) act(id);
      },
    });

  registry.add(
    defineMethod({
      name: 'dl.probe',
      scope: 'downloads',
      params: (raw) => {
        const { url } = fields(raw);
        if (!isString(url)) throw new Error('Invalid URL');
        return { url };
      },
      run: (_ctx, { url }) => manager.probe(url),
    }),
  );

  registry.add(
    defineMethod({
      name: 'dl.enqueue',
      scope: 'downloads',
      params: (raw) => ({ requests: fields(raw).requests }),
      run: (ctx, { requests }) => {
        // Nothing is queued while Download Video is off or yt-dlp is gone,
        // and that is said before whatever is wrong with the requests.
        deps.ytdlpReady();
        const jobs = manager.enqueue(checkDownloadRequests(requests));
        const grant = grantOf(ctx.principal);
        if (grant) for (const job of jobs) queuedBy.set(job.id, grant);
        return jobs;
      },
    }),
  );

  registry.add(
    defineMethod({
      name: 'dl.list',
      scope: 'downloads',
      params: () => ({}),
      run: (ctx) =>
        manager
          .list()
          .filter((job) =>
            mayTouchDownload(ctx.principal, queuedBy.get(job.id)),
          ),
    }),
  );

  registry.add(onOne('dl.cancel', (id) => manager.cancel(id)));
  registry.add(onOne('dl.pause', (id) => manager.pause(id)));
  registry.add(onOne('dl.resume', (id) => manager.resume(id)));
  registry.add(onOne('dl.retry', (id) => manager.retry(id)));
  registry.add(onOne('dl.remove', (id) => manager.remove(id)));

  // A picture for a download's card: the site's thumbnail, fetched and
  // inlined (the page may only show inline images); else, once saved, a
  // frame of the file.
  registry.add(
    defineMethod({
      name: 'dl.preview',
      scope: 'downloads',
      params: idParams,
      run: async (ctx, { id }) => {
        const job = visible(ctx.principal, id);
        if (!job) return null;
        if (job.thumbnail) {
          const found = await deps.siteThumbnail(job.thumbnail);
          if (found) return found;
        }
        const file = job.status === 'completed' ? job.outputPath : undefined;
        if (!file || !exists(file)) return null;
        let frame = frames.get(file);
        if (!frame) {
          frame = deps
            .previewFile(file)
            .then((preview) => preview.thumbnail)
            .catch(() => null);
          frames.set(file, frame);
        }
        return frame;
      },
    }),
  );

  // A playlist video's picture, when the lookup gave none: its address
  // comes from the lookup, never from the caller. Anything else asked
  // for gets no picture, as before.
  registry.add(
    defineMethod({
      name: 'dl.entryThumbnail',
      scope: 'downloads',
      params: (raw) => {
        const { token, index } = fields(raw);
        return isString(token, 64) && typeof index === 'number'
          ? { token, index }
          : null;
      },
      run: (_ctx, params) =>
        params ? manager.entryThumbnail(params.token, params.index) : null,
    }),
  );

  // What went wrong, for the person to send in a report. It names
  // programs and folders on this Mac, so it is the app's alone.
  registry.add(
    defineMethod({
      name: 'dl.debugInfo',
      scope: 'downloads',
      params: idParams,
      run: (ctx, { id }) =>
        ctx.principal.kind === 'app' ? manager.debugInfo(id) : '',
    }),
  );

  // The file a download saved. The path never reaches a page: the app
  // uses it to show, open or play the file.
  registry.add(
    defineMethod({
      name: 'dl.outputPath',
      scope: 'files.tokens',
      params: idParams,
      run: (ctx, { id }): DownloadFile | null => {
        const job = visible(ctx.principal, id);
        if (!job?.outputPath) return null;
        return {
          path: job.outputPath,
          completed: job.status === 'completed',
          ...(job.audioLanguage && { audioLanguage: job.audioLanguage }),
          ...(job.originalLanguage && {
            originalLanguage: job.originalLanguage,
          }),
        };
      },
    }),
  );
}
