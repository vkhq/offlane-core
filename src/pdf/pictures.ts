// Pictures of the pages of open PDFs, served to the main window's page over
// pdf://. The page asks for a URL that names the PDF by its id, the page, a
// width from the fixed list, the PDF's version and how soon it is wanted;
// main reads it back exactly as it was made (see shared/pdf/pageUrl.ts),
// and draws nothing for anything else.
//
// A picture is drawn only for a PDF the asking window has open, at the
// version it has open: an id from another window, a page past the end, a
// width not in the list or a version that has gone are all "not found",
// alike, so a hostile page learns nothing by trying. A locked PDF has no
// pictures until it is unlocked.
//
// Drawing is the reader's, one at a time, those on screen first, then
// those near it, then the rest. A request that goes away before its picture
// is drawn is dropped from the reader's queue, or the reader is told to
// stop it. The same picture asked for twice at once is drawn once.
//
// Pictures are kept in memory, up to 64 MB, those used least lately going
// first, so scrolling back is instant. Nothing is written to disk, and a
// PDF's pictures go as soon as it is closed or opened again as a new
// version. Every answer says it is not to be stored, and is never to be
// read as anything but the picture it says it is.
//
// No Electron import: the app passes in its documents and reader, and turns
// the request it is given into a `Response` here, which Electron serves.
import type { OwnerKey } from '../../shared/core/owner';
import {
  type PagePicture as AskedPicture,
  readPageUrl,
} from '../../shared/pdf/pageUrl';
import type { PdfId } from '../../shared/pdf/types';
import type { OpenDoc } from './docs';
import {
  CANCELLED,
  PAGE_NOT_DRAWN,
  PdfError,
  type PagePicture,
  type Priority,
  priorityOf,
} from './messages';
import type { PdfReader } from './reader';

/** Said when a picture is asked for that the caller can't have: of a PDF
 *  it doesn't have open, at another version, or of a page past its end. */
export const NO_PICTURE = 'That page isn’t open any more.';

/** How much picture data is kept, in bytes. */
export const PICTURE_CACHE_BYTES = 64 * 1024 * 1024;

/** The most pictures that may be waiting to be drawn at once; past this,
 *  more are turned away until some are done. A screen shows far fewer. */
export const MAX_WAITING_PICTURES = 2_000;

/** What a request for a picture is, as far as it is used here. */
export interface PictureRequest {
  url: string;
  method?: string;
  /** Aborts when the page no longer wants the picture. */
  signal?: AbortSignal;
}

export type PicturesDeps = {
  /** The open PDFs, by window. */
  docs: () => { find(owner: OwnerKey, id: unknown): OpenDoc | null };
  /** The reader that draws them. */
  reader: () => Pick<PdfReader, 'ask'>;
  /** How much to keep, in bytes; tests pass less. */
  cacheBytes?: number;
  /** How many may wait to be drawn; tests pass fewer. */
  maxWaiting?: number;
};

/** One picture being drawn, and how many requests are waiting for it. */
interface Drawing {
  id: PdfId;
  waiting: number;
  stop: AbortController;
  picture: Promise<PagePicture>;
}

/** Headers every answer has: never stored, never read as anything else. */
const always = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
} as const;

/** An answer with no picture. */
export function noPicture(status: 404 | 405 | 500 | 503): Response {
  return new Response(null, { status, headers: always });
}

/** The key a picture is kept and shared by: everything that makes it what
 *  it is, and nothing that doesn't. */
export const pictureKey = (picture: AskedPicture) =>
  `${picture.id}/${picture.page}/${picture.width}/${picture.version}`;

/**
 * Pictures kept in memory, those used least lately first, at most `limit`
 * bytes in all. One bigger than the limit is never kept.
 */
export class PictureCache {
  private kept = new Map<string, { id: PdfId; picture: PagePicture }>();
  private total = 0;

  constructor(private limit: number) {}

  /** How many pictures are kept, and how many bytes they are. */
  get size() {
    return { count: this.kept.size, bytes: this.total };
  }

  get(key: string): PagePicture | null {
    const found = this.kept.get(key);
    if (!found) return null;
    // Used now: to the end, the last to go.
    this.kept.delete(key);
    this.kept.set(key, found);
    return found.picture;
  }

  put(key: string, id: PdfId, picture: PagePicture) {
    this.remove(key);
    const bytes = picture.bytes.length;
    if (bytes > this.limit) return;
    this.kept.set(key, { id, picture });
    this.total += bytes;
    for (const [oldest] of this.kept) {
      if (this.total <= this.limit) break;
      this.remove(oldest);
    }
  }

  /** Drops every picture of the PDF `id`. */
  forget(id: PdfId) {
    for (const [key, found] of this.kept) if (found.id === id) this.remove(key);
  }

  clear() {
    this.kept.clear();
    this.total = 0;
  }

  private remove(key: string) {
    const found = this.kept.get(key);
    if (!found) return;
    this.kept.delete(key);
    this.total -= found.picture.bytes.length;
  }
}

/** The status for a picture the reader couldn't give: a page that can't be
 *  drawn won't be the next time either; anything else, such as the reader
 *  crashing or being busy, may. */
export const statusOf = (error: unknown): 500 | 503 =>
  error instanceof PdfError && error.message === PAGE_NOT_DRAWN ? 500 : 503;

export class PdfPictures {
  private cache: PictureCache;
  private drawing = new Map<string, Drawing>();

  constructor(private deps: PicturesDeps) {
    this.cache = new PictureCache(deps.cacheBytes ?? PICTURE_CACHE_BYTES);
  }

  /** How many pictures are kept, and how many are being drawn, for tests. */
  get counts() {
    return { ...this.cache.size, drawing: this.drawing.size };
  }

  /**
   * Answers a request for a page's picture from the window whose page is
   * `owner` (null if no window may have pictures now).
   */
  async serve(
    request: PictureRequest,
    owner: OwnerKey | null,
  ): Promise<Response> {
    if (request.method !== undefined && request.method !== 'GET')
      return noPicture(405);
    const asked = readPageUrl(request.url);
    if (!asked || owner === null) return noPicture(404);
    const found = await this.find(owner, asked, request.signal);
    return 'bytes' in found ? answer(found) : noPicture(found.status);
  }

  /**
   * The picture `asked` names, for the caller `owner`, as a method gives
   * it. Anything that isn't one of that caller's open PDFs, at the version
   * asked for, with that page, is refused in the same words.
   */
  async picture(
    owner: OwnerKey,
    asked: AskedPicture,
    signal?: AbortSignal,
  ): Promise<PagePicture> {
    const found = await this.find(owner, asked, signal);
    if ('bytes' in found) return found;
    if (found.status === 404) throw new PdfError(NO_PICTURE);
    throw found.error instanceof PdfError
      ? found.error
      : new PdfError(CANCELLED);
  }

  /** The picture `asked`, or the status that says why there is none and
   *  what stopped it. */
  private async find(
    owner: OwnerKey,
    asked: AskedPicture,
    signal: AbortSignal | undefined,
  ): Promise<PagePicture | { status: 404 | 500 | 503; error?: unknown }> {
    if (!this.current(owner, asked)) return { status: 404 };
    if (signal?.aborted) return { status: 503 };

    const key = pictureKey(asked);
    const kept = this.cache.get(key);
    if (kept) return kept;

    let picture: PagePicture;
    try {
      picture = await this.draw(key, asked, priorityOf(asked.priority), signal);
    } catch (error) {
      // Stopped because the PDF went: not found, as it would be now.
      if (!this.current(owner, asked)) return { status: 404 };
      return { status: statusOf(error), error };
    }
    // Closed, or opened again as a new version, while it was drawn: the
    // picture is of something the page no longer has.
    if (!this.current(owner, asked)) return { status: 404 };
    return picture;
  }

  /** Drops every picture of the PDF `id`, and stops drawing any: it was
   *  closed, or opened again as a new version. */
  forget(id: PdfId) {
    this.cache.forget(id);
    for (const [key, drawing] of this.drawing) {
      if (drawing.id !== id) continue;
      this.drawing.delete(key);
      drawing.stop.abort();
    }
  }

  /** The open PDF `asked` names, if `owner` has it open, ready, at the
   *  version asked for, with that page. */
  private current(owner: OwnerKey, asked: AskedPicture): OpenDoc | null {
    const doc = this.deps.docs().find(owner, asked.id);
    if (
      !doc ||
      doc.locked ||
      doc.version !== asked.version ||
      asked.page >= doc.pages
    ) {
      return null;
    }
    return doc;
  }

  /**
   * The picture `asked`, drawn by the reader, or the one already being
   * drawn at the same priority. The reader is told to stop only once no
   * request is waiting for it.
   */
  private draw(
    key: string,
    asked: AskedPicture,
    priority: Priority,
    signal: AbortSignal | undefined,
  ): Promise<PagePicture> {
    // Shared only at the same priority, so a picture wanted now never
    // waits behind the same one asked for when it was off screen.
    const shared = `${key}/${priority}`;
    let drawing = this.drawing.get(shared);
    if (!drawing) {
      if (this.drawing.size >= (this.deps.maxWaiting ?? MAX_WAITING_PICTURES))
        return Promise.reject(new PdfError('Too many pictures asked for.'));
      const stop = new AbortController();
      const made: Drawing = {
        id: asked.id,
        waiting: 0,
        stop,
        picture: Promise.resolve().then(() =>
          this.deps.reader().ask(
            {
              do: 'picture',
              doc: asked.id,
              page: asked.page,
              width: asked.width,
            },
            { priority, signal: stop.signal },
          ),
        ),
      };
      drawing = made;
      this.drawing.set(shared, made);
      made.picture.then(
        (picture) => {
          if (this.drawing.get(shared) !== made) return;
          this.drawing.delete(shared);
          this.cache.put(key, asked.id, picture);
        },
        () => {
          if (this.drawing.get(shared) === made) this.drawing.delete(shared);
        },
      );
    }
    const current = drawing;
    current.waiting += 1;
    return new Promise<PagePicture>((resolve, reject) => {
      let settled = false;
      const leave = () => {
        if (settled) return;
        settled = true;
        current.waiting -= 1;
        if (current.waiting === 0 && this.drawing.get(shared) === current) {
          this.drawing.delete(shared);
          current.stop.abort();
        }
        reject(new PdfError(CANCELLED));
      };
      signal?.addEventListener('abort', leave, { once: true });
      current.picture.then(
        (picture) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', leave);
          resolve(picture);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', leave);
          reject(error instanceof Error ? error : new PdfError(CANCELLED));
        },
      );
    });
  }
}

/** A picture as an answer to the page. */
function answer(picture: PagePicture): Response {
  return new Response(picture.bytes as Uint8Array<ArrayBuffer>, {
    status: 200,
    headers: {
      ...always,
      'Content-Type': picture.type,
      'Content-Length': String(picture.bytes.length),
    },
  });
}
