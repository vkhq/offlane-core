// SPDX-License-Identifier: GPL-3.0-or-later
import {
  FILLER_LANGUAGES,
  FILLERS_ABOUT,
  PAUSE_LEFT,
  SHORTEST_PAUSE,
  defineOptions,
  info,
  number,
  select,
  shownWhen,
  toggle,
} from '../../options';

export const options = defineOptions({
  // In seconds. Pauses are found by how loud the sound is, so no
  // transcript is needed for them.
  shortest: number('Shortest Pause', SHORTEST_PAUSE, 's'),
  leave: number('Pause to Leave', PAUSE_LEFT, 's'),
  // Heard by Whisper, as macOS's speech engine leaves them out of its text.
  fillers: toggle('Cut Um and Uh'),
  fillersAbout: shownWhen(info('Um and Uh', FILLERS_ABOUT), 'fillers', [true]),
  language: shownWhen(
    select('Language', Object.keys(FILLER_LANGUAGES)),
    'fillers',
    [true],
  ),
});
