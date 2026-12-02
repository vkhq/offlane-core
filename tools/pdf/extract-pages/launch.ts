import { defineLaunch } from '../../launch';

// Which pages are taken is the person's to mark on its page, so the
// launcher opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Save',
});
