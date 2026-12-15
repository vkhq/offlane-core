// SPDX-License-Identifier: GPL-3.0-or-later
import { choiceId, choicesFrom, defineLaunch } from '../../launch';

/** Each kind of document a row is for: the files it is offered for, and
 *  the common conversions it is found by ("Word to PDF"). */
const kinds: Record<
  string,
  { extensions: readonly string[]; words: readonly string[] }
> = {
  Word: {
    extensions: ['docx', 'dotx', 'doc'],
    words: ['word to pdf', 'docx to pdf', 'doc to pdf', 'word', 'docx'],
  },
  PowerPoint: {
    extensions: ['pptx', 'ppt'],
    words: [
      'powerpoint to pdf',
      'pptx to pdf',
      'ppt to pdf',
      'slides to pdf',
      'presentation to pdf',
      'powerpoint',
    ],
  },
  Excel: {
    extensions: ['xlsx', 'xls'],
    words: [
      'excel to pdf',
      'xlsx to pdf',
      'xls to pdf',
      'spreadsheet to pdf',
      'excel',
    ],
  },
  Markdown: {
    extensions: ['md', 'markdown'],
    words: ['markdown to pdf', 'md to pdf', 'markdown'],
  },
  EPUB: {
    extensions: ['epub'],
    words: ['epub to pdf', 'ebook to pdf', 'book to pdf', 'epub'],
  },
  HTML: {
    extensions: ['html', 'htm'],
    words: ['html to pdf', 'web page to pdf', 'htm to pdf', 'html'],
  },
  OpenDocument: {
    extensions: ['odt', 'odp', 'ods'],
    words: ['odt to pdf', 'odp to pdf', 'ods to pdf', 'opendocument'],
  },
  RTF: { extensions: ['rtf'], words: ['rtf to pdf', 'rich text to pdf'] },
  Text: {
    extensions: ['txt'],
    words: ['text to pdf', 'txt to pdf', 'plain text to pdf'],
  },
  CSV: { extensions: ['csv'], words: ['csv to pdf'] },
  MOBI: { extensions: ['mobi'], words: ['mobi to pdf', 'mobi'] },
  FB2: { extensions: ['fb2'], words: ['fb2 to pdf', 'fictionbook'] },
  Comic: {
    extensions: ['cbz', 'cbt'],
    words: ['comic to pdf', 'cbz to pdf', 'cbt to pdf', 'comic book'],
  },
};

/** Says a row is for another kind of document than this one. */
const notOf =
  (kind: string, extensions: readonly string[]) =>
  ({ ext }: { ext: string }): string | null =>
    extensions.includes(ext) ? null : `Not ${kind}`;

// One row a kind of document, found by its common conversion ("Word to
// PDF"), and offered only for files of that kind, so a document held has
// the one row that says what it is. Each runs the same way: the kind of
// file decides how it is made, and its paper is the Mac's unless the last
// run's was chosen.
export default defineLaunch({
  kind: 'choice',
  action: 'Convert',
  words: { doing: 'Converting', done: 'Converted' },
  remember: ['paper'],
  choices: choicesFrom(Object.keys(kinds), {}, (kind) => ({
    id: choiceId(kind),
    title: `Convert ${kind} to PDF`,
    values: {},
    words: kinds[kind].words,
    pointless: notOf(kind, kinds[kind].extensions),
  })),
});
