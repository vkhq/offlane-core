// Readies a new reader for drawing before it says it is ready. The engine's
// first page takes several times as long as the next (its fonts and code
// are made ready on first use), so a reader that takes over in the middle of
// a scroll would show its first picture late. One small page of text, made
// here and never saved, is drawn first, so that cost is paid while the
// reader it replaces is still answering.
//
// No Electron import, so tests load it under plain Node.
import type { Engine } from './engine';
import { drawPage } from './render';

/** Draws a page of text, as a thumbnail, and lets go of everything. Never
 *  throws: a reader that can't be warmed is still a reader. */
export function warmUp(engine: Engine) {
  let pdf: InstanceType<Engine['PDFDocument']> | null = null;
  try {
    pdf = new engine.PDFDocument();
    const font = pdf.addSimpleFont(new engine.Font('Helvetica'));
    const page = pdf.addPage(
      [0, 0, 595, 842],
      0,
      { Font: { F1: font } },
      'BT /F1 24 Tf 72 746 Td (Aa) Tj ET',
    );
    pdf.insertPage(-1, page);
    drawPage(engine, pdf, 0, 320);
  } catch {
    // Only time is lost.
  } finally {
    pdf?.destroy();
  }
}
