import { defineHandler, pdf, pdfPages, pdfPassword } from '../../backend';
import {
  PICTURE_QUALITY,
  choosePages,
  dpiOf,
  formatOf,
  oneSuffix,
} from './choices';
import { options } from './options';

/**
 * Saves each chosen page of a PDF as a picture, PNG, JPEG or WebP, at the
 * resolution chosen, in sRGB. Pages are typed as a range ("1-3, 8, last"),
 * read by the labels the PDF shows first; none typed means every page. One
 * picture is saved beside the others the tool makes ("Lease-03.png"); more
 * go together in a folder named after the PDF. A page too big to draw at
 * that resolution is left out, and the job's note says which.
 */
export default defineHandler({
  options,
  async run(context) {
    const { values } = context;
    const format = formatOf(values.format);
    const dpi = dpiOf(values.resolution);
    if (!format) throw new Error('Offlane can’t make pictures in that format.');
    if (!dpi)
      throw new Error('Offlane can’t make pictures at that resolution.');
    // The ticket is taken once: the same password opens the file to read
    // its pages and again in the job.
    const password = values.password ? pdfPassword(values.password) : '';
    const { count, labels } = await pdfPages(
      context.input,
      password,
      context.signal,
    );
    const chosen = choosePages(values.pages, count, labels);
    if (!chosen.ok) throw new Error(chosen.message);
    const { pages } = chosen;
    await pdf(
      context,
      {
        kind: 'pictures',
        input: context.input,
        pages,
        format,
        dpi,
        quality: PICTURE_QUALITY,
      },
      {
        ...(password && { secrets: { open: [password] } }),
        suffix: pages.length === 1 ? oneSuffix(pages[0], count) : '',
        folder: '',
      },
    );
  },
});
