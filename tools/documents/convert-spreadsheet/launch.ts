// SPDX-License-Identifier: GPL-3.0-or-later
import { already, choiceId, choicesFrom, defineLaunch } from '../../launch';
import { SAME_SHEET_FORMAT } from '../../options';
import { options } from './options';

/**
 * What each format's row is found by: its own names, then each common
 * conversion that ends in it ("Excel to CSV"), as people search for them.
 */
const words: Record<string, readonly string[]> = {
  CSV: [
    'csv',
    'comma separated',
    'excel to csv',
    'xlsx to csv',
    'xls to csv',
    'ods to csv',
    'json to csv',
    'tsv to csv',
  ],
  Excel: [
    'excel',
    'xlsx',
    'workbook',
    'csv to excel',
    'csv to xlsx',
    'json to excel',
    'json to xlsx',
    'ods to excel',
    'ods to xlsx',
    'xls to xlsx',
    'tsv to excel',
  ],
  JSON: [
    'json',
    'excel to json',
    'xlsx to json',
    'csv to json',
    'ods to json',
    'tsv to json',
  ],
  OpenDocument: [
    'ods',
    'opendocument',
    'libreoffice',
    'excel to ods',
    'xlsx to ods',
    'csv to ods',
  ],
  TSV: ['tsv', 'tab separated', 'excel to tsv', 'xlsx to tsv', 'csv to tsv'],
  'Excel 97–2004': [
    'xls',
    'excel 97',
    'old excel',
    'xlsx to xls',
    'csv to xls',
  ],
};

const same = SAME_SHEET_FORMAT as Record<string, readonly string[]>;

// One row a format: CSV and Excel shown first, as most conversions are
// between those; JSON, OpenDocument, TSV and Excel 97–2004 once something
// is typed. Converting a file to its own format isn't offered.
export default defineLaunch({
  kind: 'choice',
  action: 'Convert',
  words: { doing: 'Converting', done: 'Converted' },
  choices: choicesFrom(
    options.format.options,
    { first: ['CSV', 'Excel', 'JSON'] },
    (format) => ({
      id: choiceId(format),
      title: `Convert to ${format}`,
      values: { format },
      words: words[format] ?? [],
      pointless: already(format, same[format] ?? []),
    }),
  ),
});
