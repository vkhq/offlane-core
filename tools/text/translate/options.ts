import { defineOptions, macChoice } from '../../options';

export const options = defineOptions({
  // The languages this Mac can translate between.
  from: macChoice('From', 'translation-languages', 'Detect Language'),
  to: macChoice('To', 'translation-languages'),
});
