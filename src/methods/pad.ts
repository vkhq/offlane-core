// SPDX-License-Identifier: GPL-3.0-or-later
// Pad as methods: its pages and their pictures, for the window that shows
// them. Every one needs `launcher`, which only Offlane's own app holds and no
// grant ever may: a page is the person's own writing, kept in the launcher's
// encrypted database. A page is named by its random id, never by its title.
//
// Lists grow with what is kept, so they come in parts, each with a cursor
// for the next. A picture is larger than one message may be, so it is sent
// in parts, by the caller that started it, and comes back as one binary
// frame after the answer that says what it is.
//
// Every argument is untrusted: each is checked here for its shape, and the
// store checks it again against what it holds. No Electron import.
import {
  isPadId,
  MAX_PAD_LIST_PAGE,
  MAX_PAD_PICTURE_BYTES,
  MAX_PAD_PICTURE_PART,
  MAX_PAD_QUERY,
  MAX_PAD_TEXT_BYTES,
  MAX_PAD_TITLE,
  PAD_LIST_PAGE,
  type PadList,
  type PadPage,
  type PadSummary,
} from '../../shared/launcher/pad';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { Pad } from '../pad/pages';

export type PadMethodsDeps = {
  pad: Pick<
    Pad,
    | 'list'
    | 'search'
    | 'get'
    | 'create'
    | 'update'
    | 'pin'
    | 'remove'
    | 'restore'
    | 'purge'
    | 'emptyBin'
    | 'startPicture'
    | 'addPicturePart'
    | 'finishPicture'
    | 'cancelPicture'
    | 'picture'
  >;
};

/** A picture as its answer says it: its bytes follow in a binary frame. */
export type PadPictureAnswer = { binary: true; type: string; size: number };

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

const pageId = (value: unknown): string => {
  if (!isPadId(value)) throw new Error('Invalid request');
  return value;
};

const byId = (raw: unknown) => ({ id: pageId(fields(raw, ['id']).id) });

/** A random id handed out for a picture or a picture being sent. */
const randomId = pageId;

/** A part's size: from one to the most a list answers with. */
function limitOf(value: unknown): number {
  if (value === undefined) return PAD_LIST_PAGE;
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 1 ||
    (value as number) > MAX_PAD_LIST_PAGE
  ) {
    throw new Error('Invalid request');
  }
  return value as number;
}

function cursorOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 64) {
    throw new Error('Invalid request');
  }
  return value;
}

/** A page's text, of no more than the store keeps: longer is said in words
 *  by the store, but nothing far past it is taken in. */
function textOf(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_PAD_TEXT_BYTES) {
    throw new Error('Invalid request');
  }
  return value;
}

function titleOf(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > MAX_PAD_TITLE * 4) {
    throw new Error('Invalid request');
  }
  return value;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** A part of a picture, as base64 or bytes. */
function partOf(value: unknown): Buffer {
  if (value instanceof Uint8Array) {
    if (value.length > MAX_PAD_PICTURE_PART) throw new Error('Invalid request');
    return Buffer.from(value);
  }
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > Math.ceil(MAX_PAD_PICTURE_PART / 3) * 4 ||
    value.length % 4 !== 0 ||
    !BASE64.test(value)
  ) {
    throw new Error('Invalid request');
  }
  return Buffer.from(value, 'base64');
}

export function padMethods(deps: PadMethodsDeps): Method<unknown, unknown>[] {
  const { pad } = deps;
  const methods = [
    // One part of the pages, or of those in the bin.
    defineMethod({
      name: 'pad.list',
      scope: 'launcher',
      params: (raw) => {
        const {
          bin = false,
          cursor,
          limit,
        } = fields(raw, ['bin', 'cursor', 'limit']);
        if (typeof bin !== 'boolean') throw new Error('Invalid request');
        return { bin, cursor: cursorOf(cursor), limit: limitOf(limit) };
      },
      run: (_ctx, params): Promise<PadList> => pad.list(params),
    }),
    // The pages out of the bin that match what is typed, in parts.
    defineMethod({
      name: 'pad.search',
      scope: 'launcher',
      params: (raw) => {
        const { query, cursor, limit } = fields(raw, [
          'query',
          'cursor',
          'limit',
        ]);
        if (typeof query !== 'string' || query.length > MAX_PAD_QUERY) {
          throw new Error('Invalid request');
        }
        return { query, cursor: cursorOf(cursor), limit: limitOf(limit) };
      },
      run: (_ctx, { query, ...part }): Promise<PadList> =>
        pad.search(query, part),
    }),
    defineMethod({
      name: 'pad.get',
      scope: 'launcher',
      params: byId,
      run: (_ctx, { id }): Promise<PadPage> => pad.get(id),
    }),
    defineMethod({
      name: 'pad.create',
      scope: 'launcher',
      params: (raw) => {
        const { text = '', title } = fields(raw, ['text', 'title']);
        return { text: textOf(text), title: titleOf(title) };
      },
      run: (_ctx, input): Promise<PadPage> => pad.create(input),
    }),
    // Saves a page. With `updated`, only if it is as the caller last had
    // it, so that two windows never write over each other.
    defineMethod({
      name: 'pad.update',
      scope: 'launcher',
      params: (raw) => {
        const { id, text, title, updated } = fields(raw, [
          'id',
          'text',
          'title',
          'updated',
        ]);
        if (updated !== undefined && !Number.isSafeInteger(updated)) {
          throw new Error('Invalid request');
        }
        return {
          id: pageId(id),
          input: {
            text: textOf(text),
            title: titleOf(title),
            updated: updated as number | undefined,
          },
        };
      },
      run: (_ctx, { id, input }): Promise<PadSummary> => pad.update(id, input),
    }),
    defineMethod({
      name: 'pad.pin',
      scope: 'launcher',
      params: (raw) => {
        const { id, pinned } = fields(raw, ['id', 'pinned']);
        if (typeof pinned !== 'boolean') throw new Error('Invalid request');
        return { id: pageId(id), pinned };
      },
      run: (_ctx, { id, pinned }): Promise<PadSummary> => pad.pin(id, pinned),
    }),
    // Into the bin, and out of it.
    defineMethod({
      name: 'pad.remove',
      scope: 'launcher',
      params: byId,
      run: (_ctx, { id }): Promise<PadSummary> => pad.remove(id),
    }),
    defineMethod({
      name: 'pad.restore',
      scope: 'launcher',
      params: byId,
      run: (_ctx, { id }): Promise<PadSummary> => pad.restore(id),
    }),
    // For good, with its pictures: only a page in the bin. `folderNote`
    // says so where it couldn't be noted for the Offlane folder; it is
    // deleted all the same.
    defineMethod({
      name: 'pad.purge',
      scope: 'launcher',
      params: byId,
      run: async (_ctx, { id }): Promise<{ folderNote?: string }> => {
        const note = await pad.purge(id);
        return note ? { folderNote: note } : {};
      },
    }),
    defineMethod({
      name: 'pad.emptyBin',
      scope: 'launcher',
      params: (raw) => void fields(raw, []),
      run: async (): Promise<{ deleted: number; folderNote?: string }> => {
        const { deleted, note } = await pad.emptyBin();
        return note ? { deleted, folderNote: note } : { deleted };
      },
    }),
    // A picture for a page, sent in parts: this says its kind and size, and
    // answers the id the parts are sent to.
    defineMethod({
      name: 'pad.pictureStart',
      scope: 'launcher',
      params: (raw) => {
        const { page, type, size } = fields(raw, ['page', 'type', 'size']);
        if (
          typeof type !== 'string' ||
          type.length > 64 ||
          !Number.isSafeInteger(size) ||
          (size as number) < 1 ||
          (size as number) > MAX_PAD_PICTURE_BYTES * 2
        ) {
          throw new Error('Invalid request');
        }
        return { page: pageId(page), type, size: size as number };
      },
      run: async (ctx, picture): Promise<{ upload: string }> => ({
        upload: await pad.startPicture(ctx.owner, picture),
      }),
    }),
    defineMethod({
      name: 'pad.picturePart',
      scope: 'launcher',
      params: (raw) => {
        const { upload, data } = fields(raw, ['upload', 'data']);
        return { upload: randomId(upload), part: partOf(data) };
      },
      run: (ctx, { upload, part }): { received: number } => ({
        received: pad.addPicturePart(ctx.owner, upload, part),
      }),
    }),
    defineMethod({
      name: 'pad.pictureFinish',
      scope: 'launcher',
      params: (raw) => ({ upload: randomId(fields(raw, ['upload']).upload) }),
      run: (ctx, { upload }): Promise<{ id: string; ref: string }> =>
        pad.finishPicture(ctx.owner, upload),
    }),
    defineMethod({
      name: 'pad.pictureCancel',
      scope: 'launcher',
      params: (raw) => ({ upload: randomId(fields(raw, ['upload']).upload) }),
      run: (ctx, { upload }): void => pad.cancelPicture(ctx.owner, upload),
    }),
    // A picture's bytes, decrypted, after an answer that says its kind.
    defineMethod({
      name: 'pad.picture',
      scope: 'launcher',
      params: (raw) => ({ id: randomId(fields(raw, ['id']).id) }),
      run: async (ctx, { id }): Promise<PadPictureAnswer> => {
        if (!ctx.binary) throw new Error('This needs a binary answer.');
        const { type, bytes } = await pad.picture(id);
        ctx.binary(bytes);
        return { binary: true, type, size: bytes.length };
      },
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** Adds Pad's methods to `registry`. */
export function addPadMethods(registry: Registry, deps: PadMethodsDeps): void {
  for (const method of padMethods(deps)) registry.add(method);
}
