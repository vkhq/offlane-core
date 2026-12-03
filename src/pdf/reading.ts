// What a page may ask about the words in a PDF it has open: a page's text,
// a search, the bookmarks, the form fields and a page's links, and where a
// page has anything drawn. Everything the page sends is checked here; what
// comes back is the reader's answer, already checked by main against the
// shape it is asked for (see messages.ts).
//
// A search is asked of the reader in parts, so a long PDF never holds it
// for long and the pictures on screen are drawn in between. Each window has
// one search going for each PDF: a new one stops the last, as does closing
// the PDF.
//
// No Electron import: tests call it with a fake of the documents.
import { onConnection, type OwnerKey } from '../../shared/core/owner';
import {
  type FormField,
  type Hit,
  MAX_HITS,
  MAX_QUERY,
  type OutlineItem,
  type PageText,
  type SearchPart,
  inPageOrder,
} from '../../shared/pdf/text';
import type { Box } from '../../shared/pdf/jobs';
import type { PageLink } from '../../shared/pdf/links';
import type { MetadataFound } from '../../shared/pdf/metadata';
import { MAX_PDF_PAGES } from '../../shared/pdf/types';
import {
  type PageWeights,
  type WeightsPart,
  gatherWeights,
} from '../../shared/pdf/weights';
import { CANCELLED, PdfError, isPdfId } from './messages';
import type { PdfDocs } from './docs';

/** Words for a call whose values aren't ones the page could mean. */
const REFUSED = 'That can’t be read from this PDF.';

/** A page number from the page: whole, from 0, and one a PDF may have. */
const isPage = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value < MAX_PDF_PAGES;

/** How soon these answers are wanted: after the pictures on screen, which
 *  a person sees first, and before the rest. */
const NEAR = 1;
/** How soon sizes are wanted: after every picture asked for. */
const LAST = 2;

/** One search's place: the owner and the PDF it is in. A PDF's id never
 *  holds a space, so two places can't be mistaken for each other. */
const searchKey = (owner: OwnerKey, id: unknown) => `${owner} ${String(id)}`;

export class PdfReading {
  /** The search going for each window and PDF, so a new one stops it. */
  private searches = new Map<
    string,
    { owner: OwnerKey; controller: AbortController }
  >();

  constructor(private docs: Pick<PdfDocs, 'read'>) {}

  /** The bookmarks of the PDF `id`. */
  outline(owner: OwnerKey, id: unknown): Promise<OutlineItem[]> {
    if (!isPdfId(id)) return Promise.reject(new PdfError(REFUSED));
    return this.docs.read(
      owner,
      { do: 'outline', doc: id },
      { priority: NEAR },
    );
  }

  /** The words on page `page` of the PDF `id`, from 0. */
  text(owner: OwnerKey, id: unknown, page: unknown): Promise<PageText> {
    if (!isPdfId(id) || !isPage(page)) {
      return Promise.reject(new PdfError(REFUSED));
    }
    return this.docs.read(
      owner,
      { do: 'text', doc: id, page },
      { priority: NEAR },
    );
  }

  /** The links on page `page` of the PDF `id`, from 0. */
  links(owner: OwnerKey, id: unknown, page: unknown): Promise<PageLink[]> {
    if (!isPdfId(id) || !isPage(page)) {
      return Promise.reject(new PdfError(REFUSED));
    }
    return this.docs.read(
      owner,
      { do: 'links', doc: id, page },
      { priority: NEAR },
    );
  }

  /** Where page `page` of the PDF `id`, from 0, has anything drawn on
   *  it, in points as seen; null if nothing is. After the pictures on
   *  screen, as each page is drawn to find it. */
  ink(owner: OwnerKey, id: unknown, page: unknown): Promise<Box | null> {
    if (!isPdfId(id) || !isPage(page)) {
      return Promise.reject(new PdfError(REFUSED));
    }
    return this.docs.read(
      owner,
      { do: 'ink', doc: id, page },
      { priority: NEAR },
    );
  }

  /** The form fields of the PDF `id`. */
  fields(owner: OwnerKey, id: unknown): Promise<FormField[]> {
    if (!isPdfId(id)) return Promise.reject(new PdfError(REFUSED));
    return this.docs.read(owner, { do: 'fields', doc: id }, { priority: NEAR });
  }

  /**
   * Where `query` is in the PDF `id`, case and accents aside, in page order:
   * at most `MAX_HITS`, those nearest page `from` kept when there are more.
   * Fails as "Cancelled" when a newer search of the same PDF from the same
   * window takes its place.
   */
  async search(
    owner: OwnerKey,
    id: unknown,
    query: unknown,
    from: unknown = 0,
  ): Promise<Hit[]> {
    if (
      !isPdfId(id) ||
      typeof query !== 'string' ||
      query.length > MAX_QUERY ||
      !isPage(from)
    ) {
      throw new PdfError(REFUSED);
    }
    const key = searchKey(owner, id);
    this.searches.get(key)?.controller.abort();
    const controller = new AbortController();
    this.searches.set(key, { owner, controller });
    const { signal } = controller;
    try {
      const hits: Hit[] = [];
      if (!query.trim()) return hits;
      let skip: number | null = 0;
      while (skip !== null && hits.length < MAX_HITS) {
        const part: SearchPart = await this.docs.read(
          owner,
          { do: 'search', doc: id, query, from, skip },
          { priority: NEAR, signal },
        );
        if (signal.aborted) throw new PdfError(CANCELLED);
        hits.push(...part.hits.slice(0, MAX_HITS - hits.length));
        skip = part.next;
      }
      return inPageOrder(hits);
    } finally {
      if (this.searches.get(key)?.controller === controller) {
        this.searches.delete(key);
      }
    }
  }

  /**
   * What each page of the PDF `id` takes of its file, for saying how big a
   * part cut from it would be. Asked of the reader in parts, as a search
   * is, each after the pictures waiting, so pages on screen come first.
   */
  async weights(owner: OwnerKey, id: unknown): Promise<PageWeights> {
    if (!isPdfId(id)) throw new PdfError(REFUSED);
    const parts: WeightsPart[] = [];
    let from: number | null = 0;
    let count = 0;
    while (from !== null) {
      const part: WeightsPart = await this.docs.read(
        owner,
        { do: 'weights', doc: id, from },
        { priority: LAST },
      );
      // Every part is of the same PDF; one that says otherwise was of a
      // PDF opened again meanwhile, and the sizes would be mixed.
      if (parts.length > 0 && part.pages !== count) {
        throw new PdfError(REFUSED);
      }
      count = part.pages;
      parts.push(part);
      from = part.next;
    }
    return gatherWeights(parts, count);
  }

  /** What the PDF `id` says about itself beside its pages: its author,
   *  dates, attachments, comments and the rest. */
  metadata(owner: OwnerKey, id: unknown): Promise<MetadataFound> {
    if (!isPdfId(id)) return Promise.reject(new PdfError(REFUSED));
    return this.docs.read(
      owner,
      { do: 'metadata', doc: id },
      { priority: NEAR },
    );
  }

  /** Stops the search the window `owner` has going in the PDF `id`, if
   *  any: the PDF is being closed. */
  stop(owner: OwnerKey, id: unknown) {
    const key = searchKey(owner, id);
    this.searches.get(key)?.controller.abort();
    this.searches.delete(key);
  }

  /** Stops every search the window `owner` has going: its page went. */
  stopAll(owner: OwnerKey) {
    this.stopWhere((held) => held === owner);
  }

  /** Stops every search any page on `connection` has going: it closed. */
  forgetConnection(connection: string) {
    this.stopWhere((held) => onConnection(held, connection));
  }

  private stopWhere(owned: (owner: OwnerKey) => boolean) {
    for (const [key, search] of this.searches) {
      if (!owned(search.owner)) continue;
      search.controller.abort();
      this.searches.delete(key);
    }
  }
}
