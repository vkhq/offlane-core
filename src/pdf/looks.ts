// How making a PDF smaller would come out, for the Compress screen, before
// anything is made: each preset's likely size, and one page as it is and as
// a preset would make it. Each look is a job in a worker of its own, as
// work that draws pictures again leaks in the engine; it makes no file.
//
// A look is only for a PDF the asking window has open, at the version it
// has open, with the password main holds for it. An estimate is kept per
// version, so asking again is free. A comparison asked for while the same
// window's last is still being made stops that one: the person has chosen
// something else. Its two pictures are kept in memory, the latest for each
// window only, served over pdf://look/ by a ticket, and dropped when the
// PDF closes or changes, or the window goes.
//
// No Electron import: the app passes in its documents, passwords and job
// runner, and tests fakes.
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { onConnection, type OwnerKey } from '../../shared/core/owner';
import { COMPRESS_PRESETS, type PresetName } from '../../shared/pdf/compress';
import type { PdfJob } from '../../shared/pdf/jobs';
import {
  type CompressCompared,
  type CompressEstimate,
  appLookBase,
  type LookSide,
  lookUrl,
  readLookUrl,
} from '../../shared/pdf/looks';
import { type PageWidth, pageWidths } from '../../shared/pdf/pageUrl';
import type { PdfId } from '../../shared/pdf/types';
import type { OpenDoc } from './docs';
import { CANCELLED, PdfError, type PdfLook, isPdfId } from './messages';
import { noPicture } from './pictures';
import type { PdfJobRunner } from './pool';

/** Said of a PDF the page names that it doesn't have open, or locked. */
export const LOOK_NOT_OPEN = 'That PDF isn’t open any more.';
/** Said of a page, preset or width that isn't one. */
export const LOOK_REFUSED = 'Offlane can’t show that.';
/** Said when a worker's answer isn't what was asked for. */
const CONFUSED = 'Something went wrong while working on this PDF.';

/** The presets in the order an estimate asks for them. */
const PRESET_NAMES = Object.keys(COMPRESS_PRESETS) as PresetName[];

/** The most estimates kept, of all windows. */
const KEPT_ESTIMATES = 32;

export type LooksDeps = {
  docs: () => { find(owner: OwnerKey, id: unknown): OpenDoc | null };
  /** The password the window `owner` opened `id` with, if any. */
  passwordOf: (owner: OwnerKey, id: PdfId) => string | null;
  jobs: () => PdfJobRunner;
  /** Where a look's job gets a folder of its own; the system's by default. */
  tempDir?: string;
};

interface Estimating {
  owner: OwnerKey;
  id: PdfId;
  stop: AbortController;
  value: Promise<CompressEstimate>;
}

interface Comparing {
  id: PdfId;
  stop: AbortController;
}

interface Shown {
  ticket: string;
  id: PdfId;
  before: Uint8Array;
  after: Uint8Array;
}

export class PdfLooks {
  private estimates = new Map<string, Estimating>();
  private comparing = new Map<OwnerKey, Comparing>();
  private shown = new Map<OwnerKey, Shown>();

  constructor(private deps: LooksDeps) {}

  /** How much is held, for tests. */
  get counts() {
    return {
      estimates: this.estimates.size,
      comparing: this.comparing.size,
      shown: this.shown.size,
    };
  }

  /** What each preset would likely make of the PDF `id`. */
  estimate(owner: OwnerKey, id: unknown): Promise<CompressEstimate> {
    const doc = this.open(owner, id);
    const key = `${owner}/${id as PdfId}/${doc.version}`;
    const kept = this.estimates.get(key);
    if (kept) {
      // Used now: the last to go.
      this.estimates.delete(key);
      this.estimates.set(key, kept);
      return kept.value;
    }
    const stop = new AbortController();
    const value = this.look(
      owner,
      id as PdfId,
      doc,
      (input) => ({
        kind: 'compress-estimate',
        input,
        presets: PRESET_NAMES.map((name) => ({ ...COMPRESS_PRESETS[name] })),
      }),
      stop.signal,
    ).then((look) => {
      if (look.kind !== 'estimate') throw new PdfError(CONFUSED);
      const sizes = Object.fromEntries(
        PRESET_NAMES.map((name, at) => [name, look.sizes[at]]),
      ) as Record<PresetName, number>;
      return { bytes: look.weight.total, weight: look.weight, sizes };
    });
    const made: Estimating = { owner, id: id as PdfId, stop, value };
    this.estimates.set(key, made);
    // One that fails is not kept, so asking again tries again.
    value.catch(() => {
      if (this.estimates.get(key) === made) this.estimates.delete(key);
    });
    for (const [oldest, old] of this.estimates) {
      if (this.estimates.size <= KEPT_ESTIMATES) break;
      this.estimates.delete(oldest);
      old.stop.abort();
    }
    return value;
  }

  /**
   * Page `page` of the PDF `id` as it is and as `preset` would make it,
   * `width` pixels wide: two URLs, good until the window's next comparison.
   * The window's comparison still being made, if any, is stopped.
   */
  async compare(
    owner: OwnerKey,
    id: unknown,
    page: unknown,
    preset: unknown,
    width: unknown,
  ): Promise<CompressCompared> {
    const doc = this.open(owner, id);
    if (
      typeof page !== 'number' ||
      !Number.isInteger(page) ||
      page < 0 ||
      page >= doc.pages ||
      typeof preset !== 'string' ||
      !Object.hasOwn(COMPRESS_PRESETS, preset) ||
      !(pageWidths as readonly unknown[]).includes(width)
    ) {
      throw new PdfError(LOOK_REFUSED);
    }
    this.comparing.get(owner)?.stop.abort();
    const stop = new AbortController();
    const mine: Comparing = { id: id as PdfId, stop };
    this.comparing.set(owner, mine);
    try {
      const look = await this.look(
        owner,
        id as PdfId,
        doc,
        (input) => ({
          kind: 'compress-compare',
          input,
          page,
          preset: { ...COMPRESS_PRESETS[preset as PresetName] },
          width: width as PageWidth,
        }),
        stop.signal,
      );
      if (look.kind !== 'compare') throw new PdfError(CONFUSED);
      // Stopped, or its PDF changed, while it was made: nobody wants it.
      if (stop.signal.aborted) throw new PdfError(CANCELLED);
      const ticket = randomBytes(18).toString('base64url');
      this.shown.set(owner, {
        ticket,
        id: id as PdfId,
        before: look.before,
        after: look.after,
      });
      return {
        before: lookUrl(appLookBase, ticket, 'before'),
        after: lookUrl(appLookBase, ticket, 'after'),
      };
    } finally {
      if (this.comparing.get(owner) === mine) this.comparing.delete(owner);
    }
  }

  /** Answers a request for a picture compared, from the window whose page
   *  is `owner` (null if none may have pictures now). */
  serve(request: { url: string; method?: string }, owner: OwnerKey | null) {
    if (request.method !== undefined && request.method !== 'GET')
      return noPicture(405);
    const asked = readLookUrl(request.url);
    const bytes =
      asked && owner !== null
        ? this.picture(owner, asked.ticket, asked.side)
        : null;
    if (!bytes) return noPicture(404);
    return new Response(bytes as Uint8Array<ArrayBuffer>, {
      status: 200,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Type': 'image/png',
        'Content-Length': String(bytes.length),
      },
    });
  }

  /** The picture compared last for the window `owner`, by the ticket it
   *  was given then; null for any other ticket or window. */
  picture(owner: OwnerKey, ticket: string, side: LookSide): Uint8Array | null {
    const shown = this.shown.get(owner);
    if (!shown || shown.ticket !== ticket) return null;
    return side === 'before' ? shown.before : shown.after;
  }

  /** Drops and stops everything about the PDF `id`: it closed, or was
   *  opened again as a new version. */
  forget(id: PdfId) {
    for (const [key, estimating] of this.estimates) {
      if (estimating.id !== id) continue;
      this.estimates.delete(key);
      estimating.stop.abort();
    }
    for (const [owner, comparing] of this.comparing) {
      if (comparing.id !== id) continue;
      this.comparing.delete(owner);
      comparing.stop.abort();
    }
    for (const [owner, shown] of this.shown) {
      if (shown.id === id) this.shown.delete(owner);
    }
  }

  /** Drops and stops everything the window `owner` asked for: it went. */
  dropOwner(owner: OwnerKey) {
    this.dropWhere((held) => held === owner);
  }

  /** Drops and stops everything any page on `connection` asked for: the
   *  connection closed. */
  forgetConnection(connection: string) {
    this.dropWhere((held) => onConnection(held, connection));
  }

  private dropWhere(owned: (owner: OwnerKey) => boolean) {
    for (const [key, estimating] of this.estimates) {
      if (!owned(estimating.owner)) continue;
      this.estimates.delete(key);
      estimating.stop.abort();
    }
    for (const [owner, comparing] of this.comparing) {
      if (!owned(owner)) continue;
      this.comparing.delete(owner);
      comparing.stop.abort();
    }
    for (const owner of this.shown.keys()) {
      if (owned(owner)) this.shown.delete(owner);
    }
  }

  /** The PDF `id`, if `owner` has it open and unlocked. */
  private open(owner: OwnerKey, id: unknown): OpenDoc {
    const doc = isPdfId(id) ? this.deps.docs().find(owner, id) : null;
    if (!doc || doc.locked) throw new PdfError(LOOK_NOT_OPEN);
    return doc;
  }

  /** Runs the look `make` gives for the PDF `doc`, in a folder of its own
   *  that is deleted however it ends. */
  private async look(
    owner: OwnerKey,
    id: PdfId,
    doc: OpenDoc,
    make: (input: string) => PdfJob,
    signal: AbortSignal,
  ): Promise<PdfLook> {
    const password = this.deps.passwordOf(owner, id) ?? '';
    const dir = await mkdtemp(
      path.join(this.deps.tempDir ?? os.tmpdir(), 'offlane-look-'),
    );
    try {
      const result = await this.deps.jobs().run(make(doc.path), {
        dir: path.resolve(dir),
        signal,
        ...(password && { secrets: { open: [password] } }),
      });
      if (!result.look) throw new PdfError(CONFUSED);
      return result.look;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
