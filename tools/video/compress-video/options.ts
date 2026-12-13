import { defineOptions, fitOptions, info } from '../../options';

export const options = defineOptions({
  format: info('Format', 'MP4 · H.264'),
  // Quality, or a size to fit under, which then decides the bit rate.
  ...fitOptions(),
});
