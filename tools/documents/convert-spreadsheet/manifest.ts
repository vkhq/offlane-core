// SPDX-License-Identifier: GPL-3.0-or-later
import { defineTool } from '../../manifest';

export default defineTool({
  id: 'convert-spreadsheet',
  name: 'Convert Spreadsheet',
  description:
    'Change spreadsheets between Excel, OpenDocument, CSV, TSV and JSON.',
  icon: 'LayoutGrid',
  // Sheets are documents; JSON is any other file. Of those, it takes only
  // the extensions below, and the launcher offers it for no other file.
  accepts: ['document', 'file'],
  extensions: ['xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv', 'json'],
  keywords: [
    'excel',
    'xlsx',
    'xls',
    'xlsm',
    'ods',
    'csv',
    'tsv',
    'json',
    'sheet',
    'spreadsheet',
    'workbook',
    'opendocument',
    'libreoffice',
    'change format',
    'excel to csv',
    'csv to excel',
    'excel to json',
    'json to excel',
    'csv to json',
    'json to csv',
    'xlsx to csv',
    'csv to xlsx',
    'ods to xlsx',
    'xlsx to ods',
    'xls to xlsx',
    'tsv to csv',
    'csv to tsv',
  ],
});
