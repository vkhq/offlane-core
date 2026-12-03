// The empty launcher's row that pastes what was copied. No Electron, Node or
// React imports, so unit tests load it.
import type { CopiedThing, LauncherItem } from './types';

/** There is only ever one, and the page does it itself: as ⌘V does. */
export const PASTE_COPIED_ID = 'context:paste-copied';

export const pasteCopiedItem = (thing: CopiedThing): LauncherItem => ({
  id: PASTE_COPIED_ID,
  source: 'context',
  title: thing === 'files' ? 'Paste Copied Files' : 'Paste Copied Image',
  actions: ['open'],
});
