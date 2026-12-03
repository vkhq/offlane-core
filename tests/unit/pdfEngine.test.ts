import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  clearEngineWarnings,
  engineWarnings,
  loadEngine,
  openPdf,
} from '../../src/pdf/worker/engine';

const src = path.resolve(__dirname, '../..');

/** The folders of code that runs: the core's own, what it shares with the
 *  app's pages, and the tools. */
const CODE = ['src', 'shared', 'tools'];

/** Every TypeScript file under a folder, with its path from `src`. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.tsx?$/.test(entry.name) ? [path.relative(src, full)] : [];
  });
}

/** A PDF of one empty A4 page, made by the engine itself. */
async function onePage(): Promise<Uint8Array> {
  const engine = await loadEngine();
  const pdf = new engine.PDFDocument();
  const page = pdf.addPage([0, 0, 595, 842], 0, {}, '');
  pdf.insertPage(-1, page);
  return pdf.saveToBuffer('').asUint8Array().slice();
}

describe('the PDF engine', () => {
  test('loads under plain Node', async () => {
    const engine = await loadEngine();
    assert.equal(typeof engine.Document.openDocument, 'function');
  });

  test('a second load gives the same engine', async () => {
    assert.equal(await loadEngine(), await loadEngine());
  });

  test('opens a one-page PDF made in memory', async () => {
    const document = await openPdf(await onePage());
    assert.equal(document.countPages(), 1);
    assert.ok(document.asPDF(), 'opened as a PDF');
    const [x0, y0, x1, y1] = document.loadPage(0).getBounds();
    assert.deepEqual([x1 - x0, y1 - y0], [595, 842]);
  });

  test('keeps what it says about a damaged file, not printing it', async () => {
    const bytes = await onePage();
    // The cross-reference table is gone, so the engine has to repair it.
    const text = new TextDecoder('latin1').decode(bytes);
    const cut = text.lastIndexOf('xref');
    assert.ok(cut > 0);
    const damaged = bytes.slice(0, cut);

    clearEngineWarnings();
    const printed: unknown[] = [];
    const { log, warn, error } = console;
    console.log =
      console.warn =
      console.error =
        (...args: unknown[]) => {
          printed.push(args);
        };
    try {
      const document = await openPdf(damaged);
      assert.equal(document.countPages(), 1);
    } finally {
      Object.assign(console, { log, warn, error });
    }
    assert.ok(engineWarnings().length > 0, 'the repair was noted');
    assert.deepEqual(printed, []);
  });

  test('keeps only the latest warnings, each short', async () => {
    clearEngineWarnings();
    const garbage = new TextEncoder().encode(`%PDF-1.7\n${'x'.repeat(5000)}`);
    for (let i = 0; i < 30; i++) {
      await openPdf(garbage).catch(() => null);
    }
    const kept = engineWarnings();
    assert.ok(kept.length > 0 && kept.length <= 50);
    assert.ok(kept.every((message) => message.length <= 300));
  });

  test('says plainly when something isn’t a PDF', async () => {
    await assert.rejects(
      openPdf(new TextEncoder().encode('Not a PDF at all.')),
    );
  });

  test('is imported in one file only', () => {
    const importer =
      /(?:\bfrom\s*|\bimport\s*\(\s*(?:\/\*[^*]*\*\/\s*)?|\brequire\s*\(\s*)['"]mupdf['"]/;
    const found = CODE.flatMap((dir) => sources(path.join(src, dir))).filter(
      (file) => importer.test(readFileSync(path.join(src, file), 'utf8')),
    );
    assert.deepEqual(found, [path.join('src', 'pdf', 'worker', 'engine.ts')]);
  });

  test('nothing turns JavaScript in a PDF on', () => {
    const found = CODE.flatMap((dir) => sources(path.join(src, dir))).filter(
      (file) =>
        /\benableJS\s*\(/.test(readFileSync(path.join(src, file), 'utf8')),
    );
    assert.deepEqual(found, []);
  });
});
