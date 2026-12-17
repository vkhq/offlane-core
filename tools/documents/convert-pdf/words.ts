// SPDX-License-Identifier: GPL-3.0-or-later
// What Convert PDF says of a scan, in its run and in the launcher's rows
// alike, so the two never say it differently. Pure, as its launch.ts loads
// it.

/** Said of a PDF whose pages are all pictures with no text. */
export const scannedWords = (name: string) =>
  `${name} is a scan: its pages are pictures with no text, so converting it would give pictures and no words. Make a searchable copy with Extract Text’s Searchable PDF first, then convert that.`;

/** Said of several PDFs, every one a scan, held together. */
export const scansWords = (count: number) =>
  `These ${count} PDFs are scans: their pages are pictures with no text, so converting them would give pictures and no words. Make searchable copies with Extract Text’s Searchable PDF first, then convert those.`;
