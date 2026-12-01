import { defineHandler, runImage } from '../../backend';
import { options } from './options';

/**
 * Takes the chosen details out of each picture: where it was taken, the
 * camera and lens (with their serial numbers), and the dates. With all
 * three on, every detail goes; the colour profile always stays, and the
 * picture is turned upright first, so it looks the same without its
 * orientation tag. Saved in the format it came in.
 */
export default defineHandler({
  options,
  async run(context) {
    const { values } = context;
    await runImage(context, {
      op: {
        kind: 'strip',
        drop: {
          location: values.location,
          camera: values.cameraDetails,
          dateTime: values.dateTime,
        },
      },
      suffix: '-clean',
    });
  },
});
