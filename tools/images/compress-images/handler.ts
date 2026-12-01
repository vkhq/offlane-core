import { defineHandler, runImage } from '../../backend';
import { options } from './options';

/**
 * Makes each picture smaller in the format it came in, the right way up,
 * keeping its colour profile and details. Quality 80 is the balanced
 * setting; lower is smaller. A result that isn't smaller than the original
 * is thrown away, and the job ends with "Already as small as it gets" and
 * nothing saved, so a picture is never made worse for nothing.
 */
export default defineHandler({
  options,
  async run(context) {
    await runImage(context, {
      op: { kind: 'compress', quality: context.values.quality },
      suffix: '-compressed',
    });
  },
});
