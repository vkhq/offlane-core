// Finder's selection, as far as the page knows it apart from what is held
// (held.ts): the row that stands in for it when macOS won't let Offlane ask.
// No Electron, Node or React imports, so main, the launcher page and the
// unit tests all load it.

/** The row that stands in for it when macOS won't let Offlane ask. */
export const FINDER_REFUSED_ID = 'context:finder-refused';

/** What main tells the page of Finder's selection apart from holding it:
 *  only that macOS refused to let Offlane ask. */
export type FinderContext = 'refused';
