// The PDF engine, MuPDF built for WebAssembly. This is the only file that
// imports it: everything else that works on a PDF runs in the PDF worker
// and gets the engine from here, so a crafted file that breaks the engine
// takes only that process with it, never the app.
//
// The package is ESM and waits for its WebAssembly at the top level, so it
// is loaded with a dynamic import, once, the first time it is asked for.
// Webpack is told to leave that import to Node, so the engine stays out of
// the bundle: it reads its .wasm file from disk beside its own .js, in
// node_modules (unpacked from the app's archive, see forge.config.mts).
//
// No Electron import, so tests load it under plain Node.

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
  const engine = (await import(/* webpackIgnore: true */ 'mupdf')) as Engine;
  engine.setLog({ warning: keep, error: keep });
  return engine;
}

/**
 * Opens a PDF from its bytes, with the JavaScript a PDF may carry turned
 * off. Every document the worker opens comes through here, so no script in
 * a file ever runs.
 */
export async function openPdf(
  bytes: Uint8Array | ArrayBuffer,
): Promise<EngineDocument> {
  const engine = await loadEngine();
  const document = engine.Document.openDocument(bytes, 'application/pdf');
  const pdf = document.asPDF();
  if (pdf) pdf.disableJS();
  return document;
}
