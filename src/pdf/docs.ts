// The PDFs open on the main window's pages. A page opens a file it was given
// by its saved-file token and gets back a random id for it; from then on it
// names the PDF only by that id, and never sees where the file is. An id
// belongs to the window that opened it, by its owner key: another window, or
// the same page number on another connection, naming it is told nothing, and
// every id a window holds is let go of when its page goes, or its
// connection closes.
//
// The file's size and time are kept as it is opened, so a change on disk is
// noticed; reloading opens it again under the same id, its version one up,
// so pictures of the old pages are never mistaken for the new.
//
// A locked PDF is unlocked with its password, which is then kept in main's
// memory (see secrets.ts) for as long as the PDF is open, so it opens again
// without asking: after a reload, after the reader restarts, or when the
// same window opens the same file again.
//
// No Electron import: the reader and the way a token is looked up are
// passed in, so unit tests load it.
import { randomBytes } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { onConnection, type OwnerKey } from '../../shared/core/owner';
import { shownName } from '../../shared/pdf/names';
import {
  MAX_PDF_BYTES,
  type PdfId,
  type PdfOpened,
} from '../../shared/pdf/types';
import {
  PdfError,
  type ReaderAnswers,
  type ReaderAsk,
  isPdfId,
} from './messages';
import type { AskOptions, PdfReader } from './reader';
import { type PdfSecrets, TOO_FAST } from './secrets';

type FailedReason = Extract<PdfOpened, { state: 'failed' }>['reason'];

/** The most PDFs one window may have open at once. */
export const MAX_DOCS_PER_WINDOW = 500;

export type DocsDeps = {
  /** The reader the documents are opened in. */
  reader: () => Pick<PdfReader, 'ask' | 'down'>;
  /** Where the file a saved-file token stands for is, or null for a token
   *  that stands for nothing. */
  resolve: (token: string) => string | null;
  /** Makes a new id; tests pass their own. */
  newId?: () => PdfId;
  /** How many one window may have open; tests pass a smaller number. */
  perWindow?: number;
  /** Where the passwords that opened PDFs are kept. None keeps none. */
  secrets?: Pick<PdfSecrets, 'keep' | 'forToken' | 'drop'>;
  /** Told when the PDF `id` is let go of, or opened again as a new
   *  version, so what was kept of it can be dropped. */
  changed?: (id: PdfId) => void;
};

/** What a file was when it was opened. */
interface Identity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

interface Doc {
  /** The window that opened it, by its owner key. */
  owner: OwnerKey;
  token: string;
  /** The file itself, links followed. Never sent to a page. */
  path: string;
  /** The name it was given by, as the person knows it. */
  name: string;
  identity: Identity;
  version: number;
  state: 'opening' | 'ready' | 'locked';
  /** How many pages it has, once it is ready. */
  pages: number;
}

/** What a later piece of work needs to know of an open PDF. */
export interface OpenDoc {
  path: string;
  /** The saved-file token it was opened by. */
  token: string;
  version: number;
  locked: boolean;
  /** How many pages it has; none while it is locked. */
  pages: number;
}

/** Whether a file is as it was opened, changed, or gone. */
export type OnDisk = 'same' | 'changed' | 'gone';

/** A saved-file token, as the session store makes them. */
const isToken = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

const identityOf = (stats: {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}): Identity => ({
  dev: stats.dev,
  ino: stats.ino,
  size: stats.size,
  mtimeMs: stats.mtimeMs,
});

const sameFile = (a: Identity, b: Identity) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs;

/** The reason for a file that can't be looked at. */
function statReason(error: unknown): FailedReason {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOTDIR' || code === 'EISDIR' ? 'not-pdf' : 'gone';
}

const randomId = () => randomBytes(18).toString('base64url');

export class PdfDocs {
  private docs = new Map<PdfId, Doc>();

  constructor(private deps: DocsDeps) {}

  /**
   * Opens the file `token` stands for, for the window `owner`. Anything
   * about the file that keeps it from opening is one of the fixed reasons;
   * a token that isn't one, or stands for nothing, is refused.
   */
  async open(owner: OwnerKey, token: unknown): Promise<PdfOpened> {
    if (!isToken(token)) throw new PdfError('That file can’t be opened.');
    const given = this.deps.resolve(token);
    if (!given) {
      throw new PdfError('Offlane doesn’t know that file. Choose it again.');
    }
    // The name a page shows: a file can be named to look like another.
    const name = shownName(path.basename(given));
    const found = this.look(given);
    if ('reason' in found)
      return { state: 'failed', name, reason: found.reason };
    if (this.count(owner) >= (this.deps.perWindow ?? MAX_DOCS_PER_WINDOW)) {
      return { state: 'failed', name, reason: 'busy' };
    }
    let id = (this.deps.newId ?? randomId)();
    while (this.docs.has(id) || !isPdfId(id)) id = randomId();
    const doc: Doc = {
      owner,
      token,
      path: found.path,
      name,
      identity: found.identity,
      version: 1,
      state: 'opening',
      pages: 0,
    };
    this.docs.set(id, doc);
    return this.ask(id, doc);
  }

  /**
   * Opens the PDF `id` again from its file, as after it changed on disk:
   * the same id, the next version. Its pages may now be different.
   */
  async reload(owner: OwnerKey, id: unknown): Promise<PdfOpened> {
    const doc = this.mine(owner, id);
    if (!doc || doc.state === 'opening') {
      throw new PdfError('That PDF isn’t open any more.');
    }
    // Opening from now, so a second reload before this one is done is
    // refused rather than run beside it.
    doc.state = 'opening';
    // The token is looked up again: the file it stands for may have been
    // put back where it was.
    const given = this.deps.resolve(doc.token);
    const found = given ? this.look(given) : { reason: 'gone' as const };
    try {
      await this.deps
        .reader()
        .ask({ do: 'close', doc: id as PdfId })
        .catch(() => null);
    } catch {
      // No reader: nothing is open in it.
    }
    if (this.docs.get(id as PdfId) !== doc) {
      return { state: 'failed', name: doc.name, reason: 'busy' };
    }
    if ('reason' in found) {
      this.docs.delete(id as PdfId);
      this.deps.secrets?.drop(id as PdfId);
      this.deps.changed?.(id as PdfId);
      return { state: 'failed', name: doc.name, reason: found.reason };
    }
    doc.path = found.path;
    doc.identity = found.identity;
    doc.version += 1;
    doc.pages = 0;
    this.deps.changed?.(id as PdfId);
    return this.ask(id as PdfId, doc);
  }

  /**
   * Tries `password` on the locked PDF `id`. Wrong, it is still locked; the
   * page says so. Right, it is ready, and the password is kept for as long
   * as the PDF is open. A PDF already unlocked is told as it is.
   */
  async unlock(
    owner: OwnerKey,
    id: unknown,
    password: string,
  ): Promise<PdfOpened> {
    const doc = this.mine(owner, id);
    if (!doc) throw new PdfError('That PDF isn’t open any more.');
    // Clicked again while the last try, or opening, is still under way.
    if (doc.state === 'opening') throw new PdfError(TOO_FAST);
    const wasLocked = doc.state === 'locked';
    doc.state = 'opening';
    const opened = await this.ask(id as PdfId, doc, password);
    if (
      opened.state === 'ready' &&
      wasLocked &&
      this.docs.get(id as PdfId) === doc
    ) {
      this.deps.secrets?.keep(owner, id as PdfId, doc.token, password);
    }
    return opened;
  }

  /** Lets go of the PDF `id`, if the window `owner` has it open. */
  close(owner: OwnerKey, id: unknown) {
    if (!this.mine(owner, id)) return;
    this.forget(id as PdfId);
  }

  /** Lets go of every PDF the window `owner` has open: its page went. */
  closeAll(owner: OwnerKey) {
    this.closeWhere((held) => held === owner);
  }

  /** Lets go of every PDF any page on `connection` has open: it closed. */
  forgetConnection(connection: string) {
    this.closeWhere((held) => onConnection(held, connection));
  }

  private closeWhere(owned: (owner: OwnerKey) => boolean) {
    // Deleting while going through a Map is safe: each is seen once.
    for (const [id, doc] of this.docs) {
      if (owned(doc.owner)) this.forget(id);
    }
  }

  /** How many PDFs the window `owner` has open. */
  count(owner: OwnerKey): number {
    let count = 0;
    for (const doc of this.docs.values()) if (doc.owner === owner) count += 1;
    return count;
  }

  /** The open PDF `id`, if the window `owner` opened it and it has opened.
   *  For main's own use: the path never goes to a page. */
  find(owner: OwnerKey, id: unknown): OpenDoc | null {
    const doc = this.mine(owner, id);
    if (!doc || doc.state === 'opening') return null;
    return {
      path: doc.path,
      token: doc.token,
      version: doc.version,
      locked: doc.state === 'locked',
      pages: doc.pages,
    };
  }

  /**
   * Asks the reader about the PDF `ask.doc`, which the window `owner` must
   * have open, and unlocked. The answer is the reader's, as main checked it.
   */
  async read<A extends Exclude<ReaderAsk, { path: string }>>(
    owner: OwnerKey,
    ask: A,
    options: AskOptions = {},
  ): Promise<ReaderAnswers[A['do']]> {
    const doc = this.mine(owner, ask.doc);
    if (!doc || doc.state === 'opening') {
      throw new PdfError('That PDF isn’t open any more.');
    }
    if (doc.state === 'locked') {
      throw new PdfError('This PDF needs its password first.');
    }
    return this.deps.reader().ask(ask, options);
  }

  /** Whether the file of the open PDF `id` is as it was when it opened;
   *  null if the window `owner` has no such PDF. */
  onDisk(owner: OwnerKey, id: unknown): OnDisk | null {
    const doc = this.mine(owner, id);
    if (!doc) return null;
    let stats;
    try {
      stats = statSync(doc.path);
    } catch {
      return 'gone';
    }
    if (!stats.isFile()) return 'gone';
    return sameFile(doc.identity, identityOf(stats)) ? 'same' : 'changed';
  }

  /** The PDF `id`, only if the window `owner` opened it. */
  private mine(owner: OwnerKey, id: unknown): Doc | null {
    if (!isPdfId(id)) return null;
    const doc = this.docs.get(id);
    return doc && doc.owner === owner ? doc : null;
  }

  /** The real file at `given`, and what it is now; or why it can't be
   *  opened. A link is followed, as Finder would. */
  private look(
    given: string,
  ): { path: string; identity: Identity } | { reason: FailedReason } {
    try {
      const real = realpathSync(given);
      const stats = statSync(real);
      if (!stats.isFile()) return { reason: 'not-pdf' };
      if (stats.size > MAX_PDF_BYTES) return { reason: 'too-big' };
      return { path: real, identity: identityOf(stats) };
    } catch (error) {
      return { reason: statReason(error) };
    }
  }

  /**
   * Asks the reader to open `doc` as `id`, with `password` if one is given,
   * and keeps what it says. One that opens locked is tried with a password
   * that opened its file before in the same window, if there is one.
   */
  private async ask(
    id: PdfId,
    doc: Doc,
    password?: string,
  ): Promise<PdfOpened> {
    const reader = this.deps.reader();
    let opened: PdfOpened;
    let known: string | null | undefined = null;
    try {
      opened =
        password === undefined
          ? await reader.ask({ do: 'open', doc: id, path: doc.path })
          : await reader.ask({
              do: 'unlock',
              doc: id,
              path: doc.path,
              password,
            });
      if (password === undefined && opened.state === 'locked') {
        known = this.deps.secrets?.forToken(doc.owner, doc.token);
      }
      if (known && this.docs.get(id) === doc) {
        opened = await reader.ask({
          do: 'unlock',
          doc: id,
          path: doc.path,
          password: known,
        });
      }
    } catch {
      // The reader's own words can be about a crash; the page is told only
      // the reason. One closed while opening is also told it was busy.
      const reason: FailedReason =
        reader.down || this.docs.get(id) !== doc ? 'busy' : 'damaged';
      if (this.docs.get(id) === doc) this.forget(id);
      return { state: 'failed', name: doc.name, reason };
    }
    if (this.docs.get(id) !== doc) {
      // Closed while it opened: the reader is told again, as it may have
      // kept how to open it from this answer.
      this.tellClosed(id);
      return { state: 'failed', name: doc.name, reason: 'busy' };
    }
    // The name is main's, as the person knows the file, never the
    // reader's, which sees only where a link led.
    switch (opened.state) {
      case 'failed':
        this.forget(id);
        return { state: 'failed', name: doc.name, reason: opened.reason };
      case 'locked':
        doc.state = 'locked';
        return { state: 'locked', id, name: doc.name };
      case 'ready':
        doc.state = 'ready';
        if (known) this.deps.secrets?.keep(doc.owner, id, doc.token, known);
        doc.pages = opened.info.pages.length;
        return {
          state: 'ready',
          info: {
            ...opened.info,
            id,
            name: doc.name,
            version: doc.version,
          },
        };
    }
  }

  /** Forgets `id`, and its password, here and in the reader. */
  private forget(id: PdfId) {
    this.deps.secrets?.drop(id);
    if (!this.docs.delete(id)) return;
    this.tellClosed(id);
    this.deps.changed?.(id);
  }

  /** Tells the reader to close `id`; nothing waits for it. */
  private tellClosed(id: PdfId) {
    try {
      this.deps
        .reader()
        .ask({ do: 'close', doc: id })
        .catch(() => null);
    } catch {
      // No reader: nothing is open in it.
    }
  }
}
