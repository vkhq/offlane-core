// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// Its page shows the first picture cut out, and the engine it runs on,
// before anything is made, so the launcher opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Remove Background',
});
