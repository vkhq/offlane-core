// SPDX-License-Identifier: GPL-3.0-or-later
// The engines the media tools offer, for tests that run them through the
// queue: worked out as main works them out, for a Mac whose helper is
// known (macOS's engine ready) or isn't (only FFmpeg), with the Media
// toolkit installed.
import { type EngineOffer, engineOffers } from '../../shared/engines';
import type { Capabilities } from '../../shared/helper/protocol';
import type { MacState } from '../../shared/helper/reasons';

/** A Mac whose helper answered, able to do nothing but the media work. */
export const knownMac: MacState = {
  status: 'known',
  capabilities: {
    macos: '15.5',
    text: { available: false, languages: [] },
    subject: { available: false },
    speech: { available: false, languages: [], installed: [] },
    translation: { available: false, languages: [] },
    model: { availability: 'unsupported-os', contextSize: null },
  } satisfies Capabilities,
};

/** The media engines a tool offers: macOS's ready only with `mac` known
 *  (as on a Mac), FFmpeg ready as the Media toolkit is installed. */
export function mediaOffers(
  mac: MacState = { status: 'unknown' },
): EngineOffer[] {
  return engineOffers('media', 'Tool', {
    mac,
    part: () => null,
    installed: () => null,
    toolkit: () => ({ installed: 0, offered: null }),
  });
}

/** The queue's `engineOffers` for tests that run the media tools on
 *  FFmpeg: macOS's engine isn't ready, so FFmpeg is the first. */
export const ffmpegEngines = () => mediaOffers();
