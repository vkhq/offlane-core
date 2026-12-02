import { defineHandler, pdf, pdfPasswords } from '../../backend';
import { COMPRESS_PRESETS } from '../../../shared/pdf/compress';
import { SUFFIX, parseTarget, presetOf } from './choices';
import { options } from './options';

/**
 * Makes a PDF smaller by drawing its pictures again at the preset's dots an
 * inch, keeping only the letters its fonts use, and leaving out what
 * nothing uses. With a size to aim under, presets are tried from the best
 * looking down until one is. A file that would save too little isn't made,
 * and the run says so; one is never made bigger. Each file is a run of its
 * own, named "Lease-compressed.pdf".
 */
export default defineHandler({
  options,
  async run(context) {
    const { values } = context;
    const name = presetOf(values.preset);
    if (!name) throw new Error('Offlane can’t make PDFs smaller that way.');
    const target = parseTarget(values.target);
    if (!target.ok) throw new Error(target.message);
    // A PDF screen names the passwords of its files by one ticket, and
    // each file's run takes its own.
    const [password = ''] = values.password
      ? pdfPasswords(values.password, [context.input])
      : [];
    await pdf(
      context,
      {
        kind: 'compress',
        input: context.input,
        preset: { ...COMPRESS_PRESETS[name] },
        ...(target.bytes !== null && { target: target.bytes }),
      },
      {
        ...(password && { secrets: { open: [password] } }),
        suffix: SUFFIX,
      },
    );
  },
});
