// The messages between the main process and the PDF workers, and their
// checks. There are two kinds of worker, started from the same file: a job
// worker runs one job in a process of its own, and the reader, kept
// running, answers what the PDF screens ask about open documents.
//
// Each side checks what it gets: a worker takes only work it can do safely,
// and main only an answer to what it asked, of the shape it asked for, with
// files only in the job's own folder. A password may go to a worker beside
// its work, but is never said back: main looks for it in anything that
// comes back and puts plain words in its place.
//
// No Electron or engine import: tests and every process load it.
import path from 'node:path';

import type { PdfWeight } from '../../shared/pdf/compress';
import {
  type MetadataFound,
  checkMetadataFound,
} from '../../shared/pdf/metadata';
import { type WeightsPart, checkWeightsPart } from '../../shared/pdf/weights';
import {
  type Box,
  type JobSecrets,
  type PdfJob,
  MAX_JOB_PAGES,
  checkJob,
  checkSecrets,
  isJobPath,
  isPassword,
  jobInputs,
} from '../../shared/pdf/jobs';
import { type PageLink, checkLinks } from '../../shared/pdf/links';
import {
  type PagePriority,
  type PageWidth,
  pagePriorities,
  pageWidths,
} from '../../shared/pdf/pageUrl';
import {
  type FormField,
  type OutlineItem,
  type PageText,
  type SearchPart,
  checkFields,
  checkOutline,
  checkPageText,
  checkSearchPart,
} from '../../shared/pdf/text';
import type { PdfId, PdfOpened } from '../../shared/pdf/types';

/** Something went wrong with a PDF, said in words a person can read. */
export class PdfError extends Error {
  override name = 'PdfError';
}

/** Said when a job is stopped by the person or by the app quitting. */
export const CANCELLED = 'Cancelled';

/** What a worker says as it starts: whether it loaded the engine. */
export type WorkerStarted =
  | { type: 'ready' }
  | { type: 'unavailable'; message: string };

// The job worker.

/** Main to a job worker: run this job, writing in `dir`. */
export type ToJob = {
  type: 'run';
  id: string;
  job: PdfJob;
  dir: string;
  secrets: JobSecrets;
};

/** What a job made: files in its own folder, and anything to tell the
 *  person about it. A job that only looks at a PDF, to say how it would
 *  come out, makes no files and says what it found in `look`. */
export type PdfJobResult = { files: string[]; note?: string; look?: PdfLook };

/** What a look at a PDF found: the likely size after each preset asked
 *  for, in their order, with what its bytes are spent on now; or one page
 *  drawn as it is and as a preset would make it. */
export type PdfLook =
  | { kind: 'estimate'; weight: PdfWeight; sizes: number[] }
  | { kind: 'compare'; before: Uint8Array; after: Uint8Array };

/** A job worker to main, about its job. */
export type FromJob =
  | { type: 'progress'; id: string; percent: number }
  | { type: 'done'; id: string; result: PdfJobResult }
  | { type: 'failed'; id: string; message: string };

// The reader.

/** The widths a page's picture is drawn at, in pixels: the same list a
 *  page's picture URL names them from. */
export const PICTURE_WIDTHS = pageWidths;
export type PictureWidth = PageWidth;

/** How soon an ask is wanted: 0 for what is on screen, 1 for what is near
 *  it, 2 for the rest. */
export type Priority = 0 | 1 | 2;

/** The priority a picture's URL names in words, as the reader's number: the
 *  words are listed in that order. */
export function priorityOf(word: PagePriority): Priority {
  const at = pagePriorities.indexOf(word);
  return at === 0 || at === 1 || at === 2 ? at : 2;
}

/** Said when a page of an open document can't be drawn: asking again won't
 *  help. */
export const PAGE_NOT_DRAWN = 'This page couldn’t be shown.';

/** What main asks the reader about an open document. A document is opened
 *  once with its path (and, if it is locked, its password), then named by
 *  its id; the reader may close one it hasn't used lately and open it again
 *  from what it was first told. */
export type ReaderAsk =
  | { do: 'open'; doc: PdfId; path: string }
  | { do: 'unlock'; doc: PdfId; path: string; password: string }
  | { do: 'close'; doc: PdfId }
  | { do: 'outline'; doc: PdfId }
  | { do: 'text'; doc: PdfId; page: number }
  /** Searches from the page `from`, nearest pages first, going on past the
   *  first `skip` of them, which an earlier part searched. */
  | { do: 'search'; doc: PdfId; query: string; from: number; skip: number }
  | { do: 'fields'; doc: PdfId }
  | { do: 'picture'; doc: PdfId; page: number; width: PictureWidth }
  | { do: 'links'; doc: PdfId; page: number }
  /** What the pages from `from` on take of the file, for as many pages as
   *  the reader looks through before it answers. */
  | { do: 'weights'; doc: PdfId; from: number }
  /** What it says about itself beside its pages, to be shown before it is
   *  removed. */
  | { do: 'metadata'; doc: PdfId }
  /** Where a page has anything drawn on it, as seen: for trimming its
   *  white margins. */
  | { do: 'ink'; doc: PdfId; page: number };

export type ReaderAskKind = ReaderAsk['do'];

/** Every kind of ask, in the order they are listed above. */
export const ASK_KINDS: readonly ReaderAskKind[] = [
  'open',
  'unlock',
  'close',
  'outline',
  'text',
  'search',
  'fields',
  'picture',
  'links',
  'weights',
  'metadata',
  'ink',
];

/** A page's picture, as the reader draws it. */
export type PagePicture = {
  type: 'image/jpeg' | 'image/png';
  width: PictureWidth;
  bytes: Uint8Array;
};

/** What each kind of ask is answered with. */
export type ReaderAnswers = {
  open: PdfOpened;
  unlock: PdfOpened;
  close: null;
  outline: OutlineItem[];
  text: PageText;
  search: SearchPart;
  fields: FormField[];
  picture: PagePicture;
  links: PageLink[];
  weights: WeightsPart;
  metadata: MetadataFound;
  ink: Box | null;
};

/** Main to the reader: answer this, or stop working on it. */
export type ToReader =
  | { type: 'ask'; id: string; ask: ReaderAsk }
  | { type: 'cancel'; id: string };

/** The reader to main, about one ask. Each answer says how much memory the
 *  reader is using, so main can replace it before it grows too big. */
export type FromReader =
  | { type: 'answer'; id: string; value: unknown; memory: number }
  | { type: 'failed'; id: string; message: string; memory: number };

// Checks.

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** A message's id: short, plain characters. */
export const isMessageId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value);

/** An open document's id, as main makes them. */
export const isPdfId = (value: unknown): value is PdfId =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(value);

const isPage = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value < MAX_JOB_PAGES;

const isPercent = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0 && value <= 100;

/** Words for a person: not empty, and short. */
const isWords = (value: unknown, most = 500): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= most;

const isMemory = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Main's own words in place of anything that would say a password. */
const withheld = 'This PDF couldn’t be worked on.';

/** `text`, unless it says one of `secrets`; then plain words instead. */
export function unsaid(text: string, secrets: readonly string[]): string {
  return secrets.some((secret) => secret.length > 0 && text.includes(secret))
    ? withheld
    : text;
}

/** What main sent a job worker, as the worker checks it, or null. */
export function checkToJob(raw: unknown): ToJob | null {
  const message = record(raw);
  if (message?.type !== 'run' || !isMessageId(message.id)) return null;
  const job = checkJob(message.job);
  if (!job || !isJobPath(message.dir)) return null;
  const secrets = checkSecrets(message.secrets, jobInputs(job));
  if (!secrets) return null;
  return { type: 'run', id: message.id, job, dir: message.dir, secrets };
}

/** The most files one job may make: a picture of every page it may name. */
export const MAX_JOB_FILES = MAX_JOB_PAGES;
const outputExtensions = ['.pdf', '.png', '.jpg', '.webp'];
/** What a job that writes a page for the printer makes: that one page. */
const pageExtensions = ['.html', '.htm'];

/** Whether `job` writes a page for the printer rather than a PDF. */
const writesPage = (job: PdfJob | undefined) =>
  job?.kind === 'page-from-markdown' || job?.kind === 'page-from-html';

/** The most a picture of a page compared may weigh: a wide page as PNG. */
const MAX_COMPARE_BYTES = 64 * 1024 * 1024;

/** A size in bytes a file may have. */
const isBytes = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isPicture = (value: unknown): value is Uint8Array =>
  value instanceof Uint8Array &&
  value.length > 0 &&
  value.length <= MAX_COMPARE_BYTES;

/**
 * What a job that only looks at a PDF found, if it is what `job` asked for,
 * built afresh; undefined for nothing, which every other job says; null for
 * anything else.
 */
function checkLook(raw: unknown, job: PdfJob | undefined) {
  if (raw === undefined) {
    return job?.kind === 'compress-estimate' || job?.kind === 'compress-compare'
      ? null
      : undefined;
  }
  const look = record(raw);
  if (!look) return null;
  if (job?.kind === 'compress-estimate' && look.kind === 'estimate') {
    const weight = record(look.weight);
    const { sizes } = look;
    if (!weight || !Array.isArray(sizes)) return null;
    const { total, pictures, fonts, other } = weight;
    if (![total, pictures, fonts, other].every(isBytes)) return null;
    if (sizes.length !== job.presets.length || !sizes.every(isBytes)) {
      return null;
    }
    return {
      kind: 'estimate' as const,
      weight: {
        total: total as number,
        pictures: pictures as number,
        fonts: fonts as number,
        other: other as number,
      },
      sizes: [...(sizes as number[])],
    };
  }
  if (job?.kind === 'compress-compare' && look.kind === 'compare') {
    const { before, after } = look;
    if (!isPicture(before) || !isPicture(after)) return null;
    return { kind: 'compare' as const, before, after };
  }
  return null;
}

/**
 * What a job worker sent about the job `id` writing in `dir`, as main checks
 * it, or null. A file must be the job's own: directly in its folder, once,
 * with an extension a PDF job makes; a job that writes a page for the
 * printer makes that one page and nothing else. What a look found must be
 * what `job` asked for. Nothing that says one of `secrets` gets through as it was.
 */
export function checkFromJob(
  raw: unknown,
  id: string,
  dir: string,
  secrets: readonly string[] = [],
  job?: PdfJob,
): FromJob | null {
  const message = record(raw);
  if (!message || message.id !== id) return null;
  switch (message.type) {
    case 'progress':
      return isPercent(message.percent)
        ? { type: 'progress', id, percent: message.percent }
        : null;
    case 'failed':
      return isWords(message.message)
        ? { type: 'failed', id, message: unsaid(message.message, secrets) }
        : null;
    case 'done': {
      const result = record(message.result);
      if (!result || !Array.isArray(result.files)) return null;
      const { note } = result;
      if (result.files.length > MAX_JOB_FILES) return null;
      const page = writesPage(job);
      if (page && result.files.length !== 1) return null;
      const extensions = page ? pageExtensions : outputExtensions;
      const files: string[] = [];
      const seen = new Set<string>();
      for (const file of result.files as unknown[]) {
        if (
          !isJobPath(file) ||
          path.dirname(file) !== dir ||
          !extensions.includes(path.extname(file).toLowerCase()) ||
          seen.has(file)
        ) {
          return null;
        }
        seen.add(file);
        files.push(file);
      }
      if (note !== undefined && !isWords(note, 1000)) return null;
      const look = checkLook(result.look, job);
      if (look === null) return null;
      return {
        type: 'done',
        id,
        result: {
          files,
          ...(note !== undefined && { note: unsaid(note, secrets) }),
          ...(look && { look }),
        },
      };
    }
    default:
      return null;
  }
}

/** An ask from untrusted data, or null. */
export function checkAsk(raw: unknown): ReaderAsk | null {
  const ask = record(raw);
  if (!ask || !isPdfId(ask.doc)) return null;
  const { doc } = ask;
  switch (ask.do) {
    case 'open':
      return isJobPath(ask.path) ? { do: 'open', doc, path: ask.path } : null;
    case 'unlock':
      return isJobPath(ask.path) && isPassword(ask.password)
        ? { do: 'unlock', doc, path: ask.path, password: ask.password }
        : null;
    case 'close':
    case 'outline':
    case 'fields':
    case 'metadata':
      return { do: ask.do, doc };
    case 'text':
      return isPage(ask.page) ? { do: 'text', doc, page: ask.page } : null;
    case 'links':
      return isPage(ask.page) ? { do: 'links', doc, page: ask.page } : null;
    case 'search':
      return typeof ask.query === 'string' &&
        ask.query.length > 0 &&
        ask.query.length <= 1_000 &&
        isPage(ask.from) &&
        isPage(ask.skip)
        ? {
            do: 'search',
            doc,
            query: ask.query,
            from: ask.from,
            skip: ask.skip,
          }
        : null;
    case 'picture':
      return isPage(ask.page) &&
        (PICTURE_WIDTHS as readonly unknown[]).includes(ask.width)
        ? {
            do: 'picture',
            doc,
            page: ask.page,
            width: ask.width as PictureWidth,
          }
        : null;
    case 'weights':
      return isPage(ask.from) ? { do: 'weights', doc, from: ask.from } : null;
    case 'ink':
      return isPage(ask.page) ? { do: 'ink', doc, page: ask.page } : null;
    default:
      return null;
  }
}

/** What main sent the reader, as the reader checks it, or null. */
export function checkToReader(raw: unknown): ToReader | null {
  const message = record(raw);
  if (!message || !isMessageId(message.id)) return null;
  if (message.type === 'cancel') return { type: 'cancel', id: message.id };
  if (message.type !== 'ask') return null;
  const ask = checkAsk(message.ask);
  return ask ? { type: 'ask', id: message.id, ask } : null;
}

const turns: readonly unknown[] = [0, 90, 180, 270];
const failures: readonly unknown[] = [
  'not-pdf',
  'damaged',
  'too-big',
  'gone',
  'busy',
];

/** A file's name as the reader may give it: no folder in it. */
const isName = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length <= 1_024 &&
  !value.includes('/') &&
  !value.includes('\0');

/** A page's side as seen, in points. A page may scale its own unit up to
 *  75,000 times, so the largest is far past the usual 14,400. */
const isSide = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value > 0 &&
  value <= 14_400 * 75_000;

/** What the reader says of a document it opened as `doc`, built afresh, or
 *  null. */
function checkOpened(raw: unknown, doc: PdfId): PdfOpened | null {
  const opened = record(raw);
  if (!opened) return null;
  switch (opened.state) {
    case 'locked':
      return opened.id === doc && isName(opened.name)
        ? { state: 'locked', id: doc, name: opened.name }
        : null;
    case 'failed':
      return isName(opened.name) && failures.includes(opened.reason)
        ? {
            state: 'failed',
            name: opened.name,
            reason: opened.reason as Extract<
              PdfOpened,
              { state: 'failed' }
            >['reason'],
          }
        : null;
    case 'ready': {
      const info = record(opened.info);
      if (!info || info.id !== doc || !isName(info.name)) return null;
      const { bytes, version, attachments, encrypted } = info;
      const flags = ['outline', 'forms', 'signed', 'xfa', 'repaired'] as const;
      if (!flags.every((flag) => typeof info[flag] === 'boolean')) return null;
      const limits = record(info.limits);
      if (
        !limits ||
        typeof limits.print !== 'boolean' ||
        typeof limits.copy !== 'boolean' ||
        typeof limits.edit !== 'boolean'
      ) {
        return null;
      }
      if (
        !Number.isSafeInteger(bytes) ||
        (bytes as number) < 0 ||
        !Number.isSafeInteger(version) ||
        (version as number) < 0 ||
        !Number.isSafeInteger(attachments) ||
        (attachments as number) < 0 ||
        (encrypted !== 'no' &&
          encrypted !== 'limits' &&
          encrypted !== 'password')
      ) {
        return null;
      }
      if (
        !Array.isArray(info.pages) ||
        info.pages.length < 1 ||
        info.pages.length > MAX_JOB_PAGES
      ) {
        return null;
      }
      const pages = [];
      for (const rawPage of info.pages as unknown[]) {
        const page = record(rawPage);
        if (
          !page ||
          !isSide(page.width) ||
          !isSide(page.height) ||
          !turns.includes(page.turn) ||
          typeof page.label !== 'string' ||
          page.label.length > 100
        ) {
          return null;
        }
        pages.push({
          width: page.width,
          height: page.height,
          turn: page.turn as 0 | 90 | 180 | 270,
          label: page.label,
        });
      }
      return {
        state: 'ready',
        info: {
          id: doc,
          name: info.name,
          bytes: bytes as number,
          version: version as number,
          pages,
          outline: info.outline as boolean,
          forms: info.forms as boolean,
          signed: info.signed as boolean,
          xfa: info.xfa as boolean,
          attachments: attachments as number,
          repaired: info.repaired as boolean,
          limits: {
            print: limits.print,
            copy: limits.copy,
            edit: limits.edit,
          },
          encrypted,
        },
      };
    }
    default:
      return null;
  }
}

/** A side or a place on a page, in points: PDFs allow up to 14,400. */
const isPoints = (value: unknown, low: number): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= low &&
  value <= 14_400;

/** Where a page has ink, built afresh: a box on it, or null for none;
 *  undefined for anything else. */
function checkInk(value: unknown): Box | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  const [x, y, w, h] = value as unknown[];
  if (!isPoints(x, 0) || !isPoints(y, 0)) return undefined;
  if (!isPoints(w, 0) || !isPoints(h, 0)) return undefined;
  return [x, y, w, h];
}

/** The most a picture may weigh: a big page, drawn wide, as PNG. */
const MAX_PICTURE_BYTES = 64 * 1024 * 1024;

/**
 * The value of the reader's answer to `ask`, if it is of the shape that ask
 * is answered with; else undefined.
 */
export function checkAnswer(ask: ReaderAsk, value: unknown): unknown {
  switch (ask.do) {
    case 'open':
    case 'unlock':
      return checkOpened(value, ask.doc) ?? undefined;
    case 'close':
      return value === null ? null : undefined;
    case 'outline':
      return checkOutline(value, MAX_JOB_PAGES) ?? undefined;
    case 'fields':
      return checkFields(value, MAX_JOB_PAGES) ?? undefined;
    case 'search':
      return checkSearchPart(value, ask.skip, MAX_JOB_PAGES) ?? undefined;
    case 'text':
      return checkPageText(value, ask.page, MAX_JOB_PAGES) ?? undefined;
    case 'links':
      return checkLinks(value, MAX_JOB_PAGES) ?? undefined;
    case 'weights':
      return checkWeightsPart(value, ask.from, MAX_JOB_PAGES) ?? undefined;
    case 'metadata':
      return checkMetadataFound(value) ?? undefined;
    case 'ink':
      return checkInk(value);
    case 'picture': {
      const picture = record(value);
      if (
        !picture ||
        (picture.type !== 'image/jpeg' && picture.type !== 'image/png') ||
        picture.width !== ask.width ||
        !(picture.bytes instanceof Uint8Array) ||
        picture.bytes.length === 0 ||
        picture.bytes.length > MAX_PICTURE_BYTES
      ) {
        return undefined;
      }
      return {
        type: picture.type,
        width: ask.width,
        bytes: picture.bytes,
      } satisfies PagePicture;
    }
  }
}

/** The passwords an ask carries, to look for in what comes back. */
export function askSecrets(ask: ReaderAsk): string[] {
  return ask.do === 'unlock' && ask.password ? [ask.password] : [];
}

/**
 * What the reader sent about the ask `id`, as main checks it against that
 * ask, or null. A failure that says the ask's password is given plain words
 * instead.
 */
export function checkFromReader(
  raw: unknown,
  id: string,
  ask: ReaderAsk,
): FromReader | null {
  const message = record(raw);
  if (!message || message.id !== id || !isMemory(message.memory)) return null;
  const { memory } = message;
  if (message.type === 'failed') {
    return isWords(message.message)
      ? {
          type: 'failed',
          id,
          message: unsaid(message.message, askSecrets(ask)),
          memory,
        }
      : null;
  }
  if (message.type !== 'answer') return null;
  const value = checkAnswer(ask, message.value);
  return value === undefined ? null : { type: 'answer', id, value, memory };
}

/** What a worker said as it started, or null if it wasn't that. */
export function checkStarted(raw: unknown): WorkerStarted | null {
  const message = record(raw);
  if (message?.type === 'ready' && !('id' in message)) return { type: 'ready' };
  if (message?.type === 'unavailable' && isWords(message.message)) {
    return { type: 'unavailable', message: message.message };
  }
  return null;
}
