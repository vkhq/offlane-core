// Open PDFs as methods: opening, unlocking and reading them, their pages'
// pictures, how making one smaller would come out, and pages taken out as a
// PDF of their own. Each needs `pdf.docs`, which only Offlane's own app may
// hold, and each answers only for the PDFs its caller opened: a PDF belongs
// to the owner it was opened by, and any other owner, even on the same page
// number of another connection, is told it isn't open.
//
// Where a PDF's file is (to show it in the Finder, or to drag or copy pages
// taken out) needs `files.tokens` as well, so that a path is only ever
// given to the app, which never passes it on to a page.
//
// A password comes in only to unlock a PDF or to get a ticket for a run
// (see pdf/secrets.ts); it is never said back, in an answer or an error.
//
// What a caller sends is checked here for its shape, and again where it is
// used, exactly as before (docs.ts, reading.ts, looks.ts, out.ts). This
// file imports no Electron, so the core can carry it as it is.
import { onConnection, type OwnerKey } from '../../shared/core/owner';
import { isPassword } from '../../shared/pdf/jobs';
import { webAddress } from '../../shared/pdf/links';
import { readLookUrl, appLookBase } from '../../shared/pdf/looks';
import {
  type PagePicture as AskedPicture,
  pageUrl,
  readPageUrl,
} from '../../shared/pdf/pageUrl';
import type { PdfOpened } from '../../shared/pdf/types';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { PdfDocs } from '../pdf/docs';
import type { PdfLooks } from '../pdf/looks';
import { PdfError, isPdfId } from '../pdf/messages';
import type { PdfOut } from '../pdf/out';
import type { PdfPictures } from '../pdf/pictures';
import { PdfReading } from '../pdf/reading';
import type { PdfSecrets } from '../pdf/secrets';

/** Said of a password that can't be one: too long, or not text. */
export const NOT_A_PASSWORD =
  'That password is too long. Passwords can be up to 127 bytes.';
/** Said when a ticket is asked for with nothing to stand for. */
export const NO_PASSWORD = 'Type a password first.';
/** Said of a PDF the caller names that it doesn't have open. */
export const NOT_OPEN = 'That PDF isn’t open any more.';
/** Said when a PDF named for its password isn't open, or has none. */
export const NO_KEPT_PASSWORD =
  'This PDF wasn’t opened with a password. Open it again.';
/** Said when a link the caller names isn't one on that page that may be
 *  opened. */
export const NO_LINK = 'That link can’t be opened.';
/** Said of pages taken out that the caller can't have: never made, made
 *  for another window, or let go of. */
export const NOT_MADE = 'Those pages aren’t ready any more.';
/** Said of a picture compared that the caller can't have. */
export const NO_LOOK = 'That picture isn’t there any more.';

/** The fewest milliseconds between two links opened from one window. */
export const OPEN_EVERY = 1000;
/** Past the most links a page is told of, no link is looked for. */
const MAX_LINKS_ASKED = 10_000;
/** The most files one run's ticket can name: as many as a run may take. */
export const MAX_RUN_FILES = 1000;

export type PdfMethodsDeps = {
  docs: PdfDocs;
  secrets: Pick<
    PdfSecrets,
    | 'ticket'
    | 'ticketForFiles'
    | 'forDoc'
    | 'pace'
    | 'dropOwner'
    | 'forgetConnection'
  >;
  /** How making a PDF smaller would come out. */
  looks?: Pick<
    PdfLooks,
    'estimate' | 'compare' | 'picture' | 'dropOwner' | 'forgetConnection'
  >;
  /** Pages taken out as a PDF of their own. */
  out?: Pick<
    PdfOut,
    'make' | 'file' | 'discard' | 'dropOwner' | 'forgetConnection'
  >;
  /** Pictures of open PDFs' pages. */
  pictures?: Pick<PdfPictures, 'picture'>;
  /** The Mac's region and language, as it writes dates. */
  locale?: () => string;
  /** The time now, in milliseconds; tests give their own. */
  now?: () => number;
};

/** What the methods hold for each owner, and how it is let go of. */
export interface PdfMethods {
  /** Lets go of everything `owner` had open: PDFs, passwords, tickets not
   *  yet claimed, searches and work under way. Its page went. */
  dropOwner(owner: OwnerKey): void;
  /** The same for every owner on `connection`: it closed. */
  forgetConnection(connection: string): void;
}

/**
 * A check of params that are an object holding at most `names`, each given
 * on as it came, to be checked where it is used. Anything else, or any
 * other field, is refused, so a caller can't hide data in a call.
 */
function fields(...names: string[]) {
  return (raw: unknown): Readonly<Record<string, unknown>> => {
    const given = raw ?? {};
    const proto =
      typeof given === 'object' ? Object.getPrototypeOf(given) : undefined;
    if (proto !== Object.prototype && proto !== null) {
      throw new Error('Invalid request');
    }
    const object = given as Record<string, unknown>;
    for (const key of Object.keys(object)) {
      if (!names.includes(key)) throw new Error('Invalid request');
    }
    const picked: Record<string, unknown> = {};
    for (const name of names) picked[name] = object[name];
    return picked;
  };
}

const none = fields();

/** A method as the registry holds it, whatever its params and result. */
const loose = (method: object) => method as unknown as Method<unknown, unknown>;

/**
 * A page's picture as asked for, if `raw` names one exactly as a picture's
 * URL would: an id, a page, a width from the list, a version and how soon
 * it is wanted. Read back through the URL, so the two ways of asking are
 * held to the same rules, and built afresh.
 */
export function askedPicture(raw: unknown): AskedPicture {
  const { id, page, width, version, priority } = fields(
    'id',
    'page',
    'width',
    'version',
    'priority',
  )(raw);
  if (
    typeof id !== 'string' ||
    typeof page !== 'number' ||
    typeof width !== 'number' ||
    typeof version !== 'number' ||
    typeof priority !== 'string'
  ) {
    throw new Error('Invalid picture');
  }
  const asked = readPageUrl(
    pageUrl({ id, page, width, version, priority } as AskedPicture),
  );
  if (!asked) throw new Error('Invalid picture');
  return asked;
}

/** A picture compared, as asked for: its ticket and which side. */
export function askedLook(raw: unknown) {
  const { ticket, side } = fields('ticket', 'side')(raw);
  const asked =
    typeof ticket === 'string' && typeof side === 'string'
      ? readLookUrl(`${appLookBase}${ticket}/${side}.png`)
      : null;
  if (!asked) throw new Error('Invalid picture');
  return asked;
}

/** Adds the PDF methods to `registry`. */
export function addPdfMethods(
  registry: Registry,
  deps: PdfMethodsDeps,
): PdfMethods {
  const { docs, secrets } = deps;
  const reading = new PdfReading(docs);
  const now = deps.now ?? Date.now;
  const lastOpened = new Map<OwnerKey, number>();

  const methods = [
    defineMethod({
      name: 'pdf.open',
      scope: 'pdf.docs',
      params: fields('token'),
      run: (ctx, { token }): Promise<PdfOpened> => docs.open(ctx.owner, token),
    }),
    defineMethod({
      name: 'pdf.close',
      scope: 'pdf.docs',
      params: fields('id'),
      run: (ctx, { id }) => {
        reading.stop(ctx.owner, id);
        docs.close(ctx.owner, id);
        return null;
      },
    }),
    defineMethod({
      name: 'pdf.unlock',
      scope: 'pdf.docs',
      params: fields('id', 'password'),
      run: async (ctx, { id, password }): Promise<PdfOpened> => {
        if (!isPassword(password)) throw new PdfError(NOT_A_PASSWORD);
        if (!isPdfId(id)) throw new PdfError(NOT_OPEN);
        // One try at a time, and not too often: guessing stays slow.
        // Whether the id is this caller's is checked after waiting, so
        // even a wrong id can't be tried quickly.
        await secrets.pace(ctx.owner);
        return docs.unlock(ctx.owner, id, password);
      },
    }),
    defineMethod({
      name: 'pdf.setSecret',
      scope: 'pdf.docs',
      params: fields('id', 'password'),
      run: (ctx, { id, password }): string => {
        if (!isPassword(password)) throw new PdfError(NOT_A_PASSWORD);
        if (id === null) {
          if (password === '') throw new PdfError(NO_PASSWORD);
          return secrets.ticket(ctx.owner, password);
        }
        if (!isPdfId(id) || !docs.find(ctx.owner, id)) {
          throw new PdfError(NOT_OPEN);
        }
        if (password !== '') return secrets.ticket(ctx.owner, password);
        const kept = secrets.forDoc(ctx.owner, id);
        if (kept === null) throw new PdfError(NO_KEPT_PASSWORD);
        return secrets.ticket(ctx.owner, kept);
      },
    }),
    // A run from a PDF screen names the passwords of all its files, in its
    // order, with one ticket: each open PDF's own, or none for one that
    // needed none. The caller names its PDFs by id; their paths stay here.
    defineMethod({
      name: 'pdf.setSecrets',
      scope: 'pdf.docs',
      params: fields('ids'),
      run: (ctx, { ids }): string => {
        if (
          !Array.isArray(ids) ||
          ids.length === 0 ||
          ids.length > MAX_RUN_FILES ||
          !ids.every(isPdfId)
        ) {
          throw new PdfError(NOT_OPEN);
        }
        const files = ids.map((id) => {
          const found = docs.find(ctx.owner, id);
          if (!found || found.locked) throw new PdfError(NOT_OPEN);
          return {
            path: found.path,
            password: secrets.forDoc(ctx.owner, id) ?? '',
          };
        });
        return secrets.ticketForFiles(ctx.owner, files);
      },
    }),

    // The words in a PDF: a page's text, a search, bookmarks and fields.
    defineMethod({
      name: 'pdf.outline',
      scope: 'pdf.docs',
      params: fields('id'),
      run: (ctx, { id }) => reading.outline(ctx.owner, id),
    }),
    defineMethod({
      name: 'pdf.text',
      scope: 'pdf.docs',
      params: fields('id', 'at'),
      run: (ctx, { id, at }) => reading.text(ctx.owner, id, at),
    }),
    defineMethod({
      name: 'pdf.search',
      scope: 'pdf.docs',
      params: fields('id', 'query', 'from'),
      run: (ctx, { id, query, from }) =>
        reading.search(ctx.owner, id, query, from),
    }),
    defineMethod({
      name: 'pdf.fields',
      scope: 'pdf.docs',
      params: fields('id'),
      run: (ctx, { id }) => reading.fields(ctx.owner, id),
    }),

    // A page's links, and the address of one that goes out of the PDF, to
    // be opened. The caller names the link by its PDF, page and place in
    // that page's list, never by its address: the links are read again and
    // only what the PDF itself says is given, if it is still a web or email
    // address. Not more often than once a second for each window, so a
    // page gone wrong can't open one after another: sooner, there is none.
    defineMethod({
      name: 'pdf.links',
      scope: 'pdf.docs',
      params: fields('id', 'at'),
      run: (ctx, { id, at }) => reading.links(ctx.owner, id, at),
    }),
    defineMethod({
      name: 'pdf.linkToOpen',
      scope: 'pdf.docs',
      params: fields('id', 'at', 'index'),
      run: async (ctx, { id, at, index }): Promise<string | null> => {
        if (
          typeof index !== 'number' ||
          !Number.isInteger(index) ||
          index < 0 ||
          index >= MAX_LINKS_ASKED
        ) {
          throw new PdfError(NO_LINK);
        }
        const links = await reading.links(ctx.owner, id, at);
        const link = links[index];
        const address = link?.kind === 'web' ? webAddress(link.address) : null;
        if (!address) throw new PdfError(NO_LINK);
        const time = now();
        const last = lastOpened.get(ctx.owner);
        if (last !== undefined && time - last < OPEN_EVERY) return null;
        lastOpened.set(ctx.owner, time);
        return address;
      },
    }),

    // Where a page has anything drawn, so its white margins can be trimmed.
    defineMethod({
      name: 'pdf.ink',
      scope: 'pdf.docs',
      params: fields('id', 'at'),
      run: (ctx, { id, at }) => reading.ink(ctx.owner, id, at),
    }),
    // What each page takes of its file, so a part's size can be told
    // before it is saved.
    defineMethod({
      name: 'pdf.weights',
      scope: 'pdf.docs',
      params: fields('id'),
      run: (ctx, { id }) => reading.weights(ctx.owner, id),
    }),
    // What a PDF says about itself beside its pages, shown before any of
    // it is removed.
    defineMethod({
      name: 'pdf.metadata',
      scope: 'pdf.docs',
      params: fields('id'),
      run: (ctx, { id }) => reading.metadata(ctx.owner, id),
    }),

    // Around a PDF screen's document: whether its file changed since it was
    // opened, and opening it again.
    defineMethod({
      name: 'pdf.onDisk',
      scope: 'pdf.docs',
      params: fields('id'),
      run: (ctx, { id }) => {
        const found = docs.onDisk(ctx.owner, id);
        if (found === null) throw new PdfError(NOT_OPEN);
        return found;
      },
    }),
    defineMethod({
      name: 'pdf.reload',
      scope: 'pdf.docs',
      params: fields('id'),
      run: (ctx, { id }): Promise<PdfOpened> => {
        reading.stop(ctx.owner, id);
        return docs.reload(ctx.owner, id);
      },
    }),
    // Where an open PDF's file is, for the app to show it in the Finder.
    defineMethod({
      name: 'pdf.filePath',
      scope: 'files.tokens',
      params: fields('id'),
      run: (ctx, { id }): string => {
        const found = docs.find(ctx.owner, id);
        if (!found) throw new PdfError(NOT_OPEN);
        return found.path;
      },
    }),

    // How the Mac writes dates, which a page can't learn for itself: its
    // own language may be another. Only a plain tag is said.
    defineMethod({
      name: 'pdf.locale',
      scope: 'pdf.docs',
      params: none,
      run: (): string => {
        const locale = deps.locale?.() ?? '';
        return /^[A-Za-z0-9_-]{1,64}$/.test(locale) ? locale : '';
      },
    }),
  ].map(loose);

  // A page's picture, sent as binary after an answer that says what it is.
  const { pictures } = deps;
  if (pictures) {
    methods.push(
      loose(
        defineMethod({
          name: 'pdf.picture',
          scope: 'pdf.docs',
          params: askedPicture,
          run: async (ctx, asked) => {
            if (!ctx.binary) throw new Error('This needs a binary answer.');
            const picture = await pictures.picture(
              ctx.owner,
              asked,
              ctx.signal,
            );
            ctx.binary(picture.bytes);
            return {
              binary: true as const,
              type: picture.type,
              width: picture.width,
              size: picture.bytes.byteLength,
            };
          },
        }),
      ),
    );
  }

  // How making a PDF smaller would come out, before it is made: only for
  // the caller's own open PDFs, checked in looks.ts.
  const { looks } = deps;
  if (looks) {
    methods.push(
      ...[
        defineMethod({
          name: 'pdf.estimate',
          scope: 'pdf.docs',
          params: fields('id'),
          run: (ctx, { id }) => looks.estimate(ctx.owner, id),
        }),
        defineMethod({
          name: 'pdf.compare',
          scope: 'pdf.docs',
          params: fields('id', 'at', 'preset', 'width'),
          run: (ctx, { id, at, preset, width }) =>
            looks.compare(ctx.owner, id, at, preset, width),
        }),
        defineMethod({
          name: 'pdf.lookPicture',
          scope: 'pdf.docs',
          params: askedLook,
          run: (ctx, { ticket, side }) => {
            if (!ctx.binary) throw new Error('This needs a binary answer.');
            const bytes = looks.picture(ctx.owner, ticket, side);
            if (!bytes) throw new PdfError(NO_LOOK);
            ctx.binary(bytes);
            return {
              binary: true as const,
              type: 'image/png' as const,
              size: bytes.byteLength,
            };
          },
        }),
      ].map(loose),
    );
  }

  // Pages taken out as a PDF of their own: made here, from the caller's own
  // open PDFs (checked in out.ts), then asked for by the app, which drags
  // or copies the file, and lets go of it if nothing will read it.
  const { out } = deps;
  if (out) {
    methods.push(
      ...[
        defineMethod({
          name: 'pdf.makePages',
          scope: 'pdf.docs',
          params: fields('pages'),
          run: async (ctx, { pages }) => ({
            made: await out.make(ctx.owner, pages),
          }),
        }),
        defineMethod({
          name: 'pdf.madeFile',
          scope: 'files.tokens',
          params: fields('made'),
          run: (ctx, { made }): string => {
            const file = out.file(ctx.owner, made);
            if (file === null) throw new PdfError(NOT_MADE);
            return file;
          },
        }),
        defineMethod({
          name: 'pdf.discardMade',
          scope: 'pdf.docs',
          params: fields('made'),
          run: async (ctx, { made }) => {
            await out.discard(ctx.owner, made);
            return null;
          },
        }),
      ].map(loose),
    );
  }

  for (const method of methods) registry.add(method);

  function dropWhere(owned: (owner: OwnerKey) => boolean) {
    for (const owner of lastOpened.keys()) {
      if (owned(owner)) lastOpened.delete(owner);
    }
  }

  return {
    dropOwner(owner) {
      reading.stopAll(owner);
      dropWhere((held) => held === owner);
      deps.looks?.dropOwner(owner);
      deps.out?.dropOwner(owner);
      docs.closeAll(owner);
      secrets.dropOwner(owner);
    },
    forgetConnection(connection) {
      reading.forgetConnection(connection);
      dropWhere((held) => onConnection(held, connection));
      deps.looks?.forgetConnection(connection);
      deps.out?.forgetConnection(connection);
      docs.forgetConnection(connection);
      secrets.forgetConnection(connection);
    },
  };
}
