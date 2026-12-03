import { defineLaunch, needsPassword, type Values } from '../../launch';
import { FIRST_CHOICE, namesOf, runOf, splitOf } from './work';

/**
 * The run that saves each page of a PDF of `pages` pages as a PDF of its
 * own, named as its page would name them ("Lease 01"); null when that
 * can't be saved in one run (one page, or more parts than a save makes),
 * and the page has to say why.
 */
function everyPage(name: string, pages: number): Values | null {
  const split = splitOf(
    { ...FIRST_CHOICE, by: 'each' },
    { count: pages, cuts: [], marks: null, blank: null, weights: null },
  );
  return runOf(split, namesOf(split, name, [], {}), 0)?.values ?? null;
}

// Every Page is the one way of splitting the file alone is enough for:
// how many pages it has. Any other way, cuts by hand among them, is chosen
// on its page, which opens too while the pages aren't known yet. A locked
// PDF's password is given there as well.
export default defineLaunch({
  kind: 'choice',
  action: 'Split',
  words: { doing: 'Splitting', done: 'Split' },
  choices: [
    {
      id: 'every-page',
      title: 'Split into Single Pages',
      values: {},
      words: ['every page', 'each page', 'one page each'],
      pointless: ({ pages }) => (pages === 1 ? 'It has one page' : null),
    },
  ],
  defaultsFor: ({ name, pages, locked }) =>
    locked || !pages ? null : everyPage(name, pages),
  needsPage: needsPassword,
});
