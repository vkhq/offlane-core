import { convertFormats, defineHandler, runImage } from '../../backend';
import { options } from './options';

/**
 * Saves each picture in the chosen format, the right way up, with its
 * colour profile and details. What the format can't hold (transparency in
 * a JPEG, which gets white behind it; an animation's later frames) is said
 * in the job's note. HEIC is written by macOS itself.
 */
export default defineHandler({
  options,
  async run(context) {
    const { format } = context.values;
    if (!Object.hasOwn(convertFormats, format)) {
      throw new Error(`Offlane can’t make ${format || 'those'} images.`);
    }
    await runImage(context, {
      op: {
        kind: 'convert',
        format: convertFormats[format as keyof typeof convertFormats],
      },
      suffix: '',
    });
  },
});
