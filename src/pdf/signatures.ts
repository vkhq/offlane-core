// SPDX-License-Identifier: GPL-3.0-or-later
// Saved signatures: one owner for them all, in userData/signatures. Each is
// a file of its own, sealed (AES-256-GCM) with a key made at random the first
// time one is kept. That key is kept beside them, wrapped by the sealer
// passed in, which in the app is safeStorage's async calls and so a key in
// the macOS Keychain: without it nothing here can be read. An index, sealed
// too, lists them in order with their labels; each file also holds its own
// label, so a broken index can be made again from the files, and a broken
// file loses only itself.
//
// Nothing a page made is kept as it came: its picture is re-encoded first
// (reencodePng, with sharp), so what is on disk is a plain PNG with nothing
// else in it. Where the Keychain can't be used, signatures last only until
// Offlane quits, and the list says so in plain words.
//
// Every change goes through one queue, so two clicks at once can't both
// take the last place, or write the index over each other.
//
// No Electron import, so unit tests load it.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import type { SignatureItem } from '../../shared/folder/lockedItems';
import { deleteThrough, type FolderTold, tellChanged } from '../folder/joining';
import type { KeySealer } from '../launcher/db';
import {
  checkEntry,
  checkNewSignature,
  isSignatureId,
  MAX_ADDED_BYTES,
  MAX_SIGNATURE_BYTES,
  MAX_SIGNATURE_SIDE,
  MAX_SIGNATURES,
  parseIndex,
  pngFacts,
  type SignatureEntry,
  type SignatureInfo,
  type SignatureList,
} from '../../shared/pdf/signatures';
import { judgeSealed, noteNewer, sealedNewer, setAside } from '../storage/kept';
import { lastWrite } from '../storage/lastWrites';

/** Wraps the key, as the launcher's database does, and says whether it can
 *  be used at all. In the app, safeStorage's async calls. */
export interface SignatureSealer extends KeySealer {
  available(): Promise<boolean>;
}

/** A picture made again from what a page sent: a PNG with nothing in it but
 *  the picture, and its size. */
export type Reencode = (
  png: Uint8Array,
) => Promise<{ png: Buffer; width: number; height: number }>;

export interface SignatureDeps {
  /** The signatures' own folder: nothing else is kept in it. */
  dir: string;
  sealer: SignatureSealer;
  reencode: Reencode;
  /** For tests with a fixed clock. */
  now?: () => number;
}

/** A sentence meant for the person, passed to the page as it is. */
export class SignatureError extends Error {}

/** Said of a signature asked for that isn't kept, or no longer is. */
export class SignatureGone extends SignatureError {}

const KEY_FILE = 'key';
const INDEX_FILE = 'index';
const SUFFIX = '.sig';
const FORMAT = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** Said when the Keychain can't be used at all. */
const NO_KEYCHAIN =
  'Your Mac’s Keychain can’t be used now, so signatures are kept only until Offlane quits.';
/** Said when there is a key, or signatures, but the key can't be read. */
const NO_KEY =
  'The signatures kept on this Mac can’t be read: their key in your Keychain is missing or was refused. New ones are kept only until Offlane quits. Settings › Storage can delete the old ones.';
/** Said when a newer Offlane kept the signatures here, in a form this one
 *  can't read: they are left as they are. */
const NEWER =
  'The signatures kept on this Mac were saved by a newer version of Offlane. Update Offlane to use them. New ones are kept only until Offlane quits.';
/** Said when a signature asked for isn't kept. */
const GONE = 'This signature is gone.';
/** Said by a run when the app's signatures can't be reached. */
const NOT_SERVED = 'Signatures can’t be read now. Try again.';
/** Said when the disk fails, by what was being done. */
const FAILED = {
  read: 'Signatures couldn’t be read on this Mac.',
  save: 'Signatures couldn’t be saved on this Mac.',
  delete: 'Signatures couldn’t be deleted on this Mac.',
};
const FULL = `At most ${MAX_SIGNATURES} signatures are kept. Delete one to add another.`;

/** One kept in memory only, and why. */
type Loaded =
  | { keeps: true; key: Buffer | null; entries: SignatureEntry[] }
  | { keeps: false; note: string };

export class SignatureStore {
  private loaded: Promise<Loaded> | null = null;
  /** Signatures not kept on this Mac, by id, oldest first. */
  private readonly session = new Map<
    string,
    { entry: SignatureEntry; png: Buffer }
  >();
  /** The last change, so the next waits for it. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Told of each signature kept or deleted, while an Offlane folder is
   *  used. */
  private folder: FolderTold | null = null;
  /** Signatures taken in from the Offlane folder and not yet put in place
   *  with the rest: kept, but not listed. */
  private readonly unshown = new Set<string>();

  constructor(private readonly deps: SignatureDeps) {}

  /** Every signature and where new ones go. */
  list(): Promise<SignatureList> {
    return this.inTurn('read', async () => this.listNow(await this.load()));
  }

  /** One signature's picture as a data: URL, for the page to show. */
  async picture(rawId: unknown): Promise<string> {
    const png = await this.png(rawId);
    return `data:image/png;base64,${png.toString('base64')}`;
  }

  /** One signature's picture, as the PNG kept: for a run that puts it on
   *  a PDF's pages. */
  png(rawId: unknown): Promise<Buffer> {
    return this.inTurn('read', async () => {
      const id = checkId(rawId);
      const loaded = await this.load();
      const png =
        this.session.get(id)?.png ??
        (loaded.keeps && loaded.key && loaded.entries.some((e) => e.id === id)
          ? (await this.readFile(loaded.key, id))?.png
          : undefined);
      if (!png) throw new SignatureGone(GONE);
      return png;
    });
  }

  /** Keeps a new signature from what a page sent; untrusted. */
  add(raw: unknown): Promise<SignatureInfo> {
    // Checked before it waits its turn, so that what can't be kept is
    // neither held nor kept waiting.
    const checked = checkNewSignature(raw);
    if (!checked.ok) {
      return Promise.reject(new SignatureError(checked.message));
    }
    const { label, kind, png: sent, keep } = checked.value;
    return this.inTurn('save', async () => {
      const loaded = await this.load();
      if (this.count(loaded) >= MAX_SIGNATURES) throw new SignatureError(FULL);
      const made = await this.reencode(sent, MAX_ADDED_BYTES);
      const entry: SignatureEntry = {
        id: randomBytes(16).toString('hex'),
        label,
        kind,
        made: this.madeNow(loaded),
        width: made.width,
        height: made.height,
      };
      if (keep && loaded.keeps) {
        const key = await this.keyFor(loaded);
        await this.writeSealed(
          key,
          `${entry.id}${SUFFIX}`,
          packFile(entry, made.png),
        );
        const entries = [...loaded.entries, entry];
        try {
          await this.writeIndex(key, entries);
        } catch (error) {
          await this.removeFile(`${entry.id}${SUFFIX}`).catch(() => {});
          throw error;
        }
        loaded.entries = entries;
        tellChanged(this.folder, 'signature', [entry.id]);
        return { ...entry, kept: true };
      }
      this.session.set(entry.id, { entry, png: made.png });
      return { ...entry, kept: false };
    });
  }

  /** Deletes one: the index is written without it before its file goes, so
   *  a crash between the two never brings it back. One kept on this Mac is
   *  deleted through the Offlane folder first, while one is used, so it is
   *  noted there before it goes here. */
  async remove(rawId: unknown): Promise<SignatureList> {
    let note: string | null = null;
    if (this.folder && isSignatureId(rawId) && !this.session.has(rawId)) {
      try {
        // The folder deletes it here in a turn of its own; the turn below
        // then finds it gone.
        note = await deleteThrough(this.folder, 'signature', rawId, () => {});
      } catch (error) {
        if (error instanceof SignatureError) throw error;
        throw new SignatureError(FAILED.delete);
      }
    }
    const list = await this.inTurn('delete', async () => {
      const id = checkId(rawId);
      const loaded = await this.load();
      if (this.session.delete(id)) return this.listNow(loaded);
      if (loaded.keeps && loaded.key) {
        const entries = loaded.entries.filter((entry) => entry.id !== id);
        if (entries.length !== loaded.entries.length) {
          await this.writeIndex(loaded.key, entries);
          loaded.entries = entries;
          await this.removeFile(`${id}${SUFFIX}`);
        }
      }
      return this.listNow(loaded);
    });
    return note ? { ...list, folderNote: note } : list;
  }

  /**
   * Deletes every signature, those kept only until Offlane quits too, with
   * the folder and its key: for Settings › Storage. Afterwards a new key is
   * made the next time one is kept.
   */
  erase(): Promise<void> {
    return this.inTurn('delete', async () => {
      this.session.clear();
      this.unshown.clear();
      // Waits for loading under way, so it doesn't write after this.
      await this.loaded?.catch(() => null);
      this.loaded = null;
      await this.overwriteAll();
      await rm(this.deps.dir, { recursive: true, force: true });
    });
  }

  // ---- The Offlane folder

  /** Tells `told` of each signature kept or deleted from now on; null
   *  stops. */
  tellFolder(told: FolderTold | null): void {
    this.folder = told;
  }

  /** What is kept on this Mac, read; throws where it can't be read, so
   *  nothing of it is written to the folder or deleted from it. */
  private async folderLoaded(): Promise<Loaded & { keeps: true }> {
    const loaded = await this.load();
    if (!loaded.keeps) throw new SignatureError(loaded.note);
    return loaded;
  }

  /** The ids of the signatures kept on this Mac: never those kept only
   *  until Offlane quits. */
  folderIds(): Promise<string[]> {
    return this.inTurn('read', async () =>
      (await this.folderLoaded()).entries.map(({ id }) => id),
    );
  }

  /** Whether a signature is kept on this Mac. */
  folderHas(id: string): Promise<boolean> {
    return this.inTurn('read', async () =>
      (await this.folderLoaded()).entries.some((entry) => entry.id === id),
    );
  }

  /** One signature kept on this Mac, as the folder keeps it, and when it
   *  was made; null where it isn't kept, or can't be read. */
  folderRead(
    id: string,
  ): Promise<{ item: SignatureItem; changed: number } | null> {
    return this.inTurn('read', async () => {
      const loaded = await this.folderLoaded();
      if (!loaded.key || !loaded.entries.some((entry) => entry.id === id)) {
        return null;
      }
      const file = await this.readFile(loaded.key, id);
      if (!file) return null;
      const { entry, png } = file;
      return {
        item: {
          label: entry.label,
          kind: entry.kind,
          made: entry.made,
          width: entry.width,
          height: entry.height,
          png: png.toString('base64'),
        },
        changed: entry.made,
      };
    });
  }

  /**
   * Keeps a signature taken in from the Offlane folder, checked already:
   * its picture is made again from its pixels, as one a page sent is, and
   * must come to the size it said. One kept here already stays as it is.
   */
  folderTakeIn(
    id: string,
    item: Omit<SignatureItem, 'png'>,
    png: Uint8Array,
  ): Promise<void> {
    return this.inTurn('save', async () => {
      const loaded = await this.folderLoaded();
      if (loaded.entries.some((entry) => entry.id === id)) return;
      if (this.count(loaded) >= MAX_SIGNATURES) throw new SignatureError(FULL);
      const made = await this.reencode(png, MAX_SIGNATURE_BYTES);
      if (made.width !== item.width || made.height !== item.height) {
        throw new SignatureError(
          'This picture couldn’t be read. It may be damaged.',
        );
      }
      const entry: SignatureEntry = {
        id,
        label: item.label,
        kind: item.kind,
        made: item.made,
        width: made.width,
        height: made.height,
      };
      const key = await this.keyFor(loaded);
      await this.writeSealed(key, `${id}${SUFFIX}`, packFile(entry, made.png));
      const entries = [...loaded.entries, entry].sort(
        (a, b) => a.made - b.made,
      );
      try {
        await this.writeIndex(key, entries);
      } catch (error) {
        await this.removeFile(`${id}${SUFFIX}`).catch(() => {});
        throw error;
      }
      loaded.entries = entries;
      // Listed at the swap, with everything else taken in.
      this.unshown.add(id);
    });
  }

  /** Lists the signatures taken in that are put in place now, every one
   *  for null, at once. */
  folderShown(ids: ReadonlySet<string> | null): void {
    for (const id of ids ?? [...this.unshown]) this.unshown.delete(id);
  }

  /** Deletes a signature kept on this Mac; one that isn't is no matter. */
  folderRemove(id: string): Promise<void> {
    return this.inTurn('delete', async () => {
      const loaded = await this.folderLoaded();
      if (!loaded.key) return;
      const entries = loaded.entries.filter((entry) => entry.id !== id);
      if (entries.length === loaded.entries.length) return;
      await this.writeIndex(loaded.key, entries);
      loaded.entries = entries;
      this.unshown.delete(id);
      await this.removeFile(`${id}${SUFFIX}`);
    });
  }

  /** Runs `fn` after every change asked for before it. */
  private inTurn<T>(
    doing: keyof typeof FAILED,
    fn: () => Promise<T>,
  ): Promise<T> {
    const turn = this.queue.then(fn, fn);
    this.queue = turn.catch(() => {});
    return turn.catch((error: unknown) => {
      if (error instanceof SignatureError) throw error;
      // fs errors name paths: they are logged by code only, never sent on.
      console.error(
        '[signatures] Failed:',
        (error as { code?: unknown } | null)?.code ?? 'unknown',
      );
      throw new SignatureError(FAILED[doing]);
    });
  }

  /** Resolves once every change asked for is written, as the core quits. */
  written(): Promise<void> {
    return lastWrite(() => this.queue);
  }

  /** Now, but always after the newest, so that the list keeps the order
   *  they were made in even when two come in the same millisecond. */
  private madeNow(loaded: Loaded): number {
    const now = Math.floor((this.deps.now ?? Date.now)());
    const newest = Math.max(
      -1,
      ...(loaded.keeps ? loaded.entries : []).map((entry) => entry.made),
      ...[...this.session.values()].map(({ entry }) => entry.made),
    );
    return Math.max(now, newest + 1);
  }

  private count(loaded: Loaded): number {
    return (loaded.keeps ? loaded.entries.length : 0) + this.session.size;
  }

  private listNow(loaded: Loaded): SignatureList {
    const kept = loaded.keeps
      ? loaded.entries
          .filter((entry) => !this.unshown.has(entry.id))
          .map((entry) => ({ ...entry, kept: true }))
      : [];
    const session = [...this.session.values()].map(({ entry }) => ({
      ...entry,
      kept: false,
    }));
    return {
      items: [...kept, ...session].sort((a, b) => a.made - b.made),
      keeps: loaded.keeps,
      note: loaded.keeps ? null : loaded.note,
    };
  }

  /** What is on disk, read once. */
  private load(): Promise<Loaded> {
    // A read that failed (a disk error) is tried again next time.
    return (this.loaded ??= this.loadNow().catch((error: unknown) => {
      this.loaded = null;
      throw error;
    }));
  }

  private async loadNow(): Promise<Loaded> {
    const available = await this.deps.sealer.available().catch(() => false);
    if (!available) return { keeps: false, note: NO_KEYCHAIN };
    const names = await readdir(this.deps.dir).catch((error: unknown) => {
      if ((error as { code?: unknown }).code === 'ENOENT')
        return [] as string[];
      throw error;
    });
    // Half-written files from a crash are let go of.
    for (const name of names.filter((n) => n.endsWith('.tmp'))) {
      await this.removeFile(name);
    }
    const files = names.filter((name) => fileId(name) !== null);
    let wrapped: Buffer | null = null;
    if (names.includes(KEY_FILE)) wrapped = await readFile(this.file(KEY_FILE));
    if (!wrapped) {
      // Signatures without their key are as good as lost, and a new key
      // isn't made over them: the person deletes them in Settings.
      if (files.length > 0 || names.includes(INDEX_FILE)) {
        return { keeps: false, note: NO_KEY };
      }
      return { keeps: true, key: null, entries: [] };
    }
    const key = await this.unwrap(wrapped);
    if (!key) return { keeps: false, note: NO_KEY };

    // A newer Offlane's are left as they are, every one of them: nothing is
    // deleted, listed again or written.
    if (await this.anyNewer(key, names, files)) {
      return { keeps: false, note: NEWER };
    }

    // The index, or, if it can't be read, the files themselves in the order
    // they were made; one that can't be read is set aside first.
    const listed = names.includes(INDEX_FILE)
      ? await this.readIndex(key)
      : null;
    if (names.includes(INDEX_FILE) && !listed) {
      await setAside(this.file(INDEX_FILE));
    }
    const read = new Map<string, SignatureEntry>();
    for (const name of files) {
      const id = fileId(name) as string;
      if (listed && !listed.some((entry) => entry.id === id)) {
        // Not listed: deleted, with the crash before its file went, or
        // never listed, with the crash before the index was written.
        await this.removeFile(name);
        continue;
      }
      const file = await this.readFile(key, id);
      if (file) read.set(id, file.entry);
      // One that can't be read is set aside, sealed as it is.
      else await setAside(this.file(name));
    }
    const entries = (
      listed
        ? listed.filter((entry) => read.has(entry.id))
        : [...read.values()].sort((a, b) => a.made - b.made)
    ).slice(0, MAX_SIGNATURES);
    const changed =
      !listed ||
      entries.length !== listed.length ||
      entries.length !== read.size;
    if (changed) {
      for (const id of read.keys()) {
        if (!entries.some((entry) => entry.id === id)) {
          await this.removeFile(`${id}${SUFFIX}`);
        }
      }
      await this.writeIndex(key, entries);
    }
    return { keeps: true, key, entries };
  }

  /** The key, made and kept the first time a signature is. */
  private async keyFor(loaded: Loaded & { keeps: true }): Promise<Buffer> {
    if (loaded.key) return loaded.key;
    const key = randomBytes(KEY_BYTES);
    let wrapped: Buffer;
    try {
      wrapped = await this.deps.sealer.encrypt(key.toString('base64'));
    } catch {
      throw new SignatureError(
        'Your Mac’s Keychain refused to keep the key for your signatures, so this one couldn’t be kept. Untick Keep on This Mac to use it until Offlane quits.',
      );
    }
    await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
    await this.writeAtomic(KEY_FILE, wrapped);
    loaded.key = key;
    return key;
  }

  private async unwrap(wrapped: Buffer): Promise<Buffer | null> {
    try {
      const key = Buffer.from(
        await this.deps.sealer.decrypt(wrapped),
        'base64',
      );
      return key.length === KEY_BYTES ? key : null;
    } catch {
      return null;
    }
  }

  /** Whether any file here says it is in a newer form: the index by its
   *  first byte or its own number, a signature by its first byte. Each is
   *  noted. A file the disk can't read now says nothing. */
  private async anyNewer(
    key: Buffer,
    names: string[],
    files: string[],
  ): Promise<boolean> {
    let newer = false;
    if (names.includes(INDEX_FILE)) {
      const index = await readFile(this.file(INDEX_FILE)).catch(() => null);
      if (
        index &&
        judgeSealed(index, (data) => unseal(key, Buffer.from(data)), {
          marker: 'v',
        }).state === 'newer'
      ) {
        noteNewer(this.file(INDEX_FILE));
        newer = true;
      }
    }
    for (const name of files) {
      const content = await readFile(this.file(name)).catch(() => null);
      if (content && sealedNewer(content, FORMAT)) {
        noteNewer(this.file(name));
        newer = true;
      }
    }
    return newer;
  }

  private async readIndex(key: Buffer): Promise<SignatureEntry[] | null> {
    try {
      const text = unseal(key, await readFile(this.file(INDEX_FILE)));
      return parseIndex(JSON.parse(text.toString('utf8')));
    } catch {
      return null;
    }
  }

  private writeIndex(key: Buffer, entries: SignatureEntry[]): Promise<void> {
    return this.writeSealed(
      key,
      INDEX_FILE,
      Buffer.from(JSON.stringify({ v: 1, items: entries })),
    );
  }

  /** A signature's file, or null if it is missing, broken, or not the one
   *  it is named as. */
  private async readFile(
    key: Buffer,
    id: string,
  ): Promise<{ entry: SignatureEntry; png: Buffer } | null> {
    let content: Buffer;
    try {
      content = await readFile(this.file(`${id}${SUFFIX}`));
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return null;
      // The disk failed, which says nothing of the file: it is never taken
      // for a broken one, which would be deleted.
      throw error;
    }
    try {
      const file = unpackFile(unseal(key, content));
      return file?.entry.id === id ? file : null;
    } catch {
      return null;
    }
  }

  private async writeSealed(
    key: Buffer,
    name: string,
    content: Buffer,
  ): Promise<void> {
    await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
    await this.writeAtomic(name, seal(key, content));
  }

  /** Written whole or not at all, readable only by this user. */
  private async writeAtomic(name: string, content: Buffer): Promise<void> {
    const file = this.file(name);
    try {
      await writeFile(`${file}.tmp`, content, { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    } catch (error) {
      await rm(`${file}.tmp`, { force: true }).catch(() => {});
      throw error;
    }
  }

  /** Overwrites a file with zeros, then deletes it; one already gone is no
   *  matter. The disk may still keep old blocks, but they are sealed. */
  private async removeFile(name: string): Promise<void> {
    const file = this.file(name);
    try {
      const handle = await open(file, 'r+');
      try {
        const { size } = await handle.stat();
        await handle.write(Buffer.alloc(size), 0, size, 0);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch {
      // Gone already, or can't be written: it is deleted all the same.
    }
    await rm(file, { force: true });
  }

  /** Every file in the folder, overwritten, before the folder goes. */
  private async overwriteAll(): Promise<void> {
    const names = await readdir(this.deps.dir).catch(() => [] as string[]);
    for (const name of names) {
      if (name === INDEX_FILE || name === KEY_FILE || fileId(name)) {
        await this.removeFile(name);
      }
    }
  }

  private file(name: string): string {
    return path.join(this.deps.dir, name);
  }

  /** The picture re-encoded, and checked again after, when it may take at
   *  most `most` bytes. */
  private async reencode(sent: Uint8Array, most: number) {
    let made: Awaited<ReturnType<Reencode>>;
    try {
      made = await this.deps.reencode(sent);
    } catch {
      throw new SignatureError(
        'This picture couldn’t be read. It may be damaged.',
      );
    }
    const facts = pngFacts(made.png);
    if (!facts || facts.width !== made.width || facts.height !== made.height) {
      throw new SignatureError(
        'This picture couldn’t be read. It may be damaged.',
      );
    }
    if (made.png.length > most) {
      throw new SignatureError(
        'This signature is too detailed to keep. Try a smaller or simpler one.',
      );
    }
    return made;
  }
}

/**
 * A PNG made again with sharp from one a page sent, with nothing kept of
 * the original but its pixels: no text chunks, no profile, no second frame.
 * It was checked already (pngFacts, pictureOnly): nothing larger than a
 * signature can be is decoded, and only the chunks that make its picture.
 */
export const reencodePng: Reencode = async (png) => {
  const { default: sharp } = await import('sharp');
  const image = sharp(png, {
    limitInputPixels: MAX_SIGNATURE_SIDE * MAX_SIGNATURE_SIDE,
    failOn: 'error',
    animated: false,
  });
  const { format } = await image.metadata();
  if (format !== 'png') throw new Error('Not a PNG');
  const { data, info } = await image
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer({ resolveWithObject: true });
  return { png: data, width: info.width, height: info.height };
};

const checkId = (raw: unknown): string => {
  if (!isSignatureId(raw)) throw new SignatureGone(GONE);
  return raw;
};

/** The id a signature's file is named by, or null if it isn't one. */
function fileId(name: string): string | null {
  if (!name.endsWith(SUFFIX)) return null;
  const id = name.slice(0, -SUFFIX.length);
  return isSignatureId(id) ? id : null;
}

/** A file's content: its entry's length, its entry, then its picture. */
function packFile(entry: SignatureEntry, png: Buffer): Buffer {
  const meta = Buffer.from(JSON.stringify(entry));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(meta.length);
  return Buffer.concat([length, meta, png]);
}

function unpackFile(
  content: Buffer,
): { entry: SignatureEntry; png: Buffer } | null {
  if (content.length < 4) return null;
  const length = content.readUInt32BE(0);
  if (length > 4096 || content.length < 4 + length) return null;
  const entry = checkEntry(
    JSON.parse(content.subarray(4, 4 + length).toString('utf8')),
  );
  const png = content.subarray(4 + length);
  const facts = pngFacts(png);
  if (!entry || !facts) return null;
  if (facts.width !== entry.width || facts.height !== entry.height) return null;
  return { entry, png: Buffer.from(png) };
}

function seal(key: Buffer, content: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(content), cipher.final()]);
  return Buffer.concat([Buffer.of(FORMAT), iv, cipher.getAuthTag(), body]);
}

/** Throws if it was changed, or sealed with another key. */
function unseal(key: Buffer, data: Buffer): Buffer {
  if (data.length < 1 + IV_BYTES + TAG_BYTES || data[0] !== FORMAT) {
    throw new Error('Not sealed content');
  }
  const iv = data.subarray(1, 1 + IV_BYTES);
  const tag = data.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
  // The tag's length is said, though it is always cut at 16 bytes, so that
  // a shorter tag could never be taken.
  const decipher = createDecipheriv('aes-256-gcm', key, iv, {
    authTagLength: TAG_BYTES,
  });
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(data.subarray(1 + IV_BYTES + TAG_BYTES)),
    decipher.final(),
  ]);
}

// The app's one store, for tools' handlers: they run in main but are
// loaded apart from where the store is made, so it is handed here once.
let served: Pick<SignatureStore, 'png'> | null = null;

/** Gives handlers the app's store; null takes it away again. */
export function serveSignatures(store: Pick<SignatureStore, 'png'> | null) {
  served = store;
}

/** A saved signature's picture as a PNG, by its id, for a tool's run. */
export function signaturePng(id: unknown): Promise<Buffer> {
  if (!served) return Promise.reject(new SignatureError(NOT_SERVED));
  return served.png(id);
}
