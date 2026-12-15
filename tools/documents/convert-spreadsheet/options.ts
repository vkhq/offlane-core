// SPDX-License-Identifier: GPL-3.0-or-later
import { defineOptions, select, SHEET_FORMAT_NAMES } from '../../options';

export const options = defineOptions({
  // A workbook holds every sheet in one file; CSV, TSV and JSON are a file
  // for each sheet.
  format: select('Format', [...SHEET_FORMAT_NAMES]),
});
