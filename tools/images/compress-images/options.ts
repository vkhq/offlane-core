import { defineOptions, fitOptions, info } from '../../options';

export const options = defineOptions({
  format: info('Format', 'Same as original'),
  // Quality, or a size to fit under, which then decides the quality.
  ...fitOptions(),
});
