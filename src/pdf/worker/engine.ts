// The PDF engine, MuPDF built for WebAssembly. This is the only file that
// imports it: everything else that works on a PDF runs in the PDF worker
// and gets the engine from here, so a crafted file that breaks the engine
// takes only that process with it, never the app.
//
// The package is ESM and waits for its WebAssembly at the top level, so it
// is loaded with a dynamic import, once, the first time it is asked for,
// and never bundled: it reads its .wasm file from disk beside its own .js.
// The build copies both into a folder beside the built worker, so the core
// loads its own copy, never one from whoever runs it; running from source,
// as tests do, it comes from node_modules.
//
// No Electron import, so tests load it under plain Node.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export type Engine = typeof import('mupdf');
export type EngineDocument = InstanceType<Engine['Document']>;

/** How many of the engine's warnings are kept, and how long each may be. */
const warningsKept = 50;
const warningLength = 300;

/**
 * The engine's latest warnings and errors, oldest first. They say what it
 * made of a damaged file; kept here rather than printed, so a file full of
 * faults can't flood the log.
 */
const recent: string[] = [];

function keep(message: unknown) {
  const text = String(message).trim().slice(0, warningLength);
  if (!text) return;
  recent.push(text);
  if (recent.length > warningsKept)
    recent.splice(0, recent.length - warningsKept);
}

/** What the engine has warned about lately, oldest first. */
export function engineWarnings(): string[] {
  return [...recent];
}

/** Forgets the engine's warnings, as before a new piece of work. */
export function clearEngineWarnings() {
  recent.length = 0;
}

/** The folder beside the built core that the build copies the engine into,
 *  and the file in it that is loaded. */
export const BUILT_ENGINE = 'mupdf';
export const BUILT_ENGINE_FILE = 'mupdf.js';

/** The engine's copy beside the built core, or null running from source. */
export function builtEngine(from: string = __dirname): string | null {
  const file = path.join(from, BUILT_ENGINE, BUILT_ENGINE_FILE);
  return existsSync(file) ? file : null;
}

let loading: Promise<Engine> | null = null;

/**
 * The engine, loaded on first use; every later call gets the same one. A
 * load that fails is forgotten, so the next call tries again.
 */
export function loadEngine(): Promise<Engine> {
  loading ??= load().catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}

async function load(): Promise<Engine> {
  // The WebAssembly module prints to the console unless told otherwise;
  // what it prints goes with the warnings instead. It reads this setting
  // as it starts, so it is set before the import.
  (globalThis as Record<string, unknown>)['$libmupdf_wasm_Module'] = {
    print: keep,
    printErr: keep,
  };
  const built = builtEngine();
  const engine = (await (built
    ? import(pathToFileURL(built).href)
    : import('mupdf'))) as Engine;
  engine.setLog({ warning: keep, error: keep });
  return engine;
}

/**
 * Opens a PDF from its bytes, with the JavaScript a PDF may carry turned
 * off. Every document the worker opens comes through here or through
 * `openPdfStream`, so no script in a file ever runs.
 */
export async function openPdf(
  bytes: Uint8Array | ArrayBuffer,
): Promise<EngineDocument> {
  const engine = await loadEngine();
  return withoutScripts(engine.Document.openDocument(bytes, 'application/pdf'));
}

/** Where the engine reads a file from, a piece at a time, as it needs it. */
export interface StreamSource {
  /** The file's length in bytes. */
  fileSize(): number;
  /** Reads `length` bytes at `position` into `memory` from `offset`; how
   *  many were read. */
  read(
    memory: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): number;
  /** Called once, when the engine has no more use for it. */
  close(): void;
}

/**
 * Opens a PDF that is read from `source` only where the engine needs it, so
 * a large file never has to fit in the engine's memory whole. JavaScript in
 * it is off, as with `openPdf`. The engine closes `source` when the
 * document is let go of, or at once if it can't be opened.
 */
export async function openPdfStream(
  source: StreamSource,
): Promise<EngineDocument> {
  const engine = await loadEngine();
  const stream = new engine.Stream(source);
  try {
    return withoutScripts(
      engine.Document.openDocument(stream, 'application/pdf'),
    );
  } finally {
    // The document holds the stream for as long as it needs it; this is
    // only this side's hold let go of.
    stream.destroy();
  }
}

/**
 * Opens a book, comic or other document the engine reads, from `source` as
 * `openPdfStream` does, `magic` naming the kind it should be: the engine
 * still opens a file as what it holds, so a PDF given a book's name opens
 * as a PDF, with its JavaScript off as ever. Pages that flow, as a book's
 * do, are laid out with the margins of a printed page.
 */
export async function openBookStream(
  source: StreamSource,
  magic: string,
): Promise<EngineDocument> {
  const engine = await loadEngine();
  // For this process alone: a job's worker runs that one job.
  engine.setUserCSS(BOOK_CSS);
  const stream = new engine.Stream(source);
  try {
    return withoutScripts(engine.Document.openDocument(stream, magic));
  } finally {
    stream.destroy();
  }
}

/** What every book's own style is given beside it: the margins round a
 *  printed page, two centimetres, rather than the engine's thin ones. */
export const BOOK_CSS = '@page { margin: 2cm }';

function withoutScripts(document: EngineDocument): EngineDocument {
  const pdf = document.asPDF();
  if (pdf) pdf.disableJS();
  return document;
}
