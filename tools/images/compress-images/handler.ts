import { defineHandler, fitImage, runImage } from '../../backend';
import { fitTarget } from '../../options';
import { options } from './options';

/**
 * Makes each picture smaller in the format it came in, the right way up,
 * keeping its colour profile and details. Quality 80 is the balanced
 * setting; lower is smaller. A result that isn't smaller than the original
 * is thrown away, and the job ends with "Already as small as it gets" and
 * nothing saved, so a picture is never made worse for nothing.
 *
 * With a size to fit under, quality is lowered first, then the picture is
 * made smaller, until it is under; a picture already under is left alone,
 * and one that can't sensibly get there makes nothing, and says the
 * smallest it could be.
 */
export default defineHandler({
  options,
  async run(context) {
    const { values } = context;
    const target = fitTarget(values.fit, values.size);
    if (!target.ok) throw new Error(target.message);
    if (target.bytes !== null) {
      await fitImage(context, target.bytes);
      return;
    }
    await runImage(context, {
      op: { kind: 'compress', quality: values.quality },
      suffix: '-compressed',
    });
  },
});
