import { defineLaunch } from '../../launch';

// What a PDF holds is shown first, for the person to choose what goes, so
// the launcher opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Remove Metadata',
});
