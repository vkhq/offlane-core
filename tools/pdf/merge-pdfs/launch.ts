import { defineLaunch } from '../../launch';

// The order of the files and the pages each gives are the person's to set
// on its page, so the launcher opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Merge',
});
