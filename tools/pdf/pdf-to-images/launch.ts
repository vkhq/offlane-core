import { defineLaunch } from '../../launch';

// Which pages, and a locked PDF's password, are the person's to give on its
// page, so the launcher opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Export Images',
});
