// SPDX-License-Identifier: GPL-3.0-or-later
// How each tool takes part in a recipe, as data: what it makes of what it
// is given, whether it joins all its files into one, or why it can't be a
// step at all. Every tool is classed here by id, and a test fails when one
// in tools/ isn't, so a new tool never joins recipes by accident: until it
// is classed, a recipe can't use it.
//
// No Electron, Node or React: the app's pages read it too.
import type { FileKind } from '../fileKinds';

/**
 * What flows between steps: a kind of file, or text (a transcript, a
 * summary), which by its name is a "document" or, as subtitles, a "file",
 * and is read by the tools that read documents.
 */
export type StepKind = FileKind | 'text';

/** What a step does with what it is given. */
export type RecipeUse =
  | {
      /** The kind it makes: `same` keeps the kind it was given. */
      makes: StepKind | 'same';
      /** It joins every file it is given into one (Merge). */
      joins?: true;
      /** It takes any file, whatever its kind (an archive takes all). */
      takesAny?: true;
    }
  | { refused: string };

const same: RecipeUse = { makes: 'same' };
const text: RecipeUse = { makes: 'text' };

/** Done by hand on the tool's own page, on each file. */
const BY_HAND = 'It’s done by hand on its own page, file by file';
/** Needs a password, which a recipe never keeps. */
const PASSWORD = 'It needs a password, and a recipe never keeps one';

export const recipeUses: Readonly<Record<string, RecipeUse>> = {
  // Audio.
  'clean-up-audio': same,
  'convert-audio': same,
  'extract-audio': { makes: 'audio' },
  'trim-audio': same,
  'record-audio': { refused: 'It records, rather than working on a file' },

  // Documents. A recipe passes on documents of any sort, and this takes
  // only spreadsheets, and makes JSON, which isn't a document at all.
  'convert-spreadsheet': {
    refused: 'It takes only spreadsheets, which a recipe can’t tell apart',
  },
  // It takes only some kinds of document, and an Office file only once
  // the Documents toolkit is in; a recipe passes on documents of any sort.
  'convert-to-pdf': {
    refused:
      'It takes only some kinds of document, which a recipe can’t tell apart',
  },
  // What it makes, a document, a spreadsheet or a PDF, is the Format's to
  // say, and a step makes one kind.
  'convert-pdf': {
    refused: 'What it makes depends on the format chosen',
  },
  // It reads only the kinds of document the document converter does, and
  // a recipe passes on documents of any sort.
  'convert-document': {
    refused:
      'It takes only some kinds of document, which a recipe can’t tell apart',
  },

  // Files.
  'create-archive': { makes: 'file', joins: true, takesAny: true },
  // Results are named by the recipe's end, never by renaming in place.
  'batch-rename': {
    refused: 'It renames files where they are; a recipe names its results',
  },
  'extract-archive': {
    refused: 'It makes folders, which the next step can’t take',
  },

  // Images.
  'add-backdrop': same,
  'compress-images': same,
  'convert-images': same,
  'mark-up-image': { refused: BY_HAND },
  'remove-background': same,
  'remove-metadata': same,
  'resize-images': same,
  'rotate-images': same,

  // PDF. What is set on a page drawn of the file itself can't be carried to
  // the next file.
  'add-page-numbers': { refused: BY_HAND },
  'add-watermark': { refused: BY_HAND },
  'compress-pdf': same,
  'crop-pdf': { refused: BY_HAND },
  'delete-pages': { refused: BY_HAND },
  'extract-pages': { refused: BY_HAND },
  'images-to-pdf': { makes: 'pdf', joins: true },
  'merge-pdfs': { makes: 'pdf', joins: true },
  'organize-pdf': { refused: BY_HAND },
  'pdf-to-images': { makes: 'image' },
  'redact-pdf': { refused: BY_HAND },
  'remove-pdf-metadata': same,
  'split-pdf': same,
  'add-password': { refused: PASSWORD },
  'remove-password': { refused: PASSWORD },
  'sign-pdf': { refused: 'It needs you to sign on its page' },

  // Text.
  'extract-text': text,
  summarize: text,
  transcribe: text,
  translate: text,

  // Video.
  'burn-in-subtitles': same,
  'change-aspect-ratio': same,
  'change-speed': same,
  'compress-video': same,
  'convert-video': same,
  'crop-video': { refused: BY_HAND },
  'easier-to-follow': { refused: BY_HAND },
  'cut-silences': same,
  'cut-by-words': { refused: BY_HAND },
  'merge-videos': { makes: 'video', joins: true },
  'mute-video': same,
  'replace-audio': same,
  'resize-video': same,
  'rotate-video': same,
  'trim-video': same,
  'video-to-gif': { makes: 'image' },
  'download-video': { refused: 'It works on links, not files' },
};

/** How a tool takes part in a recipe; one not in the table can't. Only own
 *  keys count, so an id such as "constructor" is never taken for one. */
export function recipeUseOf(toolId: string): RecipeUse {
  return Object.hasOwn(recipeUses, toolId)
    ? recipeUses[toolId]
    : { refused: 'It can’t be used in a recipe yet' };
}

/**
 * Tools renamed since recipes were first kept: an old id, and the id the
 * same tool has now. A recipe naming the old one is read as the new.
 */
export const renamedTools: Readonly<Record<string, string>> = {};

/** Kinds in the words a person reads: "PDFs", "pictures". */
export const KIND_WORDS: Readonly<Record<StepKind, string>> = {
  video: 'videos',
  audio: 'sound files',
  image: 'pictures',
  pdf: 'PDFs',
  document: 'documents',
  text: 'text',
  file: 'files',
};
