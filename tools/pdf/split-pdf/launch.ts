import { defineLaunch } from '../../launch';

// Where a PDF is cut is the person's to choose on its page, so the
// launcher opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Split',
});
