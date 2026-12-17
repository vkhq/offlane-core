// SPDX-License-Identifier: GPL-3.0-or-later
// Where a run's results will be saved, told before it starts, so a face can
// say "Saves to: …" beside Run: for each input, beside it, in the save
// folder or in a recipe's own folder, and why not beside it when it isn't.
// A finished run says the same of each result, and the line a face shows
// for one saved away from its input is worded here.
// The core decides, by the code its runs use; this is only the answer's
// shape and its words' kinds. No Electron, Node or React imports, so every
// side loads it.
import { fileKindOf } from './fileKinds';
import { SAVE_FOLDER_NAME } from './saveFolder';

/** Where the results made from one input go. */
export type SaveTo = 'beside' | 'download-folder' | 'recipe-folder';

/**
 * Why they aren't beside the input, or that its tool changes it where it
 * is: a link has no folder; a download is in the save folder already; a
 * pasted file or a recording made in the app is kept only a while; a
 * capture or a screen recording is deleted by Offlane later, with what is
 * beside it; its folder can't be written; Save Results says the save
 * folder; a tool's files together are in different folders.
 */
export type SaveWhy =
  | 'link'
  | 'download'
  | 'pasted'
  | 'capture'
  | 'recording'
  | 'unwritable'
  | 'setting'
  | 'split'
  | 'in-place';

/** One input, as the caller named it, and where its results go: one of
 *  `To`, as a tool's run saves in no recipe's folder. */
export type SaveTarget<Input, To extends SaveTo = SaveTo> = {
  input: Input;
  to: To;
  why?: SaveWhy;
};

/** Every input's, in the order given, and all of them in a word: one
 *  place they share, or `mixed`. */
export type SaveTargets<Input, To extends SaveTo = SaveTo> = {
  items: SaveTarget<Input, To>[];
  summary: To | 'mixed';
};

/**
 * Where a finished run's result was saved, and why not beside its input
 * when it isn't: the same answer, worked out the same way, as the one given
 * for that input before the run started.
 */
export type SavedPlace<To extends SaveTo = SaveTo> = {
  savedTo: To;
  savedWhy?: SaveWhy;
};

/** What a result saved in the save folder is said to be there for, by why:
 *  none where the person chose it, or where it is beside its input. */
const SAVED_AWAY: Readonly<Partial<Record<SaveWhy, string>>> = {
  link: 'a link has no folder',
  download: 'the download is there',
  pasted: 'the original is in a temporary folder',
  capture: 'Offlane deletes captures later, with what is beside them',
  recording: 'Offlane keeps the recording only a while',
  unwritable: 'Offlane can’t save in that folder',
  split: 'the files are in different folders',
};

/**
 * The line said of a result saved somewhere other than beside its input,
 * naming the folder and why: "Saved in your Download Folder: a link has no
 * folder." Null where there is nothing to explain: beside its input, in a
 * recipe's own folder, or in the save folder because Save Results says so.
 */
export function savedAwayLine({
  savedTo,
  savedWhy,
}: SavedPlace): string | null {
  const why = savedWhy && SAVED_AWAY[savedWhy];
  if (savedTo !== 'download-folder' || !why) return null;
  return `Saved in your ${SAVE_FOLDER_NAME}: ${why}.`;
}

/** The answer for `items`: they and the one place they share, if any. */
export function saveTargets<Input, To extends SaveTo>(
  items: SaveTarget<Input, To>[],
): SaveTargets<Input, To> {
  const places = new Set(items.map(({ to }) => to));
  const [only] = places;
  return {
    items,
    summary: places.size === 1 && only !== undefined ? only : 'mixed',
  };
}

/**
 * The word for why a file kept for a moment, or in a folder Offlane clears,
 * isn't saved beside: a recording when it is sound or a video, else what
 * that folder holds otherwise (a pasted file, or a capture).
 */
export function keptWhy(
  name: string,
  otherwise: 'pasted' | 'capture',
): SaveWhy {
  const kind = fileKindOf(name);
  return kind === 'video' || kind === 'audio' ? 'recording' : otherwise;
}
