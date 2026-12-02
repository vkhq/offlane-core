import { defineLaunch } from '../../launch';

// The preset, a size to aim under and a locked PDF's password are the
// person's to choose on its page, beside the page compared, so the
// launcher opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Compress',
});
