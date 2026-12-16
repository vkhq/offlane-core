// The launcher's app commands, as data, and the check every run request
// passes before main acts on it. No Electron, Node or React imports, so the
// launcher page, main and the unit tests all load it.
import { calcParts, colourOfAnswer } from './calc/answer';
import {
  CHARACTER_FINDER_COMMAND,
  characterOf,
  type CharacterRow,
} from './characters/view';
import type { NumberStyle } from './calc/numbers';
import { FORGET_DISPLAYS_COMMAND, SAVE_DISPLAYS_COMMAND } from './displays';
import { MENU_SEARCH_COMMAND, menuIdOf } from './menus';
import { PICK_COLOUR_COMMAND, RECENT_COLOURS_COMMAND } from './colourSampler';
import { isScreenTextId, SCREEN_TEXT_COMMAND } from './screenText';
import { CAPTURE_COMMANDS } from '../capture/types';
import { RECORD_COMMANDS } from '../capture/recording';
import { SAVE_FOLDER_NAME } from '../saveFolder';
import {
  isSaidId,
  SAID_ACTIONS,
  SEARCH_RECORDINGS_COMMAND,
} from '../recordings/said';
import { isQrId, QR_CODE_COMMAND, WIFI_QR_COMMAND } from './qrCode';
import { READ_ALOUD_COMMANDS } from './readAloud';
import { isQuickAddId, QUICK_ADD_COMMAND } from './quickAdd';
import { AGENDA_COMMAND, isAgendaId } from '../agenda/screens';
import { TODAY_COMMAND } from '../agenda/todayRows';
import { IDLE_CLOSER_COMMAND } from './idleCloser';
import { WORK_SESSION_COMMANDS } from './workSessions';
import { SHELF_COMMANDS } from './shelf';
import {
  PROJECT_ACTIONS,
  PROJECT_COMMANDS,
  projectActionTitle,
  projectOfItem,
} from '../projects/launcher';
import { EDGE_TRAY_COMMANDS } from './edgeTray';
import { FOLDER_COMMANDS } from '../folder/launcherCommands';
import {
  MUTE_MICS_COMMAND,
  NEXT_OUTPUT_COMMAND,
  SOUND_OUTPUTS_COMMAND,
  UNMUTE_MICS_COMMAND,
} from './sound';
import {
  WINDOW_LIST_ACTIONS,
  WINDOW_LIST_COMMAND,
  windowIdOf,
} from '../windows/windowList';
import { isTravelId } from './travel';
import { DISMISS_NOTIFICATIONS_COMMAND } from './notificationCenter';
import { WIPE_LOCK_COMMAND } from './wipeLock';
import { PERMISSION_CHECK_COMMANDS } from './permissionCheck';
import { BRIGHTER_DISPLAY_COMMAND, DIMMER_DISPLAY_COMMAND } from './brightness';
import type { ColourFormat } from './calc/colour';
import { CALC_ANSWER_ID, type CalcAnswer, checkAnswer } from './calc/types';
import {
  CLIP_IMAGE_TOOLS,
  clipIdOf,
  PASTE_PLAIN_COMMAND,
  RESHAPE_COMMAND,
  reshapeIdOfItem,
} from './clipboard';
import type { ReshapeId } from '../text/reshape';
import { IN_ORDER_COMMANDS, isJoinWith, NOT_LINKED } from './clipboard/inOrder';
import {
  ALL_CAPTURE_TOOLS,
  CAPTURE_ACTIONS,
  captureOf,
  CLEAR_OUT_COMMAND,
  SCREENSHOT_FINDER_COMMAND,
} from './screenshotFinder';
import { isFallbackLink } from './fallbacks';
import { PASTE_COPIED_ID } from './pasteRow';
import { FINDER_REFUSED_ID } from './finder';
import {
  heldFileOf,
  heldFileTitle,
  heldInsideOf,
  heldOnlyDone,
  parseHeldRowId,
} from './held';
import { runIdOf } from './finished';
import { CHOICE_ID } from './launch';
import { checkArgs, QUICKLINK_ACTIONS, quicklinkIdOf } from './quicklinks';
import { isLibraryId } from './quicklinks-library';
import { NEW_TIMER_ID } from './timers';
import { phraseRowOf } from './systemPhrases';
import { checkStop } from './dial';
import { isProcessItemId, PROCESS_ACTIONS } from './processRows';
import { AUTOMATION_REFUSED_ID, SYSTEM_COMMANDS } from './systemCommands';
import {
  COMMON_FOLDER_ACTIONS,
  type CommonFolder,
  commonFolderOf,
} from './commonFolders';
import { isSettingId } from './settingsPanes';
import { SCRIPT_ACTIONS, scriptFallbackIdOf, scriptIdOf } from './scripts';
import { SNIPPET_ACTIONS, snippetIdOf } from './snippets';
import { PAD_ACTIONS, padIdOf } from './pad';
import { RECIPE_ACTIONS, recipeIdOfItem } from '../recipes/launcher';
import { WINDOW_COMMANDS, WINDOW_MORE_COMMANDS } from '../windows/commands';
import { windowSetOf } from '../windows/saved';
import {
  pairOf,
  sourceRowOf,
  TRANSLATE_COMMAND,
  type TranslatePair,
  TRANSLATION_ID,
} from './translate';
import type {
  ActionDescriptor,
  ActionGroup,
  ActionId,
  LauncherItem,
  RunRequest,
  Source,
} from './types';

/** App commands: items that do something in Offlane, or to the Mac, rather
 *  than open a tool. */
export const APP_COMMANDS = [
  {
    id: 'command:open-offlane',
    title: 'Open Offlane',
    keywords: ['home', 'main window', 'show'],
  },
  { id: 'command:history', title: 'History', keywords: ['recent', 'past'] },
  {
    id: 'command:settings',
    title: 'Settings',
    keywords: ['preferences', 'options'],
  },
  {
    id: 'command:show-save-folder',
    title: `Show ${SAVE_FOLDER_NAME}`,
    // Its old name still finds it.
    keywords: ['downloads', 'output', 'finder', 'reveal', 'save folder'],
  },
  ...FOLDER_COMMANDS,
  {
    id: 'command:pause-downloads',
    title: 'Pause All Downloads',
    keywords: ['stop', 'hold'],
  },
  {
    id: 'command:resume-downloads',
    title: 'Resume All Downloads',
    keywords: ['continue', 'start', 'unpause'],
  },
  {
    id: 'command:calc-history',
    title: 'Calculator History',
    keywords: ['sums', 'maths', 'answers', 'results'],
  },
  {
    id: 'command:create-quicklink',
    title: 'Create Quicklink',
    keywords: ['new link', 'bookmark', 'url', 'website'],
  },
  {
    id: 'command:create-quicklink-from-tab',
    title: 'Create Quicklink from Tab',
    keywords: ['browser', 'page', 'current', 'bookmark', 'save link', 'url'],
  },
  {
    id: 'command:edit-quicklinks',
    title: 'Edit Quicklinks',
    keywords: ['delete', 'change', 'manage', 'links', 'alias'],
  },
  {
    id: 'command:quicklink-library',
    title: 'Add Quicklink from Library',
    keywords: ['google', 'youtube', 'wikipedia', 'search engines'],
  },
  {
    id: 'command:export-quicklinks',
    title: 'Export Quicklinks',
    keywords: ['backup', 'json', 'save', 'links file'],
  },
  {
    id: 'command:import-quicklinks',
    title: 'Import Quicklinks',
    keywords: ['restore', 'json', 'load', 'links file'],
  },
  {
    id: 'command:start-timer',
    title: 'Start Timer',
    keywords: ['countdown', 'alarm', 'remind', 'stopwatch'],
  },
  {
    id: 'command:pomodoro',
    title: 'Start Pomodoro',
    keywords: ['focus', 'timer', 'break', 'work'],
  },
  {
    id: 'command:timers',
    title: 'Timers',
    keywords: ['running', 'cancel timer', 'stop timer', 'countdown'],
  },
  {
    id: 'command:clipboard-history',
    title: 'Clipboard History',
    keywords: ['copied', 'copy', 'paste', 'pasteboard'],
  },
  PASTE_PLAIN_COMMAND,
  ...IN_ORDER_COMMANDS,
  RESHAPE_COMMAND,
  TRANSLATE_COMMAND,
  CHARACTER_FINDER_COMMAND,
  SCREENSHOT_FINDER_COMMAND,
  CLEAR_OUT_COMMAND,
  SAVE_DISPLAYS_COMMAND,
  FORGET_DISPLAYS_COMMAND,
  MENU_SEARCH_COMMAND,
  PICK_COLOUR_COMMAND,
  RECENT_COLOURS_COMMAND,
  SCREEN_TEXT_COMMAND,
  ...CAPTURE_COMMANDS,
  ...RECORD_COMMANDS,
  SEARCH_RECORDINGS_COMMAND,
  QR_CODE_COMMAND,
  WIFI_QR_COMMAND,
  ...READ_ALOUD_COMMANDS,
  QUICK_ADD_COMMAND,
  AGENDA_COMMAND,
  TODAY_COMMAND,
  IDLE_CLOSER_COMMAND,
  ...WORK_SESSION_COMMANDS,
  ...SHELF_COMMANDS,
  ...PROJECT_COMMANDS,
  ...EDGE_TRAY_COMMANDS,
  NEXT_OUTPUT_COMMAND,
  SOUND_OUTPUTS_COMMAND,
  MUTE_MICS_COMMAND,
  UNMUTE_MICS_COMMAND,
  WINDOW_LIST_COMMAND,
  DISMISS_NOTIFICATIONS_COMMAND,
  WIPE_LOCK_COMMAND,
  ...PERMISSION_CHECK_COMMANDS,
  BRIGHTER_DISPLAY_COMMAND,
  DIMMER_DISPLAY_COMMAND,
  {
    id: 'command:search-snippets',
    title: 'Search Snippets',
    keywords: ['text', 'insert', 'paste', 'saved text', 'templates'],
  },
  {
    id: 'command:create-snippet',
    title: 'Create Snippet',
    keywords: ['new snippet', 'save text', 'template'],
  },
  {
    id: 'command:new-script',
    title: 'New Script',
    keywords: ['create script', 'script command', 'shell', 'template'],
  },
  {
    id: 'command:import-snippets',
    title: 'Import Snippets',
    keywords: ['json', 'load', 'snippets file'],
  },
  {
    id: 'command:export-snippets',
    title: 'Export Snippets',
    keywords: ['backup', 'json', 'save', 'snippets file'],
  },
  {
    id: 'command:export-everything',
    title: 'Export Everything',
    keywords: ['backup', 'back up', 'save', 'password', 'move to a new mac'],
  },
  {
    id: 'command:import-backup',
    title: 'Import Backup',
    keywords: ['restore', 'load', 'backup file', 'everything'],
  },
  {
    id: 'command:restore-backup',
    title: 'Restore Backup',
    keywords: ['automatic', 'earlier', 'bring back', 'undo'],
  },
  {
    id: 'command:automatic-backups',
    title: 'Automatic Backups',
    keywords: ['daily', 'weekly', 'schedule', 'back up'],
  },
  {
    id: 'command:choose-file',
    title: 'Choose a File…',
    keywords: ['open', 'pick', 'browse', 'hold', 'file'],
  },
  {
    id: 'command:search-file-contents',
    title: 'Search File Contents',
    keywords: ['inside', 'text', 'words', 'find in files', 'contains'],
  },
  {
    id: 'command:keep-open',
    title: 'Keep Launcher Open',
    keywords: ['pin', 'stay', 'lock', 'on top'],
  },
  {
    id: 'command:about-launcher',
    title: 'About Launcher',
    keywords: ['help', 'shortcuts', 'keys', 'version'],
  },
  // Reached by ⌘, alone, and not listed: a search for "settings" finds
  // what it always has.
  {
    id: 'command:launcher-settings',
    title: 'Launcher Settings',
    keywords: [],
    unlisted: true,
  },
  // The row under a page of files found by their contents: only that view
  // lists it.
  {
    id: 'command:more-file-contents',
    title: 'Show More Results',
    keywords: [],
    unlisted: true,
  },
  // Not listed with the rest: the service hands this row out itself, and
  // only while sign-in is on, so no face lists it while it is off.
  {
    id: 'command:account',
    title: 'Offlane Account',
    keywords: ['account', 'sign in', 'sign out', 'profile'],
    unlisted: true,
  },
  ...SYSTEM_COMMANDS,
  ...WINDOW_COMMANDS,
  ...WINDOW_MORE_COMMANDS,
] as const;

export type CommandId = (typeof APP_COMMANDS)[number]['id'];

/** The kinds of item a run names: a row's source, or one of the folders
 *  everyone has, which is drawn as a file row but kept as apps are. */
export type CheckedKind = Source | 'folder';

/** What can be done to each kind of item, the first being what ↵ does. */
export const ITEM_ACTIONS = {
  tool: [
    'open',
    'open-background',
    'set-alias',
    'set-hotkey',
    'copy-deep-link',
    'pin',
    'unpin',
    'hide-item',
    'reset-ranking',
  ],
  command: [
    'run',
    'set-alias',
    'set-hotkey',
    'copy-deep-link',
    'pin',
    'unpin',
    'hide-item',
    'reset-ranking',
  ],
  // Those for an app that runs are offered only while it does (see
  // appActions.ts).
  app: [
    'open',
    'reveal',
    'copy-path',
    'show-info',
    'hide-app',
    'quit-app',
    'restart-app',
    'force-quit-app',
    'remove-app',
    'set-alias',
    'set-hotkey',
    'copy-deep-link',
    'pin',
    'unpin',
    'hide-item',
    'reset-ranking',
  ],
  file: [
    'open',
    'reveal',
    'quick-look',
    'copy-file',
    'copy-path',
    'copy-name',
    'trash',
  ],
  output: [
    'open',
    'reveal',
    'quick-look',
    'copy-file',
    'copy-path',
    'copy-name',
    'trash',
  ],
  setting: [
    'open',
    'set-alias',
    'set-hotkey',
    'copy-deep-link',
    'pin',
    'unpin',
    'hide-item',
    'reset-ranking',
  ],
  fallback: ['open'],
  context: ['open'],
  // Those that copy a colour are offered only for an answer that is one
  // (see calcActions).
  calc: [
    'copy-result',
    'copy-expression',
    'copy-hex',
    'copy-rgb',
    'copy-hsl',
    'copy-oklch',
    'copy-swiftui',
  ],
  quicklink: QUICKLINK_ACTIONS,
  library: ['add'],
  timer: ['cancel-timer'],
  'new-timer': ['start-timer'],
  // Each copy offers only what fits it: Pin or Unpin, as it is, and the
  // link's actions only for a link (see the clipboard view).
  clip: [
    'paste-clip',
    'copy-clip',
    'open-link',
    'download-video',
    'show-qr-code',
    'read-aloud',
    'pin',
    'unpin',
    'delete-clip',
    'delete-all-clips',
    'pick-clip',
    'paste-in-order',
    'paste-together',
    'reshape-clip',
  ],
  snippet: SNIPPET_ACTIONS,
  script: SCRIPT_ACTIONS,
  // What ↵ does with what is held, opening the tool to adjust it, and
  // keeping a tool's row at the top for files of its kind, or never.
  // A row that runs can also save, this once, where Settings doesn't say.
  held: [
    'do',
    'adjust',
    'save-elsewhere',
    'set-hotkey',
    'pin',
    'unpin',
    'hide-item',
  ],
  // A run that ended lately: each offers those that fit it (finished.ts).
  run: [
    'open',
    'reveal',
    'quick-look',
    'copy-file',
    'hold',
    'try-again',
    'change-settings',
    'undo',
    'repeat',
    'dismiss',
  ],
  // A first-run hint: the Finder one turns it on; each can be put away.
  hint: ['open', 'dismiss'],
  // The view's rows offer what fits them: the translation is pasted or
  // copied, and a row of the list a source is chosen from is only used.
  translation: [
    'replace-selection',
    'paste-translation',
    'copy-translation',
    'swap-languages',
    'choose-source',
    'use-language',
    'save-pair',
  ],
  // Two languages saved as a command: it opens the view with them.
  'translate-pair': [
    'run',
    'set-alias',
    'set-hotkey',
    'copy-deep-link',
    'reset-ranking',
    'delete-pair',
  ],
  // A saved window layout, or a window command of the person's own: ↵
  // lays the windows out.
  'window-layout': [
    'run',
    'set-alias',
    'set-hotkey',
    'copy-deep-link',
    'reset-ranking',
    'delete-window-set',
  ],
  // A cell of Character Finder's grid offers what fits it (see
  // characterActions); one of the grid a skin tone is chosen from is only
  // used.
  character: [
    'paste-character',
    'copy-character',
    'set-skin-tone',
    'use-skin-tone',
    'set-character-words',
    'clear-recent-characters',
  ],
  // A thumbnail of Screenshot Finder's grid; a tool it is sent to is
  // offered beside these (see checkRunRequest).
  capture: CAPTURE_ACTIONS,
  // A row of Menu Search: a command of the app in front is used; the row
  // that asks for Accessibility, and the one that reads a list cut short
  // again, each do only that.
  menu: ['press-menu-item', 'allow-accessibility', 'read-menus-again'],
  // A row of Window List: a window's own actions, and those of the rows
  // that ask for a permission or pick a display or a layout for it. Which
  // a row has is the feature's to say (see WINDOW_LIST_ACTIONS).
  window: WINDOW_LIST_ACTIONS,
  // A journey typed in the search shows its travel time in a view, whose
  // row copies it; either opens it in Maps.
  travel: ['show-travel-time', 'copy-travel-time', 'open-in-maps'],
  // What Copy Text from Screen found: a link is opened or copied, other
  // text only copied; the row that asks for Screen Recording only asks.
  'screen-code': ['open-link', 'copy-screen-text', 'allow-screen-recording'],
  // A QR code made: its picture copied or saved, and its text copied.
  'qr-code': ['copy-qr-code', 'save-qr-code', 'copy-qr-text'],
  // A Pad page opens in Pad; its text can be copied, or it put in the bin.
  pad: PAD_ACTIONS,
  // One of the folders everyone has, offered by name (commonFolders.ts):
  // a file row's actions, but never Move to Trash, and kept as apps are.
  folder: COMMON_FOLDER_ACTIONS,
  // A row offered for a phrase: each offers only what fits it, as its
  // feature says. None has a hotkey or a link: it is for what was typed.
  // A row of Reshape Text: its result is pasted, or copied.
  reshape: ['paste-reshaped', 'copy-reshaped'],
  phrase: [
    'run',
    'stay-awake',
    'stay-awake-screen-off',
    'let-sleep',
    'copy-free-port',
    // An answer row's value, as the calculator's is copied.
    'copy-result',
  ],
  // A process in one of the lists of the Mac's commands: each offers only
  // what fits it, as its list says. None has a hotkey or a link, and only
  // a press in the panel ends one.
  process: PROCESS_ACTIONS,
  // A kept recipe: ↵ runs it on the files held, or Finder's selection.
  recipe: RECIPE_ACTIONS,
  // A project opens, or is switched to; a part of one only opens.
  project: PROJECT_ACTIONS,
  // Quick Add's rows: what was typed is added, and what was added undone.
  'quick-add': ['add', 'undo'],
  // A passage found in a recording: ↵ opens it at that moment.
  said: SAID_ACTIONS,
  // An event: ↵ joins its call, where it has one.
  agenda: [
    'join-call',
    'record-meeting',
    'allow-calendar',
    'tick-off',
    'move-to-tomorrow',
    'focus-on-this',
    'allow-reminders',
  ],
} as const satisfies Record<CheckedKind, readonly ActionId[]>;

/**
 * What ⌘↵ does to each kind of item, if anything. Not simply the second
 * action: for a command that would be Reset Ranking, which a shortcut
 * shouldn't do by surprise.
 */
export const SECONDARY_ACTION: Record<CheckedKind, ActionId | null> = {
  tool: 'open-background',
  command: null,
  app: 'reveal',
  file: 'reveal',
  output: 'reveal',
  setting: null,
  fallback: null,
  context: null,
  calc: 'copy-expression',
  quicklink: null,
  library: null,
  timer: null,
  'new-timer': null,
  clip: 'copy-clip',
  snippet: 'copy-snippet',
  script: null,
  held: 'adjust',
  run: 'reveal',
  hint: null,
  translation: 'copy-translation',
  'translate-pair': null,
  // ⌘C copies one (ACTION_KEYS), as it does anywhere on a Mac.
  character: null,
  capture: 'reveal',
  menu: null,
  'window-layout': null,
  window: null,
  travel: 'open-in-maps',
  'screen-code': 'copy-screen-text',
  'qr-code': 'save-qr-code',
  pad: 'copy-pad-page',
  folder: 'reveal',
  // Don't Sleep's dial: the screen may turn off meanwhile.
  phrase: 'stay-awake-screen-off',
  recipe: null,
  project: 'edit',
  reshape: 'copy-reshaped',
  // What ⌘↵ does is each list's own to say, in its footer.
  process: null,
  'quick-add': null,
  said: null,
  agenda: 'record-meeting',
};

/** What ⌘↵ does to an item, if it has that action: a run's row offers only
 *  what fits it. */
export function secondaryOf(item: {
  source: Source;
  actions: readonly ActionId[];
}): ActionId | null {
  // A run that failed: open its tool to change its settings.
  const secondary =
    item.source === 'run' && !item.actions.includes('reveal')
      ? 'change-settings'
      : SECONDARY_ACTION[item.source];
  if (!secondary || !item.actions.includes(secondary)) return null;
  // What ↵ already does isn't offered again.
  return item.actions[0] === secondary ? null : secondary;
}

const ACTION_TITLES: Record<ActionId, string> = {
  open: 'Open Tool',
  'open-background': 'Open in Background Tab',
  run: 'Run Command',
  reveal: 'Reveal in Finder',
  'copy-file': 'Copy File',
  'copy-path': 'Copy Path',
  'copy-name': 'Copy Name',
  'show-info': 'Show Info',
  'hide-app': 'Hide Application',
  'quit-app': 'Quit Application',
  'restart-app': 'Restart Application',
  'force-quit-app': 'Force Quit Application',
  'remove-app': 'Remove App…',
  'quick-look': 'Quick Look',
  'open-in-tool': 'Open in Tool',
  'quick-run': 'Run with Defaults',
  trash: 'Move to Trash',
  'copy-result': 'Copy Answer',
  'copy-expression': 'Copy Calculation',
  'copy-hex': 'Copy as Hex',
  'copy-rgb': 'Copy as RGB',
  'copy-hsl': 'Copy as HSL',
  'copy-oklch': 'Copy as OKLCH',
  'copy-swiftui': 'Copy as SwiftUI',
  fill: 'Fill In…',
  edit: 'Edit Quicklink',
  delete: 'Delete Quicklink',
  add: 'Add Quicklink',
  'start-timer': 'Start Timer',
  'cancel-timer': 'Cancel Timer',
  'set-alias': 'Set Alias…',
  'set-hotkey': 'Set Hotkey…',
  'copy-deep-link': 'Copy Deep Link',
  'reset-ranking': 'Reset Ranking',
  'paste-clip': 'Paste',
  'copy-clip': 'Copy to Clipboard',
  'open-link': 'Open in Browser',
  'download-video': 'Download Video',
  pin: 'Pin',
  unpin: 'Unpin',
  'hide-item': 'Hide from Launcher',
  // Main names it for where it saves (see listActions).
  'save-elsewhere': 'Run and Save Elsewhere',
  'delete-clip': 'Delete',
  'delete-all-clips': 'Delete All',
  'pick-clip': 'Add to Paste in Order',
  'paste-in-order': 'Paste in Order',
  // The clipboard view names each by how it joins them.
  'paste-together': 'Paste All Together',
  'reshape-clip': 'Reshape…',
  'paste-reshaped': 'Paste',
  'copy-reshaped': 'Copy to Clipboard',
  'insert-snippet': 'Paste Snippet',
  'copy-snippet': 'Copy to Clipboard',
  'edit-snippet': 'Edit Snippet',
  'delete-snippet': 'Delete Snippet',
  'run-script': 'Run Script',
  do: 'Open in Tool',
  adjust: 'Adjust',
  hold: 'Hold Its Files',
  dismiss: 'Dismiss',
  'try-again': 'Try Again',
  'change-settings': 'Change Settings',
  undo: 'Undo: Move to Trash',
  repeat: 'Choose Again',
  'replace-selection': 'Replace Selection',
  'paste-translation': 'Paste',
  'copy-translation': 'Copy to Clipboard',
  'swap-languages': 'Swap Languages',
  'choose-source': 'Translate From…',
  'use-language': 'Use This Language',
  'save-pair': 'Save as Command',
  'delete-pair': 'Delete Command',
  'delete-window-set': 'Delete Command',
  'paste-character': 'Paste',
  'copy-character': 'Copy to Clipboard',
  'set-skin-tone': 'Choose Skin Tone…',
  'use-skin-tone': 'Use This Skin Tone',
  'set-character-words': 'Set Search Words…',
  'clear-recent-characters': 'Clear Used Lately',
  'press-menu-item': 'Use Menu Item',
  'allow-accessibility': 'Allow Accessibility',
  'read-menus-again': 'Read the Menus Again',
  'switch-to-window': 'Switch to Window',
  'close-window': 'Close Window',
  'minimise-window': 'Minimise Window',
  'move-window-to-display': 'Move to Display…',
  'lay-out-window': 'Lay Out Window…',
  'allow-screen-recording': 'Allow Screen Recording',
  'move-window-here': 'Move Window Here',
  'use-window-layout': 'Use This Layout',
  'show-travel-time': 'Show Travel Time',
  'copy-travel-time': 'Copy Travel Time',
  'open-in-maps': 'Open in Maps',
  'open-pad-page': 'Open in Pad',
  'copy-pad-page': 'Copy Text',
  'delete-pad-page': 'Move to Bin',
  'stay-awake': 'Stay Awake',
  'stay-awake-screen-off': 'Screen May Turn Off',
  'let-sleep': 'Let the Mac Sleep',
  'copy-screen-text': 'Copy to Clipboard',
  'show-qr-code': 'Show as QR Code',
  'copy-qr-code': 'Copy Picture',
  'save-qr-code': 'Save as PNG',
  'copy-qr-text': 'Copy Text',
  'read-aloud': 'Read Aloud',
  'end-process': 'End Process',
  'force-end-process': 'Force End',
  'end-parent': 'End What Starts It',
  'open-local': 'Open in Browser',
  'copy-address': 'Copy Address',
  'copy-free-port': 'Copy Port',
  'copy-pid': 'Copy Process ID',
  'stay-awake-until': 'Don’t Sleep Until It Ends',
  'switch-to-app': 'Switch to App',
  'open-airplay-setting': 'Open AirPlay Settings',
  'open-activity-board': 'Open Activity Board',
  'open-moment': 'Play from Here',
  'leave-out': 'Leave Out of Search',
  'show-more': 'Show More',
  'join-call': 'Join Call',
  'record-meeting': 'Record This Meeting',
  'allow-calendar': 'Allow Calendar',
  'tick-off': 'Tick Off',
  'move-to-tomorrow': 'Move to Tomorrow',
  'focus-on-this': 'Focus on This',
  'allow-reminders': 'Allow Reminders',
};

/** The actions that copy an answer that is a colour, and the format each
 *  copies it in. */
export const COLOUR_ACTIONS: Partial<Record<ActionId, ColourFormat>> = {
  'copy-hex': 'hex',
  'copy-rgb': 'rgb',
  'copy-hsl': 'hsl',
  'copy-oklch': 'oklch',
  'copy-swiftui': 'swiftui',
};

/** What can be done to a calculation: a colour can be copied in every
 *  format, and anything else only as it is. */
export function calcActions(answer: Pick<CalcAnswer, 'copy'>): ActionId[] {
  const all: readonly ActionId[] = ITEM_ACTIONS.calc;
  return colourOfAnswer(answer)
    ? [...all]
    : all.filter((id) => !Object.hasOwn(COLOUR_ACTIONS, id));
}

/** A calculation's row, but for its id: its lines as they are and in parts
 *  to colour, a colour's swatch, and what can be done to it. Every face
 *  builds the row with this, so that each draws the same. */
export function calcRow(
  answer: CalcAnswer,
  separators: NumberStyle,
): Pick<LauncherItem, 'source' | 'title' | 'subtitle' | 'calc' | 'actions'> {
  return {
    source: 'calc',
    title: answer.result,
    subtitle: answer.expression,
    calc: calcParts(answer, separators),
    actions: calcActions(answer),
  };
}

/** Keys that do an action from a list, without the ⌘K panel. */
export const ACTION_KEYS: Partial<Record<ActionId, string>> = {
  pin: '⌘⇧P',
  unpin: '⌘⇧P',
  'delete-clip': '⌃X',
  'copy-file': '⌘C',
  'copy-character': '⌘C',
};

/** Other words an action is found by in the ⌘K panel. */
const ACTION_KEYWORDS: Partial<Record<ActionId, string[]>> = {
  reveal: ['finder', 'show', 'folder', 'where'],
  'quick-look': ['preview', 'look', 'see'],
  'copy-file': ['clipboard', 'paste'],
  'copy-path': ['location', 'folder'],
  'copy-name': ['file name', 'title'],
  'show-info': ['details', 'version', 'about', 'get info'],
  'quit-app': ['close', 'exit', 'stop'],
  'restart-app': ['relaunch', 'reopen', 'quit'],
  'force-quit-app': ['kill', 'stuck', 'frozen', 'not responding'],
  'remove-app': ['uninstall', 'delete', 'trash', 'leftovers'],
  trash: ['delete', 'remove', 'bin'],
  'set-alias': ['nickname', 'abbreviation', 'shortcut'],
  'set-hotkey': ['shortcut', 'keyboard', 'key'],
  'copy-deep-link': ['url', 'address', 'share', 'clipboard'],
  'reset-ranking': ['forget', 'order'],
  'open-background': ['tab', 'behind'],
  'copy-clip': ['clipboard'],
  'copy-snippet': ['clipboard'],
  'paste-clip': ['insert'],
  'pick-clip': ['paste in order', 'queue', 'sequence'],
  'reshape-clip': ['uppercase', 'lowercase', 'sort', 'json', 'base64'],
  'insert-snippet': ['paste'],
  'delete-clip': ['remove', 'forget'],
  'delete-all-clips': ['remove', 'clear', 'forget'],
  delete: ['remove'],
  'delete-snippet': ['remove'],
  'copy-pad-page': ['clipboard', 'markdown', 'text'],
  'delete-pad-page': ['remove', 'bin', 'trash'],
  'open-link': ['browser', 'web'],
  pin: ['keep', 'favourite', 'top'],
  'hide-item': ['remove', 'never', 'turn off', 'hide'],
  'save-elsewhere': ['folder', 'beside', 'original', 'save'],
  'cancel-timer': ['stop'],
  'copy-translation': ['clipboard'],
  'paste-translation': ['insert'],
  'replace-selection': ['paste', 'insert', 'selected'],
  'swap-languages': ['reverse', 'switch', 'back'],
  'choose-source': ['language', 'source', 'detect'],
  'save-pair': ['keep', 'hotkey', 'pair'],
  'delete-pair': ['remove'],
  'delete-window-set': ['remove'],
  'copy-character': ['clipboard'],
  'paste-character': ['insert'],
  'set-skin-tone': ['colour', 'tone', 'skin'],
  'set-character-words': ['keywords', 'find', 'name', 'tag'],
  'clear-recent-characters': ['forget', 'recent', 'remove'],
  'press-menu-item': ['click', 'choose', 'press', 'run'],
  'allow-accessibility': ['permission', 'system settings'],
  'switch-to-window': ['focus', 'raise', 'go to', 'show'],
  'close-window': ['shut', 'remove'],
  'minimise-window': ['minimize', 'dock', 'hide'],
  'move-window-to-display': ['screen', 'monitor'],
  'lay-out-window': ['resize', 'half', 'tile', 'position'],
  'allow-screen-recording': ['permission', 'system settings', 'pictures'],
  undo: ['trash', 'delete', 'remove'],
  'stay-awake': ['keep awake', 'caffeinate', 'no sleep'],
  'stay-awake-screen-off': ['display', 'dim', 'screen off'],
  'let-sleep': ['stop', 'allow sleep'],
  'end-process': ['kill', 'quit', 'stop'],
  'force-end-process': ['kill', 'force quit', 'stuck'],
  'end-parent': ['kill', 'for good', 'watcher'],
  'open-local': ['localhost', 'browser', 'web'],
  'copy-address': ['url', 'localhost', 'clipboard'],
  'copy-pid': ['pid', 'number', 'clipboard'],
  'stay-awake-until': ['caffeinate', 'keep awake', 'no sleep'],
  'switch-to-app': ['show', 'front', 'focus'],
  'open-airplay-setting': ['system settings', 'receiver'],
  'open-activity-board': ['graphs', 'history', 'monitor'],
};

/** The order of the ⌘K panel's groups. */
const GROUP_ORDER: Record<ActionGroup, number> = {
  main: 0,
  file: 1,
  tools: 2,
  danger: 3,
};

/** Actions put in the panel's order, by group; within one, as given. */
export const orderActions = (
  actions: readonly ActionDescriptor[],
): ActionDescriptor[] =>
  actions
    .map((action, place) => ({ action, place }))
    .sort(
      (a, b) =>
        GROUP_ORDER[a.action.group] - GROUP_ORDER[b.action.group] ||
        a.place - b.place,
    )
    .map(({ action }) => action);

/** Actions on the item's file, rather than the item itself. */
const FILE_ACTIONS: readonly ActionId[] = [
  'reveal',
  'quick-look',
  'copy-file',
  'copy-path',
  'copy-name',
];

/** The group of an action: what ↵ and ⌘↵ do stay at the top whatever they
 *  are; something that can't be undone goes last. */
function groupOf(
  id: ActionId,
  keyed: boolean,
  destructive: boolean,
): ActionGroup {
  if (keyed) return 'main';
  if (destructive) return 'danger';
  if (id === 'open-in-tool' || id === 'quick-run') return 'tools';
  return FILE_ACTIONS.includes(id) ? 'file' : 'main';
}

/** An action's name, as the footer and the ⌘K panel show it: Open is
 *  "Open Application" on an app, just that on a file, and what it opens on a
 *  row offered for what was noticed. */
export const actionTitle = (
  action: ActionId,
  source?: CheckedKind,
  itemId = '',
) => {
  if (action === 'open' && source === 'app') return 'Open Application';
  if (
    action === 'open' &&
    (source === 'file' || source === 'output' || source === 'folder')
  ) {
    return 'Open';
  }
  if (action === 'open' && source === 'quicklink') return 'Open Quicklink';
  if (action === 'open' && source === 'setting') return 'Open Settings';
  if (action === 'open' && source === 'fallback') {
    return scriptFallbackIdOf(itemId) === null ? 'Open' : 'Run Script';
  }
  if (action === 'open' && source === 'run') return 'Open';
  if (action === 'run' && source === 'translate-pair') return 'Translate';
  if (action === 'run' && source === 'recipe') return 'Run Recipe';
  const projectTitle =
    source === 'project' ? projectActionTitle(action, itemId) : null;
  if (projectTitle) return projectTitle;
  // A saved layout lays out every window, and is deleted as a layout.
  if (source === 'window-layout' && windowSetOf(itemId)?.kind === 'layout') {
    if (action === 'run') return 'Apply Layout';
    if (action === 'delete-window-set') return 'Delete Layout';
  }
  if (action === 'open' && source === 'hint') return 'Turn On';
  if (action === 'run' && source === 'phrase') return 'Open';
  if (action === 'reveal' && (source === 'run' || source === 'capture')) {
    return 'Show in Finder';
  }
  if (action === 'open' && source === 'capture') return 'Open';
  if (action === 'open' && source === 'context') {
    if (itemId === PASTE_COPIED_ID) return 'Paste';
    if (itemId === FINDER_REFUSED_ID || itemId === AUTOMATION_REFUSED_ID) {
      return 'Open System Settings';
    }
    return 'Open in Download Video';
  }
  // A row of the File section, for held files: what it does.
  const file = source === 'held' ? heldFileOf(itemId) : null;
  if (action === 'do' && file) return heldFileTitle(file);
  if (action === 'do' && source === 'held' && heldInsideOf(itemId)) {
    return 'Use These Files';
  }
  // A command isn't only left out of the list: its hotkey and its link
  // stop too.
  if (action === 'hide-item' && source === 'command') return 'Disable Command';
  return ACTION_TITLES[action];
};

/** The longest query a run request may carry. */
const MAX_QUERY = 1000;

/** An item id that passed the checks, with what it names. */
export type CheckedItem =
  | { kind: 'tool'; itemId: string; toolId: string }
  | { kind: 'command'; itemId: CommandId; id: CommandId }
  | { kind: 'app'; itemId: string }
  | { kind: 'file'; itemId: string }
  /** One of the folders everyone has, by its own id ("folder:downloads"),
   *  never its path. */
  | { kind: 'folder'; itemId: string; folder: CommonFolder }
  | { kind: 'setting'; itemId: string }
  | { kind: 'fallback'; itemId: string }
  | { kind: 'context'; itemId: string }
  | { kind: 'calc'; itemId: string }
  | { kind: 'quicklink'; itemId: string; id: string }
  | { kind: 'library'; itemId: string }
  | { kind: 'timer'; itemId: string }
  | { kind: 'new-timer'; itemId: string }
  | { kind: 'clip'; itemId: string; id: number }
  | { kind: 'snippet'; itemId: string; id: string }
  /** A Pad page, by its random id. */
  | { kind: 'pad'; itemId: string; id: string }
  | { kind: 'script'; itemId: string; id: string }
  | { kind: 'held'; itemId: string }
  | { kind: 'run'; itemId: string; id: string }
  | { kind: 'hint'; itemId: string }
  | { kind: 'translation'; itemId: string }
  | { kind: 'translate-pair'; itemId: string; pair: TranslatePair }
  | { kind: 'character'; itemId: string; character: string; row: CharacterRow }
  /** A thumbnail of Screenshot Finder's grid, by the index's number for
   *  its capture, or the cell that shows more. */
  | { kind: 'capture'; itemId: string; id: number | 'more' }
  | { kind: 'menu'; itemId: string }
  /** A saved window layout or a window command of the person's own, by
   *  its id. */
  | {
      kind: 'window-layout';
      itemId: string;
      set: 'layout' | 'command';
      id: string;
    }
  /** A row of Window List: a window, or a row of a list of what can be
   *  done to one, handed out while its view is open. */
  | { kind: 'window'; itemId: string }
  /** The journey typed in the search, or the row of its view. */
  | { kind: 'travel'; itemId: string }
  /** A row offered for a phrase this show, by its card and its row. */
  | { kind: 'phrase'; itemId: string; card: string; row: string }
  /** A row of what Copy Text from Screen found, while main has it. */
  | { kind: 'screen-code'; itemId: string }
  /** The QR code shown, while main has it. */
  | { kind: 'qr-code'; itemId: string }
  /** A row of Reshape Text, by the reshape's id, while its view is open. */
  | { kind: 'reshape'; itemId: string; id: ReshapeId }
  /** A process in one of the lists of the Mac's commands, by the random
   *  id it was handed out under this show. */
  | { kind: 'process'; itemId: string }
  /** A kept recipe, by its random id: one main still keeps. */
  | { kind: 'recipe'; itemId: string; id: string }
  /** A kept project by its random id, or one of its files or links while
   *  it is open: one main still keeps. */
  | { kind: 'project'; itemId: string; id: string }
  /** A row of Quick Add's view, while it is open. */
  | { kind: 'quick-add'; itemId: string }
  /** A row of Search Recordings, while main has it out. */
  | { kind: 'said'; itemId: string }
  /** A row of the Agenda, while main has it out. */
  | { kind: 'agenda'; itemId: string };

/** A run request that passed the checks. */
export type CheckedRun = CheckedItem & {
  action: ActionId;
  query: string;
  /** For open-in-tool and quick-run: the tool, one main knows. */
  inTool?: string;
  /** For quick-run: one of the tool's choices, by its id; main checks it
   *  is one it offered. */
  inChoice?: string;
  /** For the calculator's answer: what it is. */
  calc?: CalcAnswer;
  /** For a quicklink or a snippet: what it is filled with. */
  args?: Record<string, string>;
  /** For a run's row: which of the files it made. */
  index?: number;
  /** For a row with a dial: the stop chosen, by its place. */
  stop?: number;
};

const TOOL_ID = /^tool:([a-z0-9-]{1,64})$/;
const commandIds = new Set<string>(APP_COMMANDS.map((command) => command.id));

/** Which app, file and other items main has handed the page (its item
 *  cache). */
export type KnownIds = Pick<ReadonlySet<string>, 'has'>;

const nothing: KnownIds = { has: () => false };

/**
 * Checks an item id from the launcher page, which is untrusted: it must
 * name a tool main knows (`toolIds`), a known command, or an app or file
 * main itself returned to the page this show (`known`). Anything else, such as
 * a forged "command:rm-rf" or "app:/bin/sh", gives null.
 */
export function checkItemId(
  itemId: unknown,
  toolIds: ReadonlySet<string>,
  known: KnownIds = nothing,
): CheckedItem | null {
  if (typeof itemId !== 'string') return null;
  if (itemId.startsWith('app:')) {
    return known.has(itemId) ? { kind: 'app', itemId } : null;
  }
  // An output of Offlane's is a file in every way that matters here.
  if (itemId.startsWith('file:') || itemId.startsWith('output:')) {
    return known.has(itemId) ? { kind: 'file', itemId } : null;
  }
  // A folder everyone has: one of a fixed few, so any show may name it, as
  // a hotkey or a link does. Whether it is on this Mac is asked as it runs.
  const folder = commonFolderOf(itemId);
  if (folder) return { kind: 'folder', itemId, folder };
  if (isSettingId(itemId)) return { kind: 'setting', itemId };
  // An option inside a pane: one main holds, read from the Mac's own files.
  if (itemId.startsWith('setting:')) {
    return known.has(itemId) ? { kind: 'setting', itemId } : null;
  }
  if (isFallbackLink(itemId)) return { kind: 'fallback', itemId };
  // A script offered for what was typed: one main listed this show.
  if (scriptFallbackIdOf(itemId) !== null) {
    return known.has(itemId) ? { kind: 'fallback', itemId } : null;
  }
  // A row offered for what is held: one of the hold main has now.
  if (itemId.startsWith('held:')) {
    return parseHeldRowId(itemId) && known.has(itemId)
      ? { kind: 'held', itemId }
      : null;
  }
  if (itemId.startsWith('context:')) {
    return known.has(itemId) ? { kind: 'context', itemId } : null;
  }
  // A first-run hint, one main offers now.
  if (itemId.startsWith('hint:')) {
    return known.has(itemId) ? { kind: 'hint', itemId } : null;
  }
  // A run that ended lately, one main offered this show.
  const run = runIdOf(itemId);
  if (run !== null) {
    return known.has(itemId) ? { kind: 'run', itemId, id: run } : null;
  }
  // The answer to what is typed, which the page itself works out, or one
  // that was kept.
  if (itemId === CALC_ANSWER_ID) return { kind: 'calc', itemId };
  if (itemId.startsWith('calc:')) {
    return known.has(itemId) ? { kind: 'calc', itemId } : null;
  }
  const quicklink = quicklinkIdOf(itemId);
  if (quicklink !== null) {
    return known.has(itemId)
      ? { kind: 'quicklink', itemId, id: quicklink }
      : null;
  }
  // What is typed, which main reads again.
  if (itemId === NEW_TIMER_ID) return { kind: 'new-timer', itemId };
  if (itemId.startsWith('timer:')) {
    return known.has(itemId) ? { kind: 'timer', itemId } : null;
  }
  if (isLibraryId(itemId)) return { kind: 'library', itemId };
  // A copy in clipboard history, by its number: one main listed this show.
  const clip = clipIdOf(itemId);
  if (clip !== null) {
    return known.has(itemId) ? { kind: 'clip', itemId, id: clip } : null;
  }
  // A row of Reshape Text: one main listed for the view open now.
  const reshaped = reshapeIdOfItem(itemId);
  if (reshaped !== null) {
    return known.has(itemId) ? { kind: 'reshape', itemId, id: reshaped } : null;
  }
  // A snippet, by its random id: one main listed this show.
  const snippet = snippetIdOf(itemId);
  if (snippet !== null) {
    return known.has(itemId) ? { kind: 'snippet', itemId, id: snippet } : null;
  }
  // A Pad page, by its random id: one main listed this show.
  const page = padIdOf(itemId);
  if (page !== null) {
    return known.has(itemId) ? { kind: 'pad', itemId, id: page } : null;
  }
  // One of the person's scripts, by a keyed hash of where it is: one main
  // listed this show. Never by its path or name.
  const script = scriptIdOf(itemId);
  if (script !== null) {
    return known.has(itemId) ? { kind: 'script', itemId, id: script } : null;
  }
  // A kept recipe, by its random id: one main still keeps.
  const recipe = recipeIdOfItem(itemId);
  if (recipe !== null) {
    return known.has(itemId) ? { kind: 'recipe', itemId, id: recipe } : null;
  }
  // A kept project, or a part of one: one main still keeps.
  const project = projectOfItem(itemId);
  if (project !== null) {
    return known.has(itemId) ? { kind: 'project', itemId, id: project } : null;
  }
  // Translate's rows: the ones main has in a view now.
  if (itemId === TRANSLATION_ID || sourceRowOf(itemId) !== undefined) {
    return known.has(itemId) ? { kind: 'translation', itemId } : null;
  }
  // Quick Add's rows: the ones main has in a view now.
  if (isQuickAddId(itemId)) {
    return known.has(itemId) ? { kind: 'quick-add', itemId } : null;
  }
  // The Agenda's rows: the ones main has out now.
  if (isAgendaId(itemId)) {
    return known.has(itemId) ? { kind: 'agenda', itemId } : null;
  }
  // Two languages saved as a command: one main still keeps.
  const pair = pairOf(itemId);
  if (pair !== null) {
    return known.has(itemId) ? { kind: 'translate-pair', itemId, pair } : null;
  }
  // A cell of Character Finder's grid: a character main lists, while its
  // grid is open.
  const character = characterOf(itemId);
  if (character !== null) {
    return known.has(itemId)
      ? { kind: 'character', itemId, ...character }
      : null;
  }
  // A thumbnail of Screenshot Finder's grid: one main listed this show.
  const capture = captureOf(itemId);
  if (capture !== null) {
    return known.has(itemId) ? { kind: 'capture', itemId, id: capture } : null;
  }
  // A row of Menu Search: one main handed out while its view is open.
  if (menuIdOf(itemId) !== null) {
    return known.has(itemId) ? { kind: 'menu', itemId } : null;
  }
  // A saved window layout or window command: one main still keeps.
  const windowSet = windowSetOf(itemId);
  if (windowSet !== null) {
    return known.has(itemId)
      ? { kind: 'window-layout', itemId, set: windowSet.kind, id: windowSet.id }
      : null;
  }
  // A row of Window List: one main handed out while its view is open.
  if (windowIdOf(itemId) !== null) {
    return known.has(itemId) ? { kind: 'window', itemId } : null;
  }
  // Travel time: the row for what is typed, or its view's, while main has
  // one out.
  if (isTravelId(itemId)) {
    return known.has(itemId) ? { kind: 'travel', itemId } : null;
  }
  // A row offered for a phrase: one main handed out this show, which is
  // read again from what is typed before it runs.
  const phrase = phraseRowOf(itemId);
  if (phrase !== null) {
    return known.has(itemId) ? { kind: 'phrase', itemId, ...phrase } : null;
  }
  if (isScreenTextId(itemId)) {
    return known.has(itemId) ? { kind: 'screen-code', itemId } : null;
  }
  if (isQrId(itemId)) {
    return known.has(itemId) ? { kind: 'qr-code', itemId } : null;
  }
  // A process in a list: one main handed out this show, under an id made
  // for it then, so nothing can name one it wasn't handed.
  if (isProcessItemId(itemId)) {
    return known.has(itemId) ? { kind: 'process', itemId } : null;
  }
  // A row of Search Recordings: one main handed out while its view is open.
  if (isSaidId(itemId)) {
    return known.has(itemId) ? { kind: 'said', itemId } : null;
  }
  const tool = TOOL_ID.exec(itemId);
  if (tool) {
    return toolIds.has(tool[1])
      ? { kind: 'tool', itemId, toolId: tool[1] }
      : null;
  }
  if (commandIds.has(itemId)) {
    const id = itemId as CommandId;
    return { kind: 'command', itemId: id, id };
  }
  return null;
}

/**
 * Checks a run request from the launcher page: a known item (checkItemId),
 * an action that kind of item has, and a query that is a string of sane
 * length. Anything else gives null and is refused.
 */
export function checkRunRequest(
  request: unknown,
  toolIds: ReadonlySet<string>,
  known: KnownIds = nothing,
): CheckedRun | null {
  if (!request || typeof request !== 'object') return null;
  const { itemId, action, query, toolId, choice, calc, args, index, stop } =
    request as Partial<Record<keyof RunRequest, unknown>>;
  if (typeof query !== 'string' || query.length > MAX_QUERY) return null;
  const item = checkItemId(itemId, toolIds, known);
  if (!item) return null;
  // A dial's stop, by its place: only a phrase's rows have dials, and
  // whether this one has a stop there is its feature's to say.
  const stopped = checkStop(stop);
  if (stopped === null || (stopped !== undefined && item.kind !== 'phrase')) {
    return null;
  }
  if (stopped !== undefined) {
    const allowed: readonly string[] = ITEM_ACTIONS.phrase;
    if (typeof action !== 'string' || !allowed.includes(action)) return null;
    return { ...item, action: action as ActionId, query, stop: stopped };
  }
  // Not among a file's fixed actions: there is one per tool that takes it.
  if (
    item.kind === 'file' &&
    (action === 'open-in-tool' || action === 'quick-run')
  ) {
    if (typeof toolId !== 'string' || !toolIds.has(toolId)) return null;
    if (action === 'quick-run' && choice !== undefined) {
      if (typeof choice !== 'string' || !CHOICE_ID.test(choice)) return null;
      return { ...item, action, query, inTool: toolId, inChoice: choice };
    }
    return { ...item, action, query, inTool: toolId };
  }
  // A copied picture, in one of the tools for pictures.
  if (item.kind === 'clip' && action === 'open-in-tool') {
    const tools: readonly string[] = CLIP_IMAGE_TOOLS;
    if (typeof toolId !== 'string' || !tools.includes(toolId)) return null;
    if (!toolIds.has(toolId)) return null;
    return { ...item, action, query, inTool: toolId };
  }
  // The copies picked, joined in one of a few ways, named by its choice.
  if (item.kind === 'clip' && action === 'paste-together') {
    return isJoinWith(choice)
      ? { ...item, action, query, inChoice: choice }
      : null;
  }
  // A screenshot or recording, in one of the tools for it; main checks
  // the tool is one for its kind.
  if (item.kind === 'capture' && action === 'open-in-tool') {
    if (item.id === 'more' || typeof toolId !== 'string') return null;
    if (!ALL_CAPTURE_TOOLS.includes(toolId) || !toolIds.has(toolId)) {
      return null;
    }
    return { ...item, action, query, inTool: toolId };
  }
  // The cell that shows more is only opened.
  if (item.kind === 'capture' && item.id === 'more' && action !== 'open') {
    return null;
  }
  // A row of the File section, or a folder's, is only done.
  if (item.kind === 'held' && heldOnlyDone(item.itemId) && action !== 'do') {
    return null;
  }
  if (action === 'set-hotkey' && !mayHaveHotkey(item.itemId)) return null;
  if (action === 'copy-deep-link' && !mayDeepLink(item.itemId)) return null;
  const allowed: readonly string[] = ITEM_ACTIONS[item.kind];
  if (typeof action !== 'string' || !allowed.includes(action)) return null;
  const checked = { ...item, action: action as ActionId, query };
  // One of a run's files, by its place: main checks it has that many.
  if (index !== undefined) {
    if (
      item.kind !== 'run' ||
      (action !== 'open' && action !== 'quick-look') ||
      !Number.isSafeInteger(index) ||
      (index as number) < 0 ||
      (index as number) >= 1000
    ) {
      return null;
    }
    return { ...checked, index: index as number };
  }
  if (
    (item.kind === 'quicklink' || item.kind === 'snippet') &&
    args !== undefined
  ) {
    const given = checkArgs(args);
    return given && { ...checked, args: given };
  }
  if (item.itemId !== CALC_ANSWER_ID) return checked;
  const answer = checkAnswer(calc);
  return answer && { ...checked, calc: answer };
}

/** The commands that are asked for twice. */
const asksTwice = new Set<string>(
  APP_COMMANDS.filter((command) => 'confirm' in command).map(({ id }) => id),
);

/** Whether an item may have a hotkey: not one that is asked for twice, as
 *  there would be nowhere to ask. */
export const mayHaveHotkey = (itemId: string) =>
  !asksTwice.has(itemId) &&
  // Nor a process in a list, whose row is for one show of the panel, and
  // may end it.
  !itemId.startsWith('process:');

/** The commands no list shows: the service hands each out itself. */
const unlisted = new Set<string>(
  APP_COMMANDS.filter((command) => 'unlisted' in command).map(({ id }) => id),
);

/** Whether a link can be made to an item: one that runs with no panel, as
 *  a hotkey's does, so not one that is asked for twice, and not a command
 *  that isn't listed. */
export const mayDeepLink = (itemId: string) =>
  mayHaveHotkey(itemId) &&
  !unlisted.has(itemId) &&
  !NOT_LINKED.includes(itemId);

/** Every action for a checked item, as the ⌘K panel lists them, in its
 *  groups (orderActions); for files, with what can be run on them at once
 *  (`quick`: a tool, and its choice) and the tools a file can be opened
 *  in. */
export function describeActions(
  item: CheckedItem,
  tools: readonly { id: string; name: string }[] = [],
  quick: readonly { toolId: string; choice?: string; title: string }[] = [],
  /** For a calculation: its answer, if it is known. A colour is offered in
   *  every format; with no answer, only what any calculation has. */
  calc: Pick<CalcAnswer, 'copy'> = { copy: '' },
): ActionDescriptor[] {
  const secondary = SECONDARY_ACTION[item.kind];
  const all: readonly ActionId[] =
    item.kind === 'calc' ? calcActions(calc) : ITEM_ACTIONS[item.kind];
  const offered = all.filter(
    (id) =>
      (id !== 'set-hotkey' || mayHaveHotkey(item.itemId)) &&
      (id !== 'copy-deep-link' || mayDeepLink(item.itemId)) &&
      // A row of the File section for what is held, or a folder's, is
      // only done.
      (id === 'do' || item.kind !== 'held' || !heldOnlyDone(item.itemId)),
  );
  const actions = offered.map((id, index): ActionDescriptor => {
    const destructive =
      id === 'trash' ||
      id === 'delete' ||
      id === 'delete-clip' ||
      id === 'delete-all-clips' ||
      id === 'delete-snippet' ||
      id === 'delete-pad-page' ||
      id === 'delete-pair' ||
      id === 'delete-window-set' ||
      id === 'force-quit-app' ||
      (id === 'run' && asksTwice.has(item.itemId));
    return {
      id,
      title: actionTitle(id, item.kind, item.itemId),
      group: groupOf(id, index === 0 || id === secondary, destructive),
      ...(ACTION_KEYWORDS[id] && { keywords: ACTION_KEYWORDS[id] }),
      shortcut:
        index === 0
          ? '↵'
          : id === secondary
            ? '⌘↵'
            : id === 'quick-look'
              ? '⌘Y'
              : id === 'fill'
                ? '⇥'
                : // A held row has no keys of its own in the list.
                  item.kind === 'held'
                  ? undefined
                  : ACTION_KEYS[id],
      ...(destructive && { destructive: true }),
      ...(item.kind === 'tool' &&
        (id === 'open' || id === 'open-background') && {
          toolId: item.toolId,
        }),
    };
  });
  if (item.kind === 'file') {
    const inTools = tools.map(({ id, name }): ActionDescriptor => ({
      id: 'open-in-tool',
      title: `Open in ${name}`,
      group: 'tools',
      toolId: id,
    }));
    actions.splice(1, 0, ...inTools);
  }
  actions.splice(
    1,
    0,
    ...quick.map(({ toolId, choice, title }): ActionDescriptor => ({
      id: 'quick-run',
      title,
      group: 'tools',
      toolId,
      ...(choice && { choice }),
    })),
  );
  return orderActions(actions);
}
