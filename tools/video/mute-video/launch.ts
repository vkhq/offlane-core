// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// The file is enough: the sound goes, and nothing else changes.
export default defineLaunch({
  kind: 'instant',
  action: 'Mute Video',
  words: { doing: 'Muting', done: 'Muted' },
  remember: ['removeSubtitles'],
  // Nothing to take out: it would only make a copy.
  refuses: ({ audioTracks }) =>
    audioTracks === 0 ? 'This video has no sound' : null,
  detail: (values) => (values.removeSubtitles ? 'subtitles too' : null),
});
