import { defineLaunch } from '../../launch';

// The new password is the person's to type on its page, so the launcher
// opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Add Password',
});
