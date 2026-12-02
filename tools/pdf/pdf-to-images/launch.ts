import {
  choiceId,
  choicesFrom,
  defineLaunch,
  needsPassword,
} from '../../launch';
import { options } from './options';

// One row a format, PNG first, then JPEG, each saving every page at the
// resolution used last. WebP, and which pages, are chosen on its page. A
// locked PDF's password is given there too, which its rows open instead.
export default defineLaunch({
  kind: 'choice',
  action: 'Export Images',
  words: { doing: 'Exporting', done: 'Exported' },
  choices: choicesFrom(
    options.format.options,
    { first: ['PNG', 'JPEG'], leave: ['WebP'] },
    (format) => ({
      id: choiceId(format),
      title: `Export as ${format}`,
      values: { format },
      words: ['images', 'pictures', format === 'JPEG' ? 'jpg' : 'png'],
    }),
  ),
  detail: ({ resolution }) =>
    typeof resolution === 'string' ? resolution : null,
  remember: ['resolution'],
  needsPage: needsPassword,
});
