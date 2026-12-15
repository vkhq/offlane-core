// SPDX-License-Identifier: GPL-3.0-or-later
import {
  defineHandler,
  isSheetFormat,
  runSheets,
  SHEET_WORDS,
} from '../../backend';
import { options } from './options';

/**
 * Saves a spreadsheet (Excel, Excel 97–2004, OpenDocument, CSV, TSV or
 * JSON) in another of those formats, by the document converter in a
 * process of its own, with no download. Values are kept, dates as dates;
 * charts, pictures, styles and how formulas are worked out are not, and a
 * workbook's macros never run. A workbook of several sheets made into CSV,
 * TSV or JSON is a file for each sheet, named after it, in a folder named
 * after the workbook: the format has room for one sheet, and the run can't
 * ask which (the launcher runs it with no page, and a run of several
 * workbooks has sheets of different names).
 */
export default defineHandler({
  options,
  async run(context) {
    const { format } = context.values;
    if (!isSheetFormat(format)) throw new Error(SHEET_WORDS.unknownFormat);
    await runSheets(context, format);
  },
});
