// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder's methods as a face sees them: the topic the core tells
// it on as the folder's state changes, what the methods answer, and what is
// said when one is refused. Only Offlane's own app calls them: they hold the
// folder's path and its password, so they need the settings scope, which no
// AI app may hold. No Electron, Node or React imports, so the app's pages
// load it.
import type { ClashChoice, ShortPart } from './opening';
import type { FolderBefore, FolderMigration } from './migrating';
import type { PickNote } from './pick';
import type { FolderState, Part, PrivateState } from './saving';
import type { FolderNeeds } from './version';

/** Told whenever what `folder.state` answers changes, carrying it. */
export const FOLDER_TOPIC = 'folder:state';

/** How the folder in use stands, as `folder.state` answers. */
export interface FolderView {
  /** The folder in use, or null when Offlane has none. */
  path: string | null;
  state: FolderState;
  /** What to say of `state`. */
  words: string;
  /** Whether what is private is saved: `unknown` while the folder hasn't
   *  been read yet, as just after it is chosen, which an older core told as
   *  `no-password`. */
  private: PrivateState;
  /** What to say of `private`. */
  privateWords: string;
  /** When something was last saved (ms), or null. */
  savedAt: number | null;
  /** Changes not yet saved. */
  waiting: number;
  /** Files that need a newer Offlane: left whole, and not taken in. */
  newer: number;
  /** Files that couldn't be read or saved: left as they are. */
  damaged: number;
  newerIn: (Part | 'scripts')[];
  damagedIn: (Part | 'scripts')[];
  missingIn: Part[];
  /** What the person should know of where the folder is: in a cloud
   *  folder, on another disk, or where macOS asks. */
  notes: PickNote[];
  /** Set while the folder is being moved: where it is, which is still the
   *  folder in use, and where it goes. Everything else is how it stood as
   *  the move began. */
  moving: { from: string; to: string } | null;
  /** The folder's support version, from its version file, where that was
   *  read. Left out by an older core, as is `needs`. */
  version?: number;
  /** Set when a newer Offlane wrote the folder: which Offlane it needs, if
   *  the folder names one, and how many things in it need that Offlane. */
  needs?: FolderNeeds;
  /** Set while a folder that was in use already is being taken in on this
   *  Mac. Left out by an older core. */
  opening?: FolderOpeningView;
  /** Where the folder was before it was last moved, left whole there, for
   *  Offlane to offer to put in the Trash (`folder.trashOld`) or forget
   *  (`folder.keepOld`). Left out when there is none, and by an older core. */
  old?: string;
  /** Set while the folder is updated to a newer support version, and when
   *  an update didn't finish: `folder.updateAgain` is Try Again. Left out
   *  by an older core. */
  migration?: FolderMigration;
  /** Set where this Mac keeps a copy of the folder from before an update,
   *  which `folder.putBack` restores. Left out by an older core. */
  before?: FolderBefore;
  /** Where results go if the folder stops being used now (`folder.stop`),
   *  for Stop Using to say so before it is pressed: null when results
   *  aren't saved inside the folder, as they then stay where they are, or
   *  when that can't be told yet. Worked out as a stop decides it, a moment
   *  after anything it hangs on changes. Left out with no folder in use,
   *  and by an older core. */
  resultsGoBackTo?: ResultsGoBack | null;
}

/** Where results saved inside the Offlane folder go once it is stopped:
 *  back to the folder they were saved in before it was set inside, or to
 *  the Downloads folder where that is unknown or gone. */
export interface ResultsGoBack {
  path: string;
  kind: 'before' | 'downloads';
}

/** How taking in a folder that was in use already stands. */
export interface FolderOpeningView {
  clash: ClashChoice;
  setUpLike: boolean;
  /** The parts not taken in yet: those that are locked wait for the
   *  folder's password on this Mac. */
  left: Part[];
  /** What the folder lacked as it was opened: it was copied over cut
   *  short. */
  short: ShortPart[];
  /** What to say of `short`, if anything is missing. */
  shortWords?: string;
}

/**
 * What an Offlane folder that is in use already holds, as `folder.choose`
 * answers when asked without `use`, for the person to see before it is
 * opened here. Nothing in it is opened that is locked.
 */
export interface FolderInside {
  /** Which Mac the folder names as its user: this one, another, none yet,
   *  or one that can't be told apart from this one now. */
  usedBy: 'this' | 'other' | 'none' | 'unknown';
  /** The name people see for that Mac, as it was when it started using
   *  the folder; left out where the folder doesn't say. Text from the
   *  folder, made safe to show: no control characters, and short. */
  macName?: string;
  /** Whether it has a password, which opens what is private in it. */
  locked: boolean;
  /** How many files each part holds, by its name in `support`, leaving
   *  out those that hold none. */
  holds: { name: string; count: number }[];
  /** Parts holding fewer files than the folder says they should. */
  short: ShortPart[];
  /** What to say of `short`, if anything is missing. */
  shortWords?: string;
  /** Whether another Mac's own settings are there, so this Mac can be set
   *  up like that one. */
  setUpLike: boolean;
  /** When that Mac's own settings were last saved (ms). */
  savedAt?: number;
  version?: number;
  needs?: FolderNeeds;
}

/** What is chosen as a folder in use already is opened here: what is
 *  done where both have the same thing, whether this Mac is set up like
 *  the one that used it, and the folder's password, if it has one and it
 *  was typed. */
export interface FolderOpen {
  clash: ClashChoice;
  setUpLike?: boolean;
  password?: string;
}

/** What can be done with a folder someone picked, as `folder.choose` and
 *  `folder.move` answer when asked without `use`. */
export type FolderPick =
  /** Make the Offlane folder at `path`, which is empty or still to be made. */
  | { use: 'make'; path: string; notes: PickNote[] }
  /** It is an Offlane folder already: use it as it is. `inside` says what
   *  it holds, where it could be read. */
  | { use: 'open'; path: string; notes: PickNote[]; inside?: FolderInside }
  /** It holds other things: make the Offlane folder inside it, at `path`.
   *  `found` is an Offlane folder already inside it, if there is one. */
  | { use: 'inside'; path: string; found?: string; notes: PickNote[] };

export type FolderUse = FolderPick['use'];

export const FOLDER_USES: readonly FolderUse[] = ['make', 'open', 'inside'];

/** What `folder.choose` and `folder.move` answer: what can be done, when
 *  asked without `use`; the folder as it now stands, when it was done. A
 *  move also says where the folder was, which is left as it is for the
 *  person to put in the Trash. */
export type FolderChosen =
  | { done: false; pick: FolderPick }
  | { done: true; view: FolderView; old?: string; results?: FolderResults };

/** Where results are saved after a move: a save folder inside the Offlane
 *  folder moves with it, and one outside it stays where it is. */
export interface FolderResults {
  /** The save folder now. */
  path: string;
  /** Whether it moved with the folder. */
  moved: boolean;
  /** What to tell the person. */
  note: string;
}

/** What a move says of where results now go. */
export const RESULTS_NOTES = {
  moved: 'Results are now saved in the same place inside the moved folder.',
  stayed: 'Results are still saved where they were.',
  notMoved:
    'Results are still saved in the old folder. Choose where they go in Settings.',
} as const;

/** What `folder.trashOld` and `folder.keepOld` answer. */
export interface FolderOldDone {
  view: FolderView;
  /** What to tell the person. */
  note: string;
}

/** What is said once the old place of a moved folder is dealt with. */
export const OLD_NOTES = {
  trashed: 'The old copy of your Offlane folder is in the Trash.',
  kept: 'The old copy of your Offlane folder stays where it is.',
} as const;

/** What `folder.setPassword` answers. */
export interface FolderPasswordSet {
  view: FolderView;
  /** Said once a password is made, so nobody learns it too late. */
  note: string;
}

/** What `folder.check` answers: what Check Folder found. */
export interface FolderChecked {
  view: FolderView;
  /** Things this Mac lacked, taken back from the folder. */
  takenIn: number;
  /** Things the launcher listed wrongly, now put right. */
  listsPutRight: number;
}

/** What is said when a method is refused. Never a path, a key or a
 *  password. */
export const FOLDER_REFUSALS = {
  none: 'There’s no Offlane folder yet. Choose one in Settings.',
  inUse: 'Offlane already uses a folder. Move it, or stop using it first.',
  changed: 'That folder changed. Choose it again.',
  busy: 'The Offlane folder can’t be changed now. Try again in a moment.',
  notNow: 'Your Offlane folder can’t be used now.',
  openForMove: 'That’s an Offlane folder already. Choose an empty folder.',
  sameForMove: 'That’s where your Offlane folder is already.',
  notMade: 'The Offlane folder couldn’t be made there.',
  notMoved: 'Your Offlane folder couldn’t be moved. It’s still where it was.',
  notStopped: 'Offlane couldn’t stop using its folder. Try again.',
  scriptsNotCopied:
    'Your scripts couldn’t be copied out of the Offlane folder, so it’s still in use. Try again.',
  typeFirst: 'Type this folder’s password on this Mac first.',
  notSet: 'The password couldn’t be set. Try again.',
  notElsewhere: 'No other Mac is using your Offlane folder.',
  moving: 'Your Offlane folder is being moved. Try again when it’s done.',
  notOpen:
    'Choose what to do where this Mac and the folder differ only for a folder that’s in use already.',
  elsewhereForMove:
    'Another Mac is using your Offlane folder. Use it on this Mac before moving it.',
  noSpace: 'There isn’t enough space there for your Offlane folder.',
  typeCurrent:
    'Type the folder’s current password to set a new one. If you’ve forgotten it, set a new one on a Mac where it was typed before.',
  useHereFirst:
    'Another Mac is using your Offlane folder. Use it on this Mac before setting a new password.',
  noOld: 'There’s no old copy of your Offlane folder to put in the Trash.',
  oldChanged:
    'The old copy of your Offlane folder has changed or gone, so Offlane left it alone.',
  oldHoldsResults:
    'Results are still saved in the old copy of your Offlane folder. Choose where they go in Settings first.',
  notTrashed:
    'The old copy of your Offlane folder couldn’t be moved to the Trash. You can remove it yourself.',
  notUpdating: 'Your Offlane folder isn’t waiting to be updated.',
  noCopy: 'There’s no copy from before the update to put back.',
  notPutBack: 'The copy from before the update couldn’t be put back.',
} as const;
