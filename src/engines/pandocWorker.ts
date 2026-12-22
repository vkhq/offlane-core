// SPDX-License-Identifier: GPL-3.0-or-later
//
// The work of the document converter's worker: pandoc, built as
// WebAssembly, run on one document at a time in a folder main made for it
// (see pandoc.ts). It runs in a process of its own (pandocWorkerMain.ts),
// so a conversion that crashes, or takes all the memory it is allowed,
// takes only that process with it, and main can stop one that runs too
// long.
//
// What pandoc may do is decided here, not by main or the document:
// - The options are fixed for each pair of kinds: which reader and writer,
//   the file names, a standalone file where a kind needs one, and pandoc's
//   own sandbox, so it reads nothing but its input and fetches nothing.
// - The pictures a text document links to are never read by pandoc. Asked
//   to find them, it reads the document into its own format, and this file
//   answers the names of the pictures in it, those of `<img>` tags written
//   into it as HTML included. main reads and checks those it may, and
//   copies them into the folder; this file then puts each into the
//   document as data, as many times as one budget allows, so pandoc,
//   still in its sandbox, writes them into a kind that holds them.
// - It sees one folder, the job's, as "/": WebAssembly reaches no other
//   file, and has no network at all.
// - Its memory has a ceiling, written into the module itself, and its
//   runtime is told to stop a little below it, so a document too big fails
//   in words rather than taking the Mac's memory.
// - Its program is read here and checked against the SHA-256 main gives
//   before it is compiled: what runs is what was checked.
//
// pandoc says what went wrong in its own words, which can quote the
// document or name a path. They never leave this file: main is told only
// the kind of failure.
//
// No Electron import: tests run this in their own process, with a fake
// program, or the real one on a Node that can run it.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { WASI } from 'node:wasi';

import {
  type DocumentConvertFrom,
  type DocumentConvertTo,
  PICTURES_BESIDE,
  isDocumentConvertFrom,
  isDocumentConvertTo,
} from '../../shared/documentFormats';
import { imgTags } from '../pdf/worker/linked';

/** A picture main put in the conversion's folder for pandoc to write in:
 *  the name the document links it by, the name of its copy, and its
 *  type. */
export type LinkedPicture = { target: string; name: string; type: string };

/** The types of the pictures put into a document, by what main found its
 *  bytes to be. */
export const LINKED_PICTURE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/bmp',
  'image/tiff',
  'image/webp',
  'image/svg+xml',
] as const;

/** The kinds read whose pictures are linked, not held inside. */
export const LINKS_PICTURES: readonly DocumentConvertFrom[] = [
  'md',
  'html',
  'rst',
  'org',
  'tex',
];

/** The kinds made that hold their pictures inside. */
export const HOLDS_PICTURES: readonly DocumentConvertTo[] = [
  'docx',
  'odt',
  'rtf',
  'epub',
];

/** The most pictures found in a document that are answered, and the
 *  longest name of one. */
export const MAX_LINKED_PICTURES = 500;
export const MAX_TARGET_LENGTH = 4096;

/** The most pandoc's reading of a document may take, in bytes, for its
 *  pictures to be looked for in it. */
export const MAX_READ_DOCUMENT_BYTES = 128 * 1024 * 1024;

/** The name of a picture's copy in the conversion's folder. */
export const linkedPictureName = (index: number) => `picture-${index}`;

/** What pandoc's reading of the document is called in its folder, and the
 *  same with the pictures put in. */
const READ_DOCUMENT = 'document.json';
const LINKED_DOCUMENT = 'linked.json';

/** A file to read, with the hash it must have. */
export type FileRef = { path: string; sha256: string };

/** main → worker: convert the input in `folder` from `from` to `to`. */
export type ConvertRequest = {
  type: 'convert';
  id: number;
  /** The program, pandoc.wasm. */
  wasm: FileRef;
  /** The conversion's own folder, holding its input (see inputName). */
  folder: string;
  from: DocumentConvertFrom;
  to: DocumentConvertTo;
  /** The name of the folder pictures are put in, inside `folder`, for the
   *  kinds made with their pictures beside them; null for the others. */
  pictures: string | null;
  /** What an HTML page is called, in its title bar: the name it is saved
   *  under. */
  title: string | null;
  /** The most memory the program may have, in MiB. */
  memoryMiB: number;
  /** Pictures the document links to: null to convert it as it is; 'find'
   *  to read it, make nothing, and answer the pictures it links to; or the
   *  pictures main put in the folder, to convert what was read, with
   *  them, after a 'find' in the same folder. None, where it links some
   *  and none could be brought: what was read is still what is converted,
   *  so those left out are each said once. */
  links: 'find' | LinkedPicture[] | null;
};

/** Why a conversion failed: the document couldn't be read, it needed more
 *  memory than allowed, the program isn't as downloaded, or anything
 *  else. */
export type ConvertFailure = 'unreadable' | 'too-big' | 'damaged' | 'failed';

/** worker → main. A 'find' is answered with the names its pictures are
 *  linked by, as written; null if the document was too long to look
 *  through. */
export type ConvertAnswer =
  /** Done; `trimmed` when pictures put in were left out to keep it small. */
  | { type: 'done'; id: number; trimmed?: true }
  | { type: 'links'; id: number; targets: string[] | null }
  | { type: 'failed'; id: number; code: ConvertFailure };

/** The memory a conversion may be given, in MiB: from enough for a short
 *  document to most of what WebAssembly can address. */
export const LEAST_MEMORY_MIB = 256;
export const MOST_MEMORY_MIB = 3584;

/** pandoc's reader for each kind read. Plain text has none of its own:
 *  main hands it over as pandoc's own document format (JSON), so nothing
 *  in it is taken for markup. */
const READERS: Record<DocumentConvertFrom, string> = {
  docx: 'docx',
  odt: 'odt',
  rtf: 'rtf',
  html: 'html',
  md: 'markdown',
  epub: 'epub',
  txt: 'json',
  ipynb: 'ipynb',
  rst: 'rst',
  org: 'org',
  tex: 'latex',
};

/** pandoc's writer for each kind made. */
const WRITERS: Record<DocumentConvertTo, string> = {
  docx: 'docx',
  odt: 'odt',
  rtf: 'rtf',
  html: 'html5',
  md: 'markdown',
  epub: 'epub3',
  txt: 'plain',
};

/** Kinds that are only a fragment unless pandoc is asked for a whole
 *  file (the others are always whole, or have no such thing). */
const STANDALONE: readonly DocumentConvertTo[] = ['html', 'rtf'];

/** The input's name in the conversion's folder. */
export const inputName = (from: DocumentConvertFrom) =>
  `input.${from === 'txt' ? 'json' : from}`;

/** The output's name in the conversion's folder. */
export const outputName = (to: DocumentConvertTo) => `output.${to}`;

/** The files pandoc's build reads and writes in its folder in place of
 *  the process's own streams, and the list of its warnings. */
const STREAMS = ['stdin', 'stdout', 'stderr', 'warnings'];

/** What pandoc is asked to do, as its defaults files say it. */
export function pandocOptions(
  request: ConvertRequest,
): Record<string, unknown> {
  if (request.links === 'find') {
    // The document only read, into pandoc's own format: never written as
    // anything, so nothing is put anywhere.
    return {
      from: READERS[request.from],
      to: 'json',
      'input-files': [inputName(request.from)],
      'output-file': READ_DOCUMENT,
      sandbox: true,
    };
  }
  return {
    // With its pictures, the document as read before, in pandoc's own
    // format.
    ...(request.links === null
      ? {
          from: READERS[request.from],
          'input-files': [inputName(request.from)],
        }
      : { from: 'json', 'input-files': [LINKED_DOCUMENT] }),
    to: WRITERS[request.to],
    'output-file': outputName(request.to),
    // Reads its input and nothing else: no file the document names, and
    // no address on the web.
    sandbox: true,
    ...(STANDALONE.includes(request.to) && { standalone: true }),
    ...(request.pictures !== null && { 'extract-media': request.pictures }),
    // Metadata given here is taken as plain words, never as markup.
    ...(request.title !== null && { metadata: { pagetitle: request.title } }),
  };
}

/** The arguments pandoc's runtime starts with: the heap pandoc's own
 *  JavaScript asks for, and a ceiling a quarter below the memory's, so
 *  the runtime says it has run out before the memory itself does. */
export const runtimeArgs = (memoryMiB: number) => [
  'pandoc.wasm',
  '+RTS',
  '-H64m',
  `-M${Math.floor((memoryMiB * 3) / 4)}m`,
  '-RTS',
];

/** A file or program that isn't what main said it is. */
class Damaged extends Error {}

/** Reads `ref`, refusing it unless its bytes have its hash. */
export async function readChecked(ref: FileRef): Promise<Buffer> {
  const bytes = await readFile(ref.path).catch(() => {
    throw new Damaged();
  });
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== ref.sha256) throw new Damaged();
  return bytes;
}

const PAGE_BYTES = 65_536;

/** An unsigned LEB128 number, as WebAssembly writes them. */
function leb(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  do {
    let byte = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest > 0) byte |= 0x80;
    bytes.push(byte);
  } while (rest > 0);
  return Buffer.from(bytes);
}

/**
 * `wasm` with its memory given a ceiling of `pages`: the module's one
 * memory section is written again, with the same least size and the
 * ceiling (or its own, if lower). Anything else about the module stays
 * byte for byte. A module that isn't laid out as expected (no memory of
 * its own, more than one, or a 64-bit one) is refused, as is one a
 * ceiling can't be put on.
 */
export function withMemoryCeiling(
  wasm: Uint8Array,
  pages: number,
): Buffer<ArrayBuffer> {
  const bytes = Buffer.from(wasm.buffer, wasm.byteOffset, wasm.byteLength);
  if (
    bytes.length < 8 ||
    bytes.readUInt32LE(0) !== 0x6d736100 ||
    bytes.readUInt32LE(4) !== 1
  ) {
    throw new Damaged();
  }
  let at = 8;
  const read = () => {
    let value = 0;
    let scale = 1;
    for (let count = 0; count < 5; count += 1) {
      if (at >= bytes.length) throw new Damaged();
      const byte = bytes[at++];
      value += (byte & 0x7f) * scale;
      if ((byte & 0x80) === 0) return value;
      scale *= 128;
    }
    throw new Damaged();
  };
  const pieces: Buffer[] = [bytes.subarray(0, 8)];
  let memories = 0;
  while (at < bytes.length) {
    const start = at;
    const id = bytes[at++];
    const size = read();
    const body = at;
    const end = body + size;
    if (end > bytes.length) throw new Damaged();
    if (id === 5) {
      memories += 1;
      if (read() !== 1) throw new Damaged();
      const flags = bytes[at++];
      // 64-bit memories (0x04) aren't expected; anything unknown isn't.
      if ((flags & ~0x03) !== 0) throw new Damaged();
      const least = read();
      const ceiling = flags & 0x01 ? Math.min(read(), pages) : pages;
      if (at !== end || least > ceiling) throw new Damaged();
      const section = Buffer.concat([
        leb(1),
        Buffer.from([flags | 0x01]),
        leb(least),
        leb(ceiling),
      ]);
      pieces.push(Buffer.from([5]), leb(section.length), section);
    } else {
      pieces.push(bytes.subarray(start, end));
    }
    at = end;
  }
  if (memories !== 1) throw new Damaged();
  return Buffer.concat(pieces);
}

/** What is used of pandoc's build. */
type PandocExports = {
  memory: WebAssembly.Memory;
  __wasm_call_ctors: () => void;
  malloc: (bytes: number) => number;
  hs_init_with_rtsopts: (argc: number, argv: number) => void;
  convert: (options: number, length: number) => void;
};

/** How much of pandoc's own words is read to tell a failure's kind. */
const READ_WORDS = 4096;

/** The start of `file`, read without following a link. */
async function startOfFile(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const start = Buffer.alloc(READ_WORDS);
    const { bytesRead } = await handle.read(start, 0, READ_WORDS, 0);
    return start.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close().catch(() => {});
  }
}

/** What the worker does with each request, one at a time. */
export class PandocService {
  /** The compiled program, by its hash and memory ceiling. */
  private compiled: { key: string; module: WebAssembly.Module } | null = null;

  /** Answers `request`; never throws. */
  async handle(request: ConvertRequest): Promise<ConvertAnswer> {
    try {
      let trimmed = false;
      if (request.links !== null && request.links !== 'find') {
        ({ trimmed } = await putPictures(request.folder, request.links));
      }
      await this.convert(request);
      if (request.links === 'find') {
        return {
          type: 'links',
          id: request.id,
          targets: await findPictures(request.folder),
        };
      }
      return { type: 'done', id: request.id, ...(trimmed && { trimmed }) };
    } catch (error) {
      return {
        type: 'failed',
        id: request.id,
        code:
          error instanceof Damaged
            ? 'damaged'
            : error instanceof Failure
              ? error.code
              : 'failed',
      };
    }
  }

  /** The program, compiled once with its memory ceiling, from a file
   *  with this hash. */
  private async load(
    wasm: FileRef,
    memoryMiB: number,
  ): Promise<WebAssembly.Module> {
    const key = `${wasm.sha256}:${memoryMiB}`;
    if (this.compiled?.key === key) return this.compiled.module;
    // Let go of a build no longer used before the next is compiled.
    this.compiled = null;
    const bytes = withMemoryCeiling(
      await readChecked(wasm),
      (memoryMiB * 1024 * 1024) / PAGE_BYTES,
    );
    const module = await WebAssembly.compile(bytes).catch(() => {
      throw new Damaged();
    });
    this.compiled = { key, module };
    return module;
  }

  private async convert(request: ConvertRequest): Promise<void> {
    const module = await this.load(request.wasm, request.memoryMiB);
    const { folder } = request;
    // Made new, so none of them is a link to somewhere else; a second run
    // in the folder (after a 'find') starts with them empty again.
    for (const name of STREAMS) {
      await rm(path.join(folder, name), { force: true });
      await writeFile(path.join(folder, name), '', { flag: 'wx' });
    }
    const args = runtimeArgs(request.memoryMiB);
    const wasi = new WASI({
      version: 'preview1',
      args,
      env: {},
      preopens: { '/': folder },
      returnOnExit: true,
    });
    const instance = await WebAssembly.instantiate(
      module,
      wasi.getImportObject() as WebAssembly.Imports,
    );
    const pandoc = instance.exports as unknown as PandocExports;
    // The memory the runtime stops at (see runtimeArgs): a run that ends
    // past it ran out.
    const ranOut = () =>
      (pandoc.memory?.buffer.byteLength ?? 0) >=
      Math.floor((request.memoryMiB * 3) / 4) * 1024 * 1024;
    try {
      // A library ("reactor") whose _start is never needed: WASI is given
      // its memory alone, and its constructors are run, as pandoc's own
      // JavaScript does.
      wasi.initialize({ exports: { memory: pandoc.memory } });
      pandoc.__wasm_call_ctors();
      const strings = args.map((arg) => this.put(pandoc, `${arg}\0`));
      const argv = pandoc.malloc(4 * (args.length + 1));
      const argc = pandoc.malloc(4);
      const argvAt = pandoc.malloc(4);
      const view = new DataView(pandoc.memory.buffer);
      strings.forEach((at, index) =>
        view.setUint32(argv + 4 * index, at, true),
      );
      view.setUint32(argv + 4 * args.length, 0, true);
      view.setUint32(argc, args.length, true);
      view.setUint32(argvAt, argv, true);
      pandoc.hs_init_with_rtsopts(argc, argvAt);
      const options = JSON.stringify(pandocOptions(request));
      const at = this.put(pandoc, options);
      pandoc.convert(at, Buffer.byteLength(options));
    } catch {
      // Out of memory, or anything else that stopped it part way: its
      // runtime ending the process, or a trap.
      throw new Failure(ranOut() ? 'too-big' : 'failed');
    }
    // pandoc's convert says it failed only by writing to its stderr.
    const said = await startOfFile(path.join(folder, 'stderr')).catch(() => '');
    if (said.trim() !== '') {
      throw new Failure(
        ranOut() || /out of memory|heap/i.test(said) ? 'too-big' : 'unreadable',
      );
    }
  }

  /** Copies `text` into pandoc's memory, giving where. */
  private put(pandoc: PandocExports, text: string): number {
    const bytes = Buffer.from(text, 'utf8');
    const at = pandoc.malloc(bytes.length);
    new Uint8Array(pandoc.memory.buffer, at, bytes.length).set(bytes);
    return at;
  }
}

/** Reads `name` in `folder` whole, without following a link; null if it
 *  isn't a file, or is longer than `most` bytes. */
async function readInFolder(
  folder: string,
  name: string,
  most: number,
): Promise<Buffer | null> {
  const handle = await open(
    path.join(folder, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > most) return null;
    return await handle.readFile();
  } finally {
    await handle.close().catch(() => {});
  }
}

/** An Image in pandoc's own format, whose target can be read and
 *  changed: `{"t":"Image","c":[attributes, words, [target, title]]}`. */
type ImageNode = { t: 'Image'; c: [unknown, unknown, [string, unknown]] };

const isImage = (node: unknown): node is ImageNode => {
  const image = node as ImageNode;
  return (
    image.t === 'Image' &&
    Array.isArray(image.c) &&
    image.c.length === 3 &&
    Array.isArray(image.c[2]) &&
    typeof image.c[2][0] === 'string'
  );
};

/** HTML written as it is into the document, as Markdown keeps an `<img>`
 *  tag: `{"t":"RawInline","c":["html", text]}`, or a RawBlock. */
type RawHtml = { t: 'RawInline' | 'RawBlock'; c: [string, string] };

const isRawHtml = (node: unknown): node is RawHtml => {
  const raw = node as RawHtml;
  return (
    (raw.t === 'RawInline' || raw.t === 'RawBlock') &&
    Array.isArray(raw.c) &&
    raw.c.length === 2 &&
    typeof raw.c[0] === 'string' &&
    /^html/i.test(raw.c[0]) &&
    typeof raw.c[1] === 'string'
  );
};

/** What a picture is linked by, kept within what is answered. */
const usableTarget = (target: string | undefined): target is string =>
  target !== undefined &&
  target.length > 0 &&
  target.length <= MAX_TARGET_LENGTH &&
  !target.includes('\0');

/** The `<img>` tags in raw HTML that name a picture, with its name. */
const rawPictures = (raw: RawHtml) =>
  imgTags(raw.c[1])
    .map((attributes) => ({ attributes, src: attributes.get('src')?.trim() }))
    .filter(
      (tag): tag is { attributes: ReadonlyMap<string, string>; src: string } =>
        usableTarget(tag.src),
    );

/** Somewhere a node of a document is held: the list or object holding it,
 *  and its place there, so it can be replaced. */
type Place = {
  holder: Record<string, unknown> | unknown[];
  key: string | number;
};

/** Calls `visit` with each node of `document` that `wanted` picks, in its
 *  order, however deeply nested, with where it is held. What is inside a
 *  node is looked through too unless `visit` answers false. Walked from a
 *  list of its own rather than by calling itself, so a deep document
 *  never runs out of stack, and a child at a time, as a long one's lists
 *  have more than a call can be given at once. */
function eachNode<Node>(
  document: unknown,
  wanted: (node: unknown) => node is Node,
  visit: (node: Node, place: Place) => boolean | void,
) {
  const stack: {
    node: unknown;
    holder: Place['holder'] | null;
    key: string | number;
  }[] = [{ node: document, holder: null, key: 0 }];
  while (stack.length > 0) {
    const { node, holder, key } = stack.pop()!;
    if (typeof node !== 'object' || node === null) continue;
    if (holder && wanted(node) && visit(node, { holder, key }) === false) {
      continue;
    }
    // Last first, so they are taken from the list in the document's order.
    if (Array.isArray(node)) {
      for (let at = node.length - 1; at >= 0; at -= 1) {
        stack.push({ node: node[at], holder: node, key: at });
      }
    } else {
      const fields = Object.entries(node);
      for (let at = fields.length - 1; at >= 0; at -= 1) {
        const [name, child] = fields[at];
        stack.push({
          node: child,
          holder: node as Record<string, unknown>,
          key: name,
        });
      }
    }
  }
}

const isPicture = (node: unknown): node is ImageNode | RawHtml =>
  isImage(node) || isRawHtml(node);

/** Calls `visit` with each Image and piece of raw HTML in `document`, in
 *  its order, with where it is held. Raw HTML is never looked inside. */
function eachPicture(
  document: unknown,
  visit: (node: ImageNode | RawHtml, place: Place) => void,
) {
  eachNode(document, isPicture, (node, place) => {
    visit(node, place);
    return !isRawHtml(node);
  });
}

/** A Figure in pandoc's own format, as a picture alone in its paragraph
 *  is read: `{"t":"Figure","c":[attributes, [short caption, caption],
 *  blocks]}`. */
type FigureNode = {
  t: 'Figure';
  c: [unknown, [unknown, unknown[]], unknown[]];
};

const isFigure = (node: unknown): node is FigureNode => {
  const figure = node as FigureNode;
  return (
    figure.t === 'Figure' &&
    Array.isArray(figure.c) &&
    figure.c.length === 3 &&
    Array.isArray(figure.c[1]) &&
    Array.isArray(figure.c[1][1]) &&
    Array.isArray(figure.c[2])
  );
};

/** The one thing a list of blocks holds, if it is one paragraph holding
 *  one thing; undefined otherwise. */
function onlyInline(blocks: unknown[]): unknown {
  const [block] = blocks as { t?: unknown; c?: unknown }[];
  if (blocks.length !== 1 || typeof block !== 'object' || block === null) {
    return undefined;
  }
  if (block.t !== 'Plain' && block.t !== 'Para') return undefined;
  return Array.isArray(block.c) && block.c.length === 1
    ? block.c[0]
    : undefined;
}

/** Whether a picture's target is data written into the document, which
 *  pandoc reads in its sandbox; any other it leaves out. */
const isData = (target: string) => /^data:/i.test(target);

/**
 * Makes each figure in `document` whose picture pandoc will leave out,
 * and whose caption is that picture's own words, a paragraph of those
 * words. A picture left out is written as its words, and a figure writes
 * its caption under it: the same words twice, where the person wrote them
 * once. A figure whose caption says something else, or whose picture has
 * no words, is left as it is.
 */
function sayLeftOutOnce(document: unknown) {
  eachNode(document, isFigure, (figure, { holder, key }) => {
    const [, [, caption], body] = figure.c;
    const picture = onlyInline(body);
    if (!isImage(picture) || isData(picture.c[2][0])) return;
    const words = picture.c[1];
    if (!Array.isArray(words) || words.length === 0) return;
    const captioned =
      caption.length === 1 ? (caption[0] as { c?: unknown }) : null;
    if (JSON.stringify(captioned?.c) !== JSON.stringify(words)) return;
    (holder as Record<string | number, unknown>)[key] = { t: 'Para', c: words };
    return false;
  });
}

/** pandoc's reading of the document in `folder`, parsed; null if it is
 *  too long to look through. */
async function readDocument(folder: string): Promise<unknown> {
  const bytes = await readInFolder(
    folder,
    READ_DOCUMENT,
    MAX_READ_DOCUMENT_BYTES,
  );
  if (!bytes) return null;
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
}

/** The names the pictures in pandoc's reading of the document are linked
 *  by, as written, each once, in its order: its pictures', and those of
 *  the `<img>` tags written into it as HTML. At most MAX_LINKED_PICTURES
 *  of them, and none longer than MAX_TARGET_LENGTH. Null if it is too
 *  long to look through. */
export async function findPictures(folder: string): Promise<string[] | null> {
  const document = await readDocument(folder);
  if (document === null) return null;
  const targets = new Set<string>();
  const add = (target: string | undefined) => {
    if (targets.size < MAX_LINKED_PICTURES && usableTarget(target)) {
      targets.add(target);
    }
  };
  eachPicture(document, (node) => {
    if (isImage(node)) add(node.c[2][0]);
    else for (const { src } of rawPictures(node)) add(src);
  });
  return [...targets];
}

/** The most bytes one picture put into a document may have. */
export const MAX_LINKED_PICTURE_BYTES = 32 * 1024 * 1024;

/** The most bytes of pictures put into one document, counted each time a
 *  picture is shown: each is put in as text, a third bigger, and the
 *  converter's memory has a ceiling. */
export const MAX_LINKED_BYTES = 64 * 1024 * 1024;

/** Whether `html` holds only tags and spaces: each `<` read to the next
 *  `>`. Walked once, as a pattern tried from every `<` with no `>` after
 *  it would take as long as the text's length squared. */
function onlyTags(html: string): boolean {
  let at = 0;
  for (;;) {
    const lt = html.indexOf('<', at);
    if (html.slice(at, lt === -1 ? undefined : lt).trim() !== '') return false;
    if (lt === -1) return true;
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) return false;
    at = gt + 1;
  }
}

/** An `<img>` tag as a picture of pandoc's own: its size, words and title
 *  kept, its target the data put in. */
function imageOf(attributes: ReadonlyMap<string, string>, target: string) {
  const sizes: [string, string][] = [];
  for (const name of ['width', 'height']) {
    const value = attributes.get(name)?.trim();
    if (value && /^[0-9.]+(px|%|cm|mm|in|pt|em)?$/i.test(value)) {
      sizes.push([name, value]);
    }
  }
  const alt = attributes.get('alt')?.trim() ?? '';
  return {
    t: 'Image',
    c: [
      ['', [], sizes],
      alt ? [{ t: 'Str', c: alt }] : [],
      [target, attributes.get('title') ?? ''],
    ],
  };
}

/**
 * Writes pandoc's reading of the document in `folder` again, as the file
 * it then converts, with each picture `linked` names put in as data in
 * place of its link, and each `<img>` written as HTML that names one made
 * a picture of pandoc's own, as HTML is left out of the kinds that hold
 * their pictures. Every time a picture is shown counts against one
 * budget of MAX_LINKED_BYTES; past it, the rest are left linked, which
 * pandoc leaves out, as is a picture whose copy is gone or isn't a file.
 * A figure whose picture is left out says its words once, not again as
 * its caption. Says whether any were left out for the budget.
 */
export async function putPictures(
  folder: string,
  linked: LinkedPicture[],
): Promise<{ trimmed: boolean }> {
  const document = await readDocument(folder);
  if (document === null) throw new Failure('failed');
  const data = new Map<string, { uri: string; bytes: number }>();
  // Each copy is read and written as text once, however many names link
  // to it, so a picture linked by hundreds of spellings is held once.
  const copies = new Map<string, { uri: string; bytes: number } | null>();
  for (const picture of linked) {
    const key = `${picture.name}\0${picture.type}`;
    let put = copies.get(key);
    if (put === undefined) {
      const bytes = await readInFolder(
        folder,
        picture.name,
        MAX_LINKED_PICTURE_BYTES,
      );
      put = bytes && {
        uri: `data:${picture.type};base64,${bytes.toString('base64')}`,
        bytes: bytes.length,
      };
      copies.set(key, put);
    }
    if (put) data.set(picture.target, put);
  }
  let room = MAX_LINKED_BYTES;
  let trimmed = false;
  /** The data for `target`, if it was brought and there is room. */
  const take = (target: string) => {
    const put = data.get(target);
    if (!put) return null;
    if (put.bytes > room) {
      trimmed = true;
      return null;
    }
    room -= put.bytes;
    return put.uri;
  };
  eachPicture(document, (node, { holder, key }) => {
    if (isImage(node)) {
      const uri = take(node.c[2][0]);
      if (uri !== null) node.c[2][0] = uri;
      return;
    }
    const images = rawPictures(node).flatMap(({ attributes, src }) => {
      const uri = take(src);
      return uri === null ? [] : [imageOf(attributes, uri)];
    });
    if (images.length === 0) return;
    // In place of the HTML, which Word and the others leave out: whole
    // when it is only tags, as `<p align="center"><img …></p>` is; after
    // it, kept, when it holds words too, which EPUB keeps.
    const pictures = { t: 'Plain', c: images };
    const put =
      node.t === 'RawInline'
        ? { t: 'Span', c: [['', [], []], images] }
        : onlyTags(node.c[1])
          ? pictures
          : {
              t: 'Div',
              c: [
                ['', [], []],
                [node, pictures],
              ],
            };
    (holder as Record<string | number, unknown>)[key] = put;
  });
  sayLeftOutOnce(document);
  await writeFile(
    path.join(folder, LINKED_DOCUMENT),
    JSON.stringify(document),
    { flag: 'wx' },
  );
  return { trimmed };
}

/** A failure of a known kind. */
class Failure extends Error {
  constructor(readonly code: ConvertFailure) {
    super(code);
  }
}

/** A name for the pictures folder: one plain name, never a path. */
const isPlainName = (name: string) =>
  name.length > 0 &&
  name.length <= 255 &&
  name !== '.' &&
  name !== '..' &&
  !/[/\0]/.test(name);

/** Whether `raw`, from main, is a request this worker takes; the worker
 *  is main's, but a message is still checked before it is read. */
export function isConvertRequest(raw: unknown): raw is ConvertRequest {
  if (typeof raw !== 'object' || raw === null) return false;
  const request = raw as ConvertRequest;
  const wasm = request.wasm as FileRef | undefined;
  return (
    request.type === 'convert' &&
    Number.isSafeInteger(request.id) &&
    typeof wasm === 'object' &&
    wasm !== null &&
    typeof wasm.path === 'string' &&
    path.isAbsolute(wasm.path) &&
    typeof wasm.sha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(wasm.sha256) &&
    typeof request.folder === 'string' &&
    path.isAbsolute(request.folder) &&
    path.normalize(request.folder) === request.folder &&
    !request.folder.includes('\0') &&
    isDocumentConvertFrom(request.from) &&
    isDocumentConvertTo(request.to) &&
    (request.pictures === null
      ? !PICTURES_BESIDE.includes(request.to)
      : typeof request.pictures === 'string' &&
        PICTURES_BESIDE.includes(request.to) &&
        isPlainName(request.pictures)) &&
    (request.title === null ||
      (typeof request.title === 'string' &&
        request.title.length <= 255 &&
        !request.title.includes('\0'))) &&
    Number.isSafeInteger(request.memoryMiB) &&
    request.memoryMiB >= LEAST_MEMORY_MIB &&
    request.memoryMiB <= MOST_MEMORY_MIB &&
    request.memoryMiB % 64 === 0 &&
    isLinks(request)
  );
}

/** Whether `request`'s pictures are as main sends them: looked for, or
 *  put in, only for a kind that links them made into one that holds
 *  them, each picture by a copy's plain name and a type of picture. */
function isLinks(request: ConvertRequest): boolean {
  const { links } = request;
  if (links === null) return true;
  if (
    !LINKS_PICTURES.includes(request.from) ||
    !HOLDS_PICTURES.includes(request.to)
  ) {
    return false;
  }
  if (links === 'find') return true;
  return (
    Array.isArray(links) &&
    links.length <= MAX_LINKED_PICTURES &&
    links.every(
      (picture: LinkedPicture | null) =>
        typeof picture === 'object' &&
        picture !== null &&
        typeof picture.target === 'string' &&
        picture.target.length > 0 &&
        picture.target.length <= MAX_TARGET_LENGTH &&
        typeof picture.name === 'string' &&
        /^picture-[0-9]{1,4}$/.test(picture.name) &&
        LINKED_PICTURE_TYPES.includes(
          picture.type as (typeof LINKED_PICTURE_TYPES)[number],
        ),
    )
  );
}
