// SPDX-License-Identifier: GPL-3.0-or-later
import { defineOptions, onlyFor, select } from '../../options';

/** The paper words that flow are laid out on: the Mac's own, as its print
 *  settings or its region say, unless one is chosen. */
export const PAPERS = ['Mac’s Default', 'A4', 'Letter'] as const;

/** The files whose words flow onto the paper chosen: pages printed from
 *  Markdown and HTML, and books. An Office file keeps the page size it was
 *  made with, and a comic's pages keep their own, so it means nothing for
 *  them. */
export const PAPER_FOR = [
  'md',
  'markdown',
  'html',
  'htm',
  'epub',
  'mobi',
  'fb2',
] as const;

export const options = defineOptions({
  paper: onlyFor(
    {
      ...select('Paper Size', [...PAPERS]),
      // The usual way needs no saying.
      summary: (value: string) => (value === PAPERS[0] ? null : value),
    },
    PAPER_FOR,
  ),
});
