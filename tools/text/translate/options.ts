import { defineOptions, engine, macChoice } from '../../options';

export const options = defineOptions({
  // macOS's own, or one downloaded; first in the bar.
  engine: engine('translation'),
  // The languages this Mac can translate between.
  from: macChoice('From', 'translation-languages', 'Detect Language'),
  to: macChoice('To', 'translation-languages'),
});
