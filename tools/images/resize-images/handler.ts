import { defineHandler, runImage, widthOf } from '../../backend';
import { options } from './options';

/**
 * Makes each picture the chosen width, keeping its shape, in the format it
 * came in. One already that narrow is never enlarged: it is saved as it is,
 * and the note says so.
 */
export default defineHandler({
  options,
  async run(context) {
    await runImage(context, {
      op: { kind: 'resize', width: widthOf(context.values.width) },
      suffix: '-resized',
    });
  },
});
