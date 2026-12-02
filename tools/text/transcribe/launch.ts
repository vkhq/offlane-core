// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// Its language is chosen on its page, where one still to download from
// Apple is offered first: the launcher opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Transcribe',
});
