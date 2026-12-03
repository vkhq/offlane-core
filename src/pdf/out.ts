// Pages taken out of a PDF screen as a PDF of their own: dragged out of the
// window, or copied to be pasted in the Finder, Mail or another tab. Electron
// can't promise a file and make it once it is dropped, so the file is made
// first, in a folder of its own under the system's temporary folder, and
// only then dragged or copied. So that it is quick, at most OUT_MAX_PAGES
// pages and OUT_MAX_BYTES bytes are taken out; more is refused with words
// that say so.
//
// The page names its pages by the ids of its own open PDFs, never by a
// path; a PDF it doesn't have open, or a page it doesn't have, is refused.
// The file is made by a job worker like any save, with the passwords main
// holds for those PDFs beside the job, and checked before it is used. The
// person's own files are only read.
//
// A file taken out has to stay a while after: a drop or a paste may still
// read it. Files are kept a day, as pasted pictures are, and the oldest go
// whenever more are taken out and as the app starts. One window takes out
// one thing at a time: asking again stops what was being made.
//
// No Electron import: the app passes in its documents, passwords, job
// runner, and how a file is dragged and copied; tests pass fakes.
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { onConnection, type OwnerKey } from '../../shared/core/owner';
import { cleanName } from '../../shared/pdf/names';
import {
  OUT_MAX_BYTES,
  OUT_MAX_PAGES,
  type OutPage,
  type PagesOut,
  TOO_BIG_OUT,
  TOO_MANY_OUT,
  outName,
} from '../../shared/pdf/out';
import { MAX_SIDE, MIN_SIDE, planOf } from '../../shared/pdf/plan';
import type { PdfId, Turn } from '../../shared/pdf/types';
import type { OpenDoc } from './docs';
import { CANCELLED, PdfError, isPdfId } from './messages';
import type { PdfJobRunner } from './pool';

/** Said of a PDF the page names that it doesn't have open, or of a page
 *  that PDF doesn't have. */
export const OUT_NOT_OPEN = 'Those pages aren’t open any more.';
/** Said of what can't be a list of pages, or of a way out that isn't one. */
export const OUT_REFUSED = 'Offlane can’t take those pages out.';
/** Said when the job made something other than one file. */
const CONFUSED = 'Something went wrong while making the PDF.';

/** How long a file taken out is kept: a day, as pasted pictures are. */
export const OUT_KEPT_MS = 24 * 60 * 60 * 1000;

const TURNS: readonly unknown[] = [0, 90, 180, 270];

export type OutDeps = {
  docs: () => { find(owner: OwnerKey, id: unknown): OpenDoc | null };
  /** The password the window `owner` opened `id` with, if any. */
  passwordOf: (owner: OwnerKey, id: PdfId) => string | null;
  jobs: () => PdfJobRunner;
  /** The folder files taken out are kept in, each in a folder of its own. */
  dir: string;
  /** Drags `file` out of the window `owner`, if a button is still held;
   *  whether it did. */
  drag: (owner: OwnerKey, file: string) => Promise<boolean>;
  /** Puts `file` on the clipboard, as the Finder copies a file. */
  copy: (file: string) => Promise<void>;
  /** The time now, in milliseconds; tests give their own. */
  now?: () => number;
};

const isSide = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= MIN_SIDE &&
  value <= MAX_SIDE;

/**
 * The pages a page asked for, if `raw` is a list of them: from one to
 * OUT_MAX_PAGES, each from a PDF named by an id or blank with a sensible
 * size. Built afresh, so nothing else that came with it goes further.
 * 'too-many' for a longer list; null for anything else.
 */
export function readOutPages(raw: unknown): OutPage[] | 'too-many' | null {
  try {
    if (!Array.isArray(raw) || raw.length === 0) return null;
    if (raw.length > OUT_MAX_PAGES) return 'too-many';
    const pages: OutPage[] = [];
    for (const item of raw as unknown[]) {
      if (typeof item !== 'object' || item === null) return null;
      const { doc, page, turn, size } = item as Record<string, unknown>;
      if (!TURNS.includes(turn)) return null;
      if (doc === null) {
        if (!Array.isArray(size) || size.length !== 2) return null;
        const [width, height] = size as unknown[];
        if (!isSide(width) || !isSide(height)) return null;
        pages.push({
          doc: null,
          page: 0,
          turn: turn as Turn,
          size: [width, height],
        });
        continue;
      }
      if (!isPdfId(doc)) return null;
      if (typeof page !== 'number' || !Number.isInteger(page) || page < 0) {
        return null;
      }
      // A page's size is the PDF's own; only a blank page's is used.
      pages.push({ doc, page, turn: turn as Turn, size: [MIN_SIDE, MIN_SIDE] });
    }
    return pages;
  } catch {
    // A getter or proxy that throws is as wrong as any other bad shape.
    return null;
  }
}

/** A PDF's name without its folder or ".pdf". */
const stemOf = (file: string) => path.basename(file).replace(/\.pdf$/i, '');

export class PdfOut {
  private making = new Map<OwnerKey, AbortController>();

  constructor(private deps: OutDeps) {}

  /** How many windows are making a file now, for tests. */
  get busy() {
    return this.making.size;
  }

  /**
   * Makes a PDF of `pages` from the window `owner`'s open PDFs, and drags
   * it out of that window or copies it, as `how` says. What that window
   * was still making is stopped first.
   */
  async out(owner: OwnerKey, raw: unknown, how: unknown): Promise<PagesOut> {
    if (how !== 'drag' && how !== 'copy') throw new PdfError(OUT_REFUSED);
    const pages = readOutPages(raw);
    if (pages === 'too-many') throw new PdfError(TOO_MANY_OUT);
    if (!pages) throw new PdfError(OUT_REFUSED);

    // Each PDF the pages come from, once, in the order first used.
    const docs = this.deps.docs();
    const used = new Map<PdfId, OpenDoc>();
    for (const page of pages) {
      if (page.doc === null) continue;
      const doc = used.get(page.doc) ?? docs.find(owner, page.doc);
      if (!doc || doc.locked || page.page >= doc.pages) {
        throw new PdfError(OUT_NOT_OPEN);
      }
      used.set(page.doc, doc);
    }
    const ids = [...used.keys()];
    // Blank pages alone have nothing to take out, and a job reads a PDF.
    if (ids.length === 0) throw new PdfError(OUT_REFUSED);
    const stem = stemOf(used.get(ids[0])!.path);
    const name = cleanName(outName(stem, pages), 'Pages');
    const plan = planOf(
      {
        pages: pages.map((page, index) => ({ ...page, key: String(index) })),
        cuts: [],
      },
      ids,
      [name],
    );
    if (!plan) throw new PdfError(OUT_REFUSED);
    const passwords = ids.map((id) => this.deps.passwordOf(owner, id) ?? '');

    this.making.get(owner)?.abort();
    const stop = new AbortController();
    this.making.set(owner, stop);
    await this.sweep();
    const folder = path.join(this.deps.dir, randomUUID());
    try {
      // The person's only: the pages may be of anything.
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const result = await this.deps.jobs().run(
        {
          kind: 'pages',
          inputs: ids.map((id) => used.get(id)!.path),
          plan,
          keep: { outline: true, perFile: false, fields: true },
        },
        {
          dir: folder,
          signal: stop.signal,
          ...(passwords.some(Boolean) && { secrets: { open: passwords } }),
        },
      );
      if (stop.signal.aborted) throw new PdfError(CANCELLED);
      const [file] = result.files;
      if (
        result.files.length !== 1 ||
        path.resolve(path.dirname(file)) !== path.resolve(folder)
      ) {
        throw new PdfError(CONFUSED);
      }
      if ((await stat(file)).size > OUT_MAX_BYTES) {
        throw new PdfError(TOO_BIG_OUT);
      }
      if (how === 'copy') {
        await this.deps.copy(file);
        return 'copied';
      }
      if (await this.deps.drag(owner, file)) return 'started';
      // Let go of before the file was ready: nothing will read it.
      await rm(folder, { recursive: true, force: true });
      return 'let-go';
    } catch (error) {
      await rm(folder, { recursive: true, force: true }).catch(() => {});
      throw error;
    } finally {
      if (this.making.get(owner) === stop) this.making.delete(owner);
    }
  }

  /** Stops what the window `owner` was making: it went. */
  dropOwner(owner: OwnerKey) {
    this.making.get(owner)?.abort();
    this.making.delete(owner);
  }

  /** Stops what any page on `connection` was making: it closed. */
  forgetConnection(connection: string) {
    for (const [owner, stop] of this.making) {
      if (!onConnection(owner, connection)) continue;
      stop.abort();
      this.making.delete(owner);
    }
  }

  /** Removes what was taken out more than OUT_KEPT_MS ago. */
  async sweep(): Promise<void> {
    const now = (this.deps.now ?? Date.now)();
    let folders: string[];
    try {
      folders = await readdir(this.deps.dir);
    } catch {
      return; // Nothing taken out yet.
    }
    await Promise.all(
      folders.map(async (folder) => {
        const full = path.join(this.deps.dir, folder);
        try {
          if (now - (await stat(full)).mtimeMs > OUT_KEPT_MS) {
            await rm(full, { recursive: true, force: true });
          }
        } catch {
          // Gone already, or not ours to remove.
        }
      }),
    );
  }
}
