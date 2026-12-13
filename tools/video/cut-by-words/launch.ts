// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch, reencodes, type HeldFacts } from '../../launch';

/** Says there are no words to cut by in a file with no sound, and that a
 *  video in a format that can't be converted can't be cut. */
const refused = (facts: HeldFacts) =>
  facts.audioTracks === 0
    ? facts.kind === 'video'
      ? 'This video has no sound'
      : 'This file has no sound'
    : reencodes(facts);

// It opens, so the person strikes out words in the transcript beside the
// player before anything is cut.
export default defineLaunch({
  kind: 'editor',
  action: 'Cut by Words',
  refuses: refused,
});
