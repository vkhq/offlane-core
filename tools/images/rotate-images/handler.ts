import { defineHandler, runImage, turnOf } from '../../backend';
import { options } from './options';

/**
 * Turns each picture by the rotation chosen, then mirrors it left to right
 * if Flip Horizontally is on: both on the picture as it is seen, so a
 * phone photo stored sideways is turned from how it looks. Saved in the
 * format it came in, with no orientation tag left for an app to misread;
 * an animation turns frame by frame.
 */
export default defineHandler({
  options,
  async run(context) {
    const { values } = context;
    await runImage(context, {
      op: {
        kind: 'rotate',
        turn: turnOf(values.rotate),
        flip: values.flipHorizontally,
      },
      suffix: '-rotated',
    });
  },
});
