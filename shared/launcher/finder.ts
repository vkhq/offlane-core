// The files selected in Finder, as the launcher shows them: attached to the
// search field, with the tools that take them all as its results. No Electron, Node or React imports, so main, the
// launcher page and the unit tests all load it.
import type { FileKind } from '../fileKinds';

const PREFIX = 'context:finder:';

/** The row that stands in for them when macOS won't let Offlane ask. */
export const FINDER_REFUSED_ID = 'context:finder-refused';

/** The attached files themselves, which can be previewed. */
export const FINDER_FILES_ID = 'context:finder-files';

/** The row that opens the selected files in a tool, and which tool. */
export const finderItemId = (toolId: string) => `${PREFIX}${toolId}`;
export const finderToolOf = (itemId: string): string | null =>
  itemId.startsWith(PREFIX) ? itemId.slice(PREFIX.length) : null;

/** What main tells the page of the files attached: how they read, and the
 *  tools for them (by id, best first). Names, but never paths. */
export interface FinderFiles {
  label: string;
  kind: FileKind;
  tools: string[];
  /** A small picture of the first, if they are images. Follows later. */
  thumbnail?: string;
}

export type FinderContext = FinderFiles | 'refused';

const NOUNS: Record<FileKind, string> = {
  video: 'videos',
  audio: 'audio files',
  image: 'images',
  pdf: 'PDFs',
  file: 'files',
};

/** One file's name; of several, "4 images", or "4 files" of mixed kinds. */
export function selectionLabel(
  names: readonly string[],
  kinds: readonly FileKind[],
): string {
  return names.length === 1
    ? names[0]
    : `${names.length} ${NOUNS[commonKind(kinds)]}`;
}

/** The longest name shown whole. */
const MAX_LABEL = 20;

/** A name cut in the middle to fit the search field, as Finder cuts them,
 *  its extension kept: "a very long…goes.png". */
export function shortLabel(label: string): string {
  const letters = Array.from(label);
  if (letters.length <= MAX_LABEL) return label;
  const extension = /\.[^.\s]{1,5}$/.exec(label)?.[0] ?? '';
  // The extension and the last few letters before it.
  const end = letters.slice(-(Array.from(extension).length + 4));
  const start = letters.slice(0, MAX_LABEL - 1 - end.length);
  return `${start.join('').trimEnd()}…${end.join('').trimStart()}`;
}

/** The kind they all are, or "file" for a mixture. */
export const commonKind = (kinds: readonly FileKind[]): FileKind =>
  kinds.every((kind) => kind === kinds[0]) ? (kinds[0] ?? 'file') : 'file';
