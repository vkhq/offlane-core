import { defineOptions, macChoice, select, shownWhen } from '../../options';

export const options = defineOptions({
  subtitles: select('Subtitles', ['Transcribe', 'From File']),
  // The language to listen for; a file's subtitles are already written.
  // The languages this Mac can transcribe.
  language: shownWhen(macChoice('Language', 'speech-languages'), 'subtitles', [
    'Transcribe',
  ]),
  textSize: select('Text Size', ['Small', 'Medium', 'Large'], 'Medium'),
});
