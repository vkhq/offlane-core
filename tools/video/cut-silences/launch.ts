// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch, reencodes, type HeldFacts } from '../../launch';

/** Says there are no pauses to find in a file with no sound, and that a
 *  video in a format that can't be converted can't be cut. */
const refused = (facts: HeldFacts) =>
  facts.audioTracks === 0
    ? facts.kind === 'video'
      ? 'This video has no sound'
      : 'This file has no sound'
    : reencodes(facts);

// It opens, so the person sees on the waveform where it would cut and how
// much would go before it runs.
export default defineLaunch({
  kind: 'editor',
  action: 'Cut Silences',
  refuses: refused,
});
