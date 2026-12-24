// SPDX-License-Identifier: GPL-3.0-or-later
// Saved signatures, as main keeps them and the page asks for them: their
// names on the IPC, what the page is told of each, and the checks on what a
// page sends. A page may be hostile, so everything it sends is checked here
// for type, length and range before main does anything with it.
//
// No Electron, Node, React or engine import: main, the preload, the page and
// the unit tests load it.

export const SIGNATURES_IPC = {
  /** page → main: every signature kept, and where they are kept. */
  list: 'signatures:list',
  /** page → main: one signature's picture, as a data: URL. */
  picture: 'signatures:picture',
  /** page → main: keep a new signature. */
  add: 'signatures:add',
  /** page → main: delete one. */
  remove: 'signatures:remove',
} as const;

/** How a signature was made: drawn, typed in a hand face, or from a picture. */
export type SignatureKind = 'drawn' | 'typed' | 'picture';

export const signatureKinds: readonly SignatureKind[] = [
  'drawn',
  'typed',
  'picture',
];

/** What the page is told of one signature: never its picture, which it asks
 *  for by id when it shows it. */
export interface SignatureInfo {
  id: string;
  label: string;
  kind: SignatureKind;
  /** When it was made, in ms since 1970. */
  made: number;
  /** Its picture's size in pixels. */
  width: number;
  height: number;
  /** Kept on this Mac; false when it lasts only until Offlane quits. */
  kept: boolean;
}

/** Every signature, newest last, and whether new ones can be kept on this
 *  Mac. `note` says plainly why not, when they can't. */
export interface SignatureList {
  items: SignatureInfo[];
  keeps: boolean;
  note: string | null;
  /** After a deletion: says so where it couldn't be noted for the Offlane
   *  folder. It is deleted all the same. */
  folderNote?: string;
}

/** What is sent to keep a new signature. */
export interface NewSignature {
  label: string;
  kind: SignatureKind;
  /** The picture, as a PNG the page made, of at most MAX_SENT_BYTES. Over
   *  the socket, where a client sends only JSON, it is standard base64 text,
   *  padded; in the same process it may also be its bytes. It is never kept
   *  as it came. */
  png: string | Uint8Array;
  /** "Keep on this Mac": otherwise it lasts until Offlane quits. */
  keep: boolean;
}

/** A new signature whose shape was checked, its picture as bytes. */
export type CheckedSignature = Omit<NewSignature, 'png'> & { png: Uint8Array };

/** What the main window's preload exposes as `window.signatures`. */
export interface SignaturesApi {
  list(): Promise<SignatureList>;
  picture(id: string): Promise<string>;
  add(signature: NewSignature): Promise<SignatureInfo>;
  remove(id: string): Promise<SignatureList>;
}

/** The most signatures kept at once, kept on this Mac or not. */
export const MAX_SIGNATURES = 12;
/** The most a kept picture may take, once re-encoded. */
export const MAX_SIGNATURE_BYTES = 1024 * 1024;
/** The most a page may send. As base64, which is a third longer, it fits in
 *  one message to the core (1 MiB) with room for the longest label taken,
 *  so no picture that is allowed can break the connection. */
export const MAX_SENT_BYTES = 760 * 1024;
/** The most a new one may take once re-encoded, which can make it larger:
 *  shown, it comes back as base64 in one message too. One kept before, or
 *  taken in from the Offlane folder, may take MAX_SIGNATURE_BYTES. */
export const MAX_ADDED_BYTES = MAX_SENT_BYTES;
/** The longest base64 text a picture of MAX_SENT_BYTES is written as. */
export const MAX_SENT_TEXT = Math.ceil(MAX_SENT_BYTES / 3) * 4;
/** Said of a picture larger than that. */
export const PICTURE_TOO_LARGE = 'This picture is too large to keep.';
/** The widest or tallest a picture may be, in pixels: a signature drawn at
 *  twice the size of the widest sheet, with room to spare. */
export const MAX_SIGNATURE_SIDE = 4096;
/** The longest a label is kept, in characters. */
export const MAX_LABEL = 40;

/** A signature's id: random, and nothing else. */
export const isSignatureId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);

/**
 * A label from untrusted text, or null if it isn't text. Control characters,
 * line breaks and the marks that turn text around are taken out, spaces run
 * together, and it is cut to MAX_LABEL characters. Empty, it is named after
 * its kind.
 */
export function checkLabel(raw: unknown, kind: SignatureKind): string | null {
  if (typeof raw !== 'string' || raw.length > 1000) return null;
  const clean = raw
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const label = [...clean].slice(0, MAX_LABEL).join('').trim();
  return label || defaultLabel[kind];
}

const defaultLabel: Record<SignatureKind, string> = {
  drawn: 'Signature',
  typed: 'Typed Signature',
  picture: 'Signature Picture',
};

export const isSignatureKind = (value: unknown): value is SignatureKind =>
  signatureKinds.includes(value as SignatureKind);

/** What a PNG's header says of it, read without decoding it. */
export interface PngFacts {
  width: number;
  height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * A PNG's size from its first chunk, or null if the bytes aren't a PNG of a
 * size a signature can be: an SVG, a JPEG or anything else is refused here,
 * before anything decodes it.
 */
export function pngFacts(bytes: Uint8Array): PngFacts | null {
  if (bytes.length < 33) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The first chunk must be IHDR, 13 bytes long.
  if (view.getUint32(8) !== 13) return null;
  const type = String.fromCharCode(...bytes.subarray(12, 16));
  if (type !== 'IHDR') return null;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width < 1 || height < 1) return null;
  if (width > MAX_SIGNATURE_SIDE || height > MAX_SIGNATURE_SIDE) return null;
  return { width, height };
}

/** The chunks a signature's picture is made of: its header, palette,
 *  transparency, pixels and end. */
const PICTURE_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);

/**
 * The PNG with only the chunks that make its picture, or null if its chunks
 * don't add up. Text, profiles, EXIF, animation and anything unknown are
 * left out before the picture is decoded, so none of them is read at all:
 * compressed text could otherwise grow far past what was sent.
 */
export function pictureOnly(bytes: Uint8Array): Uint8Array | null {
  if (!pngFacts(bytes)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kept: Uint8Array[] = [bytes.subarray(0, PNG_SIGNATURE.length)];
  let at = PNG_SIGNATURE.length;
  let ended = false;
  while (at + 12 <= bytes.length) {
    const length = view.getUint32(at);
    const end = at + 12 + length;
    if (length > 0x7fffffff || end > bytes.length) return null;
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (PICTURE_CHUNKS.has(type)) kept.push(bytes.subarray(at, end));
    at = end;
    if (type === 'IEND') {
      ended = true;
      break;
    }
  }
  if (!ended) return null;
  const out = new Uint8Array(kept.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of kept) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Base64 characters, whose last group is padded and leaves no stray bits,
 *  so each text stands for its own bytes alone. */
const BASE64 = /^[A-Za-z0-9+/]*(?:[AQgw]==|[AEIMQUYcgkosw048]=)?$/;

/** The bytes padded base64 text holds, or null where it isn't that. */
function bytesOf(text: string): Uint8Array | null {
  if (text.length % 4 !== 0 || !BASE64.test(text)) return null;
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * A new signature from what a page sent, or a sentence saying what is wrong
 * with it. Only the shape is checked here; main re-encodes the picture.
 */
export function checkNewSignature(
  raw: unknown,
): { ok: true; value: CheckedSignature } | { ok: false; message: string } {
  const bad = { ok: false as const, message: 'This signature can’t be kept.' };
  const tooLarge = { ok: false as const, message: PICTURE_TOO_LARGE };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return bad;
  const { label, kind, png, keep } = raw as Record<string, unknown>;
  if (!isSignatureKind(kind) || typeof keep !== 'boolean') return bad;
  const checked = checkLabel(label, kind);
  if (checked === null) return bad;
  // Text past the limit is refused before any of it is decoded.
  if (typeof png === 'string' && png.length > MAX_SENT_TEXT) return tooLarge;
  const bytes = typeof png === 'string' ? bytesOf(png) : png;
  if (!(bytes instanceof Uint8Array)) return bad;
  if (bytes.length > MAX_SENT_BYTES) return tooLarge;
  const picture = pictureOnly(bytes);
  if (!picture) {
    return {
      ok: false,
      message: `A signature must be a PNG picture, at most ${MAX_SIGNATURE_SIDE.toLocaleString('en-GB')} pixels across.`,
    };
  }
  return { ok: true, value: { label: checked, kind, png: picture, keep } };
}

/** One signature as the index on disk lists it. */
export type SignatureEntry = Omit<SignatureInfo, 'kept'>;

/** An entry from what was read from disk, or null if it isn't one. */
export function checkEntry(raw: unknown): SignatureEntry | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const { id, label, kind, made, width, height } = raw as Record<
    string,
    unknown
  >;
  if (!isSignatureId(id) || !isSignatureKind(kind)) return null;
  if (typeof label !== 'string' || checkLabel(label, kind) !== label) {
    return null;
  }
  if (typeof made !== 'number' || !Number.isSafeInteger(made) || made < 0) {
    return null;
  }
  const side = (value: unknown): value is number =>
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_SIGNATURE_SIDE;
  if (!side(width) || !side(height)) return null;
  return { id, label, kind, made, width, height };
}

/** The index's entries from what was read from disk, or null if it isn't
 *  an index this version can read. An entry that isn't one is left out, as
 *  is a second with the same id, and any past the limit. */
export function parseIndex(raw: unknown): SignatureEntry[] | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { v, items } = raw as Record<string, unknown>;
  if (v !== 1 || !Array.isArray(items)) return null;
  const seen = new Set<string>();
  const entries: SignatureEntry[] = [];
  for (const item of items) {
    const entry = checkEntry(item);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
    if (entries.length === MAX_SIGNATURES) break;
  }
  return entries;
}
