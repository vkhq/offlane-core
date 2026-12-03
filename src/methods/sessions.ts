// History as methods: saving a tool's session, listing, opening, removing
// and clearing them, and the files the person gave a page, named by tokens.
// What History holds is the person's own record of their work, so it needs
// `history`, which only Offlane's own app may hold. A file is added and
// previewed by its token under `files.tokens`, which no grant may hold
// either, so an AI app can neither read History nor name a file the person
// dropped in a window. This file imports no Electron, so the core can carry
// it as it is.
import path from 'node:path';

import type {
  FilePreview,
  SavedFile,
  SessionMeta,
  SessionStatus,
  SessionSummary,
} from '../../shared/types';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { SessionStore } from '../storage/sessions';

export type SessionMethodsDeps = {
  sessions: Pick<
    SessionStore,
    | 'save'
    | 'list'
    | 'get'
    | 'remove'
    | 'clear'
    | 'addFile'
    | 'filePath'
    | 'preview'
    | 'setPreview'
  >;
  /** A file's picture and length (see preview.ts). */
  previewFile: (file: string) => Promise<FilePreview>;
  /** Told after History changed, so whoever shows it can read it again. */
  changed: () => void;
};

const isString = (value: unknown, max = 4096): value is string =>
  typeof value === 'string' && value.length <= max;

/** The params a method takes: an object, never anything else. */
const record = (raw: unknown, what: string): Record<string, unknown> => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`Invalid ${what}`);
  }
  return raw as Record<string, unknown>;
};

/** A session's id: a UUID, as the page makes them. */
export function checkSessionId(value: unknown): string {
  if (!isString(value, 64) || !/^[0-9a-f-]{36}$/i.test(value)) {
    throw new Error('Invalid job id');
  }
  return value;
}

export type SaveParams = {
  id: string;
  toolId: string;
  title: string;
  summary: string;
  meta: SessionMeta;
  state: string;
};

/** A session to save, as the page sends it: checked, with its title and
 *  summary cut to what History shows and its meta cut to what is well
 *  formed. */
export function checkSave(raw: unknown): SaveParams {
  const { id, toolId, title, summary, meta, state } = record(raw, 'session');
  if (
    !isString(id, 64) ||
    !/^[0-9a-f-]{36}$/i.test(id) ||
    !isString(toolId, 128) ||
    !isString(title, 100_000) ||
    !isString(summary, 100_000) ||
    typeof state !== 'string' ||
    state.length > 8 * 1024 * 1024
  ) {
    throw new Error('Invalid session');
  }
  return {
    id,
    toolId,
    title: title.slice(0, 500),
    summary: summary.slice(0, 500),
    meta: checkMeta(meta),
    state,
  };
}

export type AddFileParams = {
  path: string;
  file: { name: string; size: number; type: string };
};

/** A file the person gave a page, to be named by a token from now on. */
export function checkAddFile(raw: unknown): AddFileParams {
  const { path: filePath, file } = record(raw, 'file');
  const { name, size, type } = (file ?? {}) as Record<string, unknown>;
  if (
    !isString(filePath) ||
    !path.isAbsolute(filePath) ||
    !isString(name, 1024) ||
    typeof size !== 'number' ||
    !isString(type, 256)
  ) {
    throw new Error('Invalid file');
  }
  return { path: filePath, file: { name, size, type } };
}

const statuses = new Set<SessionStatus>([
  'draft',
  'running',
  'paused',
  'done',
  'failed',
  'cancelled',
]);

/** A session's meta from the page, keeping only what is well formed. */
export function checkMeta(value: unknown): SessionMeta {
  const input = (value ?? {}) as Record<string, unknown>;
  const meta: SessionMeta = {};
  const { thumbnail, duration, aspect, jobs, doing, done, playlist } = input;
  if (
    isString(thumbnail, 512 * 1024) &&
    /^data:image\/(jpeg|png|webp);base64,/.test(thumbnail)
  ) {
    meta.thumbnail = thumbnail;
  }
  if (typeof duration === 'number' && Number.isFinite(duration)) {
    meta.duration = Math.max(0, duration);
  }
  if (typeof aspect === 'number' && aspect > 0.1 && aspect < 10) {
    meta.aspect = aspect;
  }
  if (jobs && typeof jobs === 'object') {
    const entries = Object.entries(jobs as Record<string, unknown>)
      .filter(
        (entry): entry is [string, SessionStatus] =>
          entry[0].length <= 64 && statuses.has(entry[1] as SessionStatus),
      )
      .slice(0, 1000);
    meta.jobs = Object.fromEntries(entries);
  }
  if (isString(doing, 64)) meta.doing = doing;
  if (isString(done, 64)) meta.done = done;
  if (Number.isInteger(playlist) && (playlist as number) > 0) {
    meta.playlist = playlist as number;
  }
  return meta;
}

/** Methods that take nothing still refuse anything but nothing or `{}`,
 *  so a caller can't hide data in a call that ignores it. */
const none = (raw: unknown): void => {
  if (raw === undefined || raw === null) return;
  if (Object.keys(record(raw, 'request')).length > 0) {
    throw new Error('Invalid request');
  }
};

const byId = (raw: unknown) => ({
  id: checkSessionId(record(raw, 'job id').id),
});

const noPreview: FilePreview = { thumbnail: null, duration: null };

export function sessionMethods(
  deps: SessionMethodsDeps,
): Method<unknown, unknown>[] {
  const { sessions, changed } = deps;
  // Made once per file, and kept with it; asked again while it is being
  // made, it answers both at once.
  const previews = new Map<string, Promise<FilePreview>>();

  const methods = [
    defineMethod({
      name: 'sessions.save',
      scope: 'history',
      params: checkSave,
      run: (_ctx, session): SessionSummary => {
        const saved = sessions.save(session);
        changed();
        return saved;
      },
    }),
    defineMethod({
      name: 'sessions.list',
      scope: 'history',
      params: none,
      run: () => sessions.list(),
    }),
    defineMethod({
      name: 'sessions.get',
      scope: 'history',
      params: byId,
      run: (_ctx, { id }) => sessions.get(id),
    }),
    defineMethod({
      name: 'sessions.remove',
      scope: 'history',
      params: byId,
      run: (_ctx, { id }) => {
        sessions.remove(id);
        changed();
      },
    }),
    defineMethod({
      name: 'sessions.clear',
      scope: 'history',
      params: none,
      run: () => {
        sessions.clear();
        changed();
      },
    }),
    defineMethod({
      name: 'sessions.addFile',
      scope: 'files.tokens',
      params: checkAddFile,
      run: (_ctx, { path: filePath, file }): SavedFile =>
        sessions.addFile(filePath, file),
    }),
    defineMethod({
      name: 'sessions.preview',
      scope: 'files.tokens',
      // A token that isn't a short string is answered as an unknown one,
      // with no picture, as before.
      params: (raw) => {
        const { token } = record(raw, 'file');
        return { token: isString(token, 64) ? token : null };
      },
      run: (_ctx, { token }): FilePreview | Promise<FilePreview> => {
        const file = token === null ? null : sessions.filePath(token);
        if (!file || token === null) return noPreview;
        const kept = sessions.preview(token);
        if (kept) return kept;
        let pending = previews.get(token);
        if (!pending) {
          pending = deps
            .previewFile(file)
            .then((preview) => {
              sessions.setPreview(token, preview);
              return preview;
            })
            .finally(() => previews.delete(token));
          previews.set(token, pending);
        }
        return pending;
      },
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** Adds History's methods to `registry`. */
export function addSessionMethods(
  registry: Registry,
  deps: SessionMethodsDeps,
): void {
  for (const method of sessionMethods(deps)) registry.add(method);
}
