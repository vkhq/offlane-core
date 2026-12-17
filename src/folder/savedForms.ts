// SPDX-License-Identifier: GPL-3.0-or-later
// What each file in the Offlane folder's `support` part holds, as types:
// one for each kind's items, one for each part that is one file, and the
// folder's own files. They are built from the types the code keeps each
// thing in, so a field added, removed or changed there changes them too.
//
// The description of every saved form is made from these by
// scripts/folder-forms.ts and kept in the repository, and a test refuses a
// change to a form that an older Offlane would misread. A test also holds
// every file a sample folder was written with, by the real writers, to
// these types, so they can't drift from what is written.
//
// Types only: nothing here runs.
import type { HomeLayout } from '../../shared/folder/homeLayout';
import type { Migrated } from '../../shared/folder/version';
import type { CharacterKept } from '../../shared/launcher/characters/kept';
import type { DisplayPlace } from '../../shared/launcher/displays';
import type { IdleCloserKept } from '../../shared/launcher/idleCloser';
import type { PadPictureType } from '../../shared/launcher/pad';
import type { Quicklink } from '../../shared/launcher/quicklinks';
import type { SnippetFormat } from '../../shared/launcher/richText';
import type { Appearance, SchemeBody } from '../../shared/launcher/scheme';
import type { SoundKept } from '../../shared/launcher/sound';
import type { TranslateKept } from '../../shared/launcher/translate';
import type { LauncherSettings } from '../../shared/launcher/types';
import type { WorkList } from '../../shared/launcher/workSessions';
import type { SignatureKind } from '../../shared/pdf/signatures';
import type { Recipe, RecipeEnd, Values } from '../../shared/recipes/types';
import type { FolderRule, RuleOriginal } from '../../shared/rules/types';
import type { KeptTweak } from '../../shared/tweaks/decide';
import type { Settings } from '../../shared/types';
import type { CustomCommand, SavedLayout } from '../../shared/windows/saved';
import type { LauncherData } from '../launcher/store';
import type { KeyLock } from './key';

/** A path saved as a place and the rest, such as `home:/Movies/a.mp4`. */
type SavedPlace = string;

// ---- Kinds with one file for each item

/** A quicklink: a template that is a path is kept as `path`, a place, and
 *  any other as `template`; its app as a place and by its bundle id. */
export interface QuicklinkForm {
  name: Quicklink['name'];
  template?: Quicklink['template'];
  path?: SavedPlace;
  openWith?: SavedPlace;
  openWithApp?: string;
  alias?: Quicklink['alias'];
  icon?: Quicklink['icon'];
  tags?: Quicklink['tags'];
}

export type SchemeForm = SchemeBody;

export type LayoutForm =
  | ({ of: 'layout' } & Omit<SavedLayout, 'id'>)
  | ({ of: 'command' } & Omit<CustomCommand, 'id'>);

export type SessionForm = WorkList;

/** One of the choices kept as one file each, by its id. */
export type ChoiceForm =
  | TranslateKept
  | CharacterKept
  | { words: string[] }
  | { chosen: string; appearance: Appearance };

export interface SnippetForm {
  name: string;
  text: string;
  keyword: string | null;
  tags: string[];
  format: SnippetFormat;
  created: number;
}

export interface RecipeForm {
  /** The recipe, with a folder it saves in kept as a place. */
  recipe: Omit<Recipe, 'end'> & {
    end: Omit<RecipeEnd, 'save'> & {
      save: Exclude<RecipeEnd['save'], object> | { folder: SavedPlace };
    };
  };
  created: number;
}

export interface RuleForm {
  /** The rule, its folders as places. */
  rule: Omit<FolderRule, 'folder' | 'original'> & {
    folder: SavedPlace;
    original: Exclude<RuleOriginal, object> | { moveTo: SavedPlace };
  };
}

export interface PadForm {
  title: string;
  text: string;
  created: number;
  pinned: boolean;
  binned: number | null;
}

export interface PadPictureForm {
  page: string;
  type: PadPictureType;
  /** Its bytes, as base64. */
  bytes: string;
  created: number;
}

export interface SignatureForm {
  label: string;
  kind: SignatureKind;
  made: number;
  width: number;
  height: number;
  /** The PNG, as base64. */
  png: string;
}

/** One session of a day's History. */
export interface HistorySessionForm {
  id: string;
  toolId: string;
  title: string;
  summary: string;
  meta: Record<string, unknown>;
  state: string;
  createdAt: number;
  updatedAt: number;
  /** Where each finished run's results are, as places, by run. */
  results?: Record<string, SavedPlace[]>;
}

/** A file a day's sessions name by token. */
export interface HistoryFileForm {
  token: string;
  path: SavedPlace;
  name: string;
  size: number;
  type: string;
}

export interface HistoryForm {
  sessions: HistorySessionForm[];
  files: HistoryFileForm[];
}

// ---- Parts that are one file

/** Settings named as `section.name`, each section's names as its own. */
type Named<Section extends string, T> = {
  [K in keyof T & string as `${Section}.${K}`]?: T[K];
};

/** `settings.json`: the settings that go everywhere, one flat list. Which
 *  names it holds is the register's to say; the folder's description
 *  lists them. Tools and tweaks are named by their ids. */
export type SettingsForm = Named<'app', Settings> &
  Named<'launcher', LauncherSettings> & {
    [tool: `tools.${string}`]: Values;
  } & {
    [tweak: `tweaks.${string}`]: KeptTweak;
  };

/** `shortcuts.json`: aliases, hotkeys, pins and hidden items. */
export type ShortcutsForm = Pick<LauncherData, 'bindings' | 'pins' | 'hidden'>;

/** `learnt.locked`: learnt ranking and calculator history. */
export type LearntForm = Pick<
  LauncherData,
  'frecency' | 'affinity' | 'kindAffinity' | 'calcHistory'
>;

/** `this-mac.json`: this Mac's own settings, for setting up a new one. */
export type ThisMacForm = Named<'app', Settings> &
  Named<'launcher', LauncherSettings> & {
    mac: string;
    displays: DisplayPlace[];
    idleCloser: IdleCloserKept;
    sound: SoundKept;
    home?: HomeLayout;
  };

// ---- The folder's own files

/** `version.json`. Its first three keys never change, in any version. */
export interface VersionForm {
  version: number;
  needs: number;
  writtenBy: string;
  migrated: Migrated[];
}

/** `folder.json`. */
export interface FolderForm {
  id: string;
  /** When the folder was made, as an ISO 8601 time. */
  made: string;
  /** The Mac that uses it. */
  usedBy?: string;
  /** The name people see for the Mac that uses it, with that Mac's id: the
   *  name is that Mac's only while `usedBy` names the same id. */
  usedByName?: { mac: string; name: string };
  /** Its key, locked by its password. */
  keyLock?: KeyLock;
}

/** `contents.json`: how many files each part should hold. */
export interface ContentsForm {
  format: number;
  needs: number;
  parts: Record<string, number>;
}

/**
 * Every saved form, by its name in the description: a kind's name for its
 * items' values, a part's name for its file's value, and the folder's own
 * files by theirs. A new kind or part that isn't named here fails a test.
 */
export interface SavedForms {
  quicklink: QuicklinkForm;
  scheme: SchemeForm;
  layout: LayoutForm;
  session: SessionForm;
  choice: ChoiceForm;
  snippet: SnippetForm;
  recipe: RecipeForm;
  rule: RuleForm;
  pad: PadForm;
  padPicture: PadPictureForm;
  signature: SignatureForm;
  history: HistoryForm;
  settings: SettingsForm;
  shortcuts: ShortcutsForm;
  learnt: LearntForm;
  thisMac: ThisMacForm;
  version: VersionForm;
  folder: FolderForm;
  contents: ContentsForm;
}
