// SPDX-License-Identifier: GPL-3.0-or-later
// Where everything Offlane keeps belongs, once it has a folder of its own
// that the person can copy to another Mac. Every setting, every field of
// launcher.json, every table of every database and every file in the data
// folder is listed here exactly once, as one of three:
//
// - moves: saved to the folder, and taken back from it on another Mac;
// - this Mac's own: saved to the folder too, but used on another Mac only
//   when the person sets it up like this one, as it names this Mac's own
//   devices, folders or choices;
// - never: never written to the folder, as it is a cache, work under way, a
//   key or a permission of this Mac, or something made again from the rest.
//
// What is saved is either readable, or locked with the folder's password, as
// it says what the person wrote or works on. Something private is locked
// even when it goes with this Mac's own.
//
// The tests fail when anything Offlane keeps is missing from this list, so a
// new setting, field, table or file can't be added without saying where it
// belongs. Nothing here reads or writes a file: this is only the list, and
// what it says, for the part that saves to the folder.
//
// No Node or Electron import: the app's pages read it too.

import type { LauncherSettings } from '../launcher/types';
import type { Settings } from '../types';

/** Where one thing goes. */
export type Belongs = 'moves' | 'this-mac' | 'never';

/** How it is saved in the folder: as it is, or locked with the folder's
 *  password. */
export type Form = 'readable' | 'locked';

/** Where one thing belongs, and how it is saved there. */
export type Placement =
  | {
      belongs: 'moves' | 'this-mac';
      form: Form;
      /** What it is, in a few plain words. */
      what: string;
      /** Saved only once the person turns this on for the folder: it is
       *  kept out until then. */
      onlyWhenChosen?: true;
    }
  | { belongs: 'never'; what: string };

/** A file whose parts belong in different places: each part is placed in
 *  the list `by` names. */
export type Split = {
  belongs: 'split';
  what: string;
  by:
    | 'app-settings'
    | 'launcher-fields'
    | 'launcher-settings'
    | 'work-sessions'
    | 'folder-rules'
    | 'folder-rule-parts'
    | 'tables';
};

/** A file or folder in the data folder, by its path inside it, with `/`
 *  between names. One that ends in `/` is a folder, and holds everything in
 *  it unless something in it is listed on its own. A `*` in a name stands
 *  for any part of that name. */
export type FileEntry = { path: string } & (Placement | Split);

const moves = (what: string): Placement => ({
  belongs: 'moves',
  form: 'readable',
  what,
});

const movesLocked = (what: string): Placement => ({
  belongs: 'moves',
  form: 'locked',
  what,
});

/** Locked, and kept out of the folder until the person chooses. */
const movesWhenChosen = (what: string): Placement => ({
  belongs: 'moves',
  form: 'locked',
  what,
  onlyWhenChosen: true,
});

const thisMac = (what: string): Placement => ({
  belongs: 'this-mac',
  form: 'readable',
  what,
});

const never = (what: string): Placement => ({ belongs: 'never', what });

// --- settings.json ------------------------------------------------------------

/** The app's own settings, in settings.json. */
export const APP_SETTINGS: { readonly [K in keyof Settings]-?: Placement } = {
  downloadDir: thisMac(
    'The save folder. Never changed by what is read from a folder',
  ),
  maxConcurrent: moves('How many downloads run at once'),
  perSiteLimit: moves('How many downloads from one site run at once'),
  fragmentConcurrency: moves('How many parts of one download come at once'),
  proxy: thisMac(
    'The proxy, saved without its password and asked about before use',
  ),
  rateLimit: thisMac('The speed limit'),
  preferCompatible: moves(
    'Whether downloads prefer formats that play anywhere',
  ),
  embedMetadata: moves('Whether downloads keep their details inside'),
  cookiesBrowser: never('The browser whose sign-ins downloads may use'),
  toolkitsOnboarded: never(
    'Whether the toolkits screen was seen: toolkits are downloaded on each Mac',
  ),
};

// --- launcher.json --------------------------------------------------------------

/** The launcher's settings, in the `settings` field of launcher.json. */
export const LAUNCHER_SETTINGS: {
  readonly [K in keyof LauncherSettings]-?: Placement;
} = {
  enabled: thisMac('Whether the launcher is on. Never turned on by a folder'),
  hotkey: thisMac('The launcher’s own hotkey'),
  useFinderSelection: moves('Whether it asks Finder what is selected'),
  showInMenuBar: moves('Whether its icon is in the menu bar'),
  showOn: moves('The display it shows on'),
  returnAfter: moves('When it goes back to main search'),
  escapeKey: moves('What Escape does'),
  interfaceSize: moves('How large it is drawn'),
  slimStart: moves('Whether only the search field shows at first'),
  matchStrictness: moves('How strictly what is typed is matched'),
  faviconSource: moves('Where quicklinks’ icons come from'),
  noMatchRows: moves('The rows offered for anything typed'),
  inputSource: thisMac('The keyboard layout it switches to'),
  notifyRuns: moves('Whether a run that ends is notified'),
  clipboardHistory: thisMac(
    'Whether clipboard history is kept, for how long, and the apps left out',
  ),
  scriptsFolder: thisMac(
    'The scripts folder. Never changed by what is read from a folder',
  ),
  returnOnFile: moves('What ↵ does on a file'),
  saveResults: moves('Whether results are saved beside the file'),
  confirmSeconds: moves('How long the second ↵ may take'),
  justNow: moves('Whether Just Now is offered'),
  screenshotFinder: thisMac('Whether this Mac’s screenshots are listed'),
  fileIndex: thisMac('Whether file search is on'),
  fileIndexFolders: thisMac('The extra folders file search looks in'),
  fileIndexFullDisk: never('Whether this Mac gave Full Disk Access'),
  quitAllKeep: thisMac('The apps Quit All Apps leaves open'),
  moveKeys: moves('The ⌃ keys that move the selection'),
  decimalSeparator: moves('The calculator’s decimal sign'),
  bluetoothOffAsleep: thisMac('Whether Bluetooth is off during sleep'),
  windowGap: moves('The gap between windows laid out'),
  screenEdgeGap: moves('The gap at the display’s edges'),
  gridColumns: moves('The window grid’s columns'),
  gridRows: moves('The window grid’s rows'),
  installFromDiskImages: moves('Whether apps on disk images are offered'),
  menuBarGauges: thisMac('The gauges in the menu bar'),
  systemAlerts: moves('Which System Alerts are said'),
  closeLastWindowQuits: moves('Whether an app quits with its last window'),
  lastWindowKeep: thisMac('The apps that stay open without windows'),
  dismissNotifications: moves('Whether notifications may be dismissed'),
  activityHistory: moves('Whether the Activity Board keeps readings'),
  externalBrightness: thisMac('Whether displays’ brightness is set'),
  speakToType: moves('Whether Speak to Type listens for its key'),
  speakToTypeKey: moves('Speak to Type’s key'),
  speakToTypeMicrophone: thisMac('The microphone Speak to Type hears'),
  speakToTypeEngine: thisMac('The speech engine Speak to Type uses'),
  speakToTypeVocabulary: moves('Words Speak to Type is likely to hear'),
  speakToTypeHistory: thisMac('Whether what Speak to Type typed is kept'),
  speakToTypeSounds: moves('Whether Speak to Type plays sounds'),
};

/** Work Sessions, in the `workSessions` field of launcher.json: the lists
 *  move, the session under way doesn't. */
export const WORK_SESSIONS_PARTS = {
  lists: moves('The work session lists'),
  running: never('The session under way'),
  history: movesLocked('The sessions that ended'),
} as const satisfies Record<string, Placement>;

/** Every field of launcher.json. `settings` and `workSessions` are placed
 *  part by part, in LAUNCHER_SETTINGS and WORK_SESSIONS_PARTS. */
export const LAUNCHER_FIELDS = {
  v: never('Its form: each file in the folder says its own'),
  frecency: movesLocked('Learnt ranking: what is used most and lately'),
  affinity: movesLocked('Learnt ranking: what each thing typed led to'),
  kindAffinity: movesLocked('Learnt ranking: what files of a kind get'),
  calcHistory: movesLocked('Calculator history'),
  quicklinks: moves('Quicklinks'),
  bindings: moves('Aliases and item hotkeys'),
  jobs: never('Timers'),
  scriptApprovals: never(
    'Which scripts may run: approved again on each Mac, by their content',
  ),
  scriptKey: never(
    'The key scripts’ ids were made with here: ids come from their place',
  ),
  settings: {
    belongs: 'split',
    what: 'The launcher’s settings',
    by: 'launcher-settings',
  },
  pins: moves('Pins'),
  hidden: moves('Hidden items'),
  hints: moves('The first-run hints done'),
  walkthrough: moves('The first-run walkthrough'),
  translate: moves('Translate’s language and pairs'),
  characters: moves('Characters used lately, skin tone and own words'),
  reshapes: moves('The reshapes used last'),
  schemes: moves('Colour schemes'),
  displays: thisMac('The arrangement of this Mac’s displays'),
  colours: moves('Colours picked lately'),
  idleCloser: thisMac('Idle App Closer'),
  workSessions: {
    belongs: 'split',
    what: 'Work Sessions',
    by: 'work-sessions',
  },
  sound: thisMac('Sound outputs and microphones muted'),
  windowSets: moves('Window layouts and their commands'),
  switches: never('Hidden switches’ values before Offlane changed them'),
  services: never('Background services’ states before Offlane changed them'),
  held: never('Processes paused or slowed'),
  quicklinkHolds: never(
    'Quicklinks from a folder that wait to be approved, on each Mac',
  ),
  quicklinksFromFolder: never(
    'Which quicklinks came from a folder, on each Mac',
  ),
} as const satisfies Record<string, Placement | Split>;

// --- launcher/folder-rules -----------------------------------------------------

/** One folder rule as it is kept, in the `rules` field of folder-rules: the
 *  rule itself moves, and arrives off on another Mac. What it has seen and
 *  done stays on the Mac it ran on, as the files it names are that Mac's. */
export const FOLDER_RULE_PARTS = {
  rule: movesLocked('The rule itself, off when it arrives'),
  onAt: never('When it was last turned on here'),
  stopped: never('Why it stopped itself here'),
  seen: never('The files it has seen in its folder here'),
  seenAs: never('What those files were at its last look, on this Mac'),
  failures: never('Its failures here'),
  recent: never('When it last ran here'),
  limitedUntil: never('When it may run again here'),
  changed: never('When the rule last changed here: its file says so itself'),
} as const satisfies Record<string, Placement>;

/** Every field of folder-rules. `rules` is placed part by part, in
 *  FOLDER_RULE_PARTS. */
export const FOLDER_RULES_FIELDS = {
  paused: never('Whether every rule is paused here'),
  rules: {
    belongs: 'split',
    what: 'The rules, each placed part by part',
    by: 'folder-rule-parts',
  },
  log: never('What the rules did here, for Undo'),
  placed: never('Files Offlane put in watched folders here'),
} as const satisfies Record<string, Placement | Split>;

// --- Databases --------------------------------------------------------------------

/** Every table of every database, by the database's path in the data folder
 *  (as in FILES), or `memory` for those kept only in memory. SQLite's own
 *  tables (`sqlite_*`) and those a virtual table keeps for itself aren't
 *  listed: they go with what they belong to. */
export const TABLES = {
  'launcher/launcher.db': {
    meta: never(
      'Its schema, its keys wrapped by this Mac’s Keychain, and its counts of changes',
    ),
    clip: movesWhenChosen('Clipboard history'),
    snippet: movesLocked('Snippets'),
    screenshot: never('Screenshot Finder’s list of this Mac’s screenshots'),
    pad_page: movesLocked('Pad’s pages'),
    pad_picture: movesLocked('Pad’s pictures'),
    speech: movesWhenChosen('What Speak to Type typed'),
    speech_day: movesWhenChosen('How much Speak to Type typed each day'),
    recipe: movesLocked('Recipes'),
  },
  'sessions.db': {
    sessions: movesLocked('History'),
    files: movesLocked('History’s files'),
    folder_marks: never('How many changes History had'),
    cleared_folders: never('When History was cleared with each folder in use'),
    cleared_days: never(
      'Which days a folder may still hold from before History was cleared',
    ),
    removed_sessions: never(
      'Sessions removed from History, until the folder’s copy lets them go',
    ),
  },
  'core/audit.db': {
    entries: never('What connected AI apps did'),
    reads: never('What connected AI apps read'),
  },
  'launcher/file-index*.db': {
    meta: never('File search’s index'),
    folder: never('File search’s index'),
    entry: never('File search’s index'),
    entry_text: never('File search’s index'),
    folder_text: never('File search’s index'),
  },
  memory: {
    body: never('Search over clipboard history, made as it opens'),
    said: never('Search over recordings, made as it opens'),
  },
} as const satisfies Record<string, Record<string, Placement>>;

// --- The data folder ------------------------------------------------------------------

/** Every file and folder in the data folder. */
export const FILES: readonly FileEntry[] = [
  // Settings.
  {
    path: 'settings.json',
    belongs: 'split',
    what: 'The app’s settings',
    by: 'app-settings',
  },
  { path: 'tool-settings.json', ...moves('Tool settings last used') },
  { path: 'tweaks.json', ...moves('Which tweaks are on') },
  { path: 'home-layout.json', ...thisMac('Home’s layout') },
  {
    path: 'external-tools.json',
    ...thisMac('Where yt-dlp is, and whether Download Video is on'),
  },
  { path: 'agenda.json', ...thisMac('The calendars the Agenda reads') },
  { path: 'agenda-alerts.json', ...moves('Alerts before events') },
  { path: 'notes.json', ...thisMac('The Notes Folder') },
  { path: 'meeting-notes.json', ...thisMac('Whether Make Notes is on') },
  { path: 'breaks.json', ...moves('Break nudges') },
  {
    path: 'recordings-library.json',
    ...thisMac('The recordings folder and the microphone last used'),
  },

  // The launcher.
  {
    path: 'launcher.json',
    belongs: 'split',
    what: 'What the launcher remembers',
    by: 'launcher-fields',
  },
  {
    path: 'launcher/launcher.db',
    belongs: 'split',
    what: 'The launcher’s encrypted database',
    by: 'tables',
  },
  { path: 'launcher/blobs/', ...movesWhenChosen('Pictures copied') },
  { path: 'launcher/pad/', ...movesLocked('Pad’s pictures') },
  {
    path: 'launcher/folder-rules',
    belongs: 'split',
    what: 'Folder rules',
    by: 'folder-rules',
  },
  { path: 'launcher/projects', ...movesLocked('Projects') },
  { path: 'launcher/shelf', ...never('The apps last shelved') },
  { path: 'launcher/edge-tray', ...never('The files in the Top-Edge Tray') },
  {
    path: 'launcher/recording-words/',
    ...never('The words of recordings on this Mac, for search'),
  },
  {
    path: 'launcher/file-index*.db',
    belongs: 'split',
    what: 'File search’s index',
    by: 'tables',
  },
  { path: 'launcher/apps-index.json', ...never('The list of apps') },
  { path: 'launcher/settings-index.json', ...never('The list of settings') },
  { path: 'launcher/icons/', ...never('Apps’ icons') },
  { path: 'launcher/favicons/', ...never('Sites’ icons') },
  { path: 'launcher/rates.json', ...never('Currency rates') },
  { path: 'launcher/backups/', ...never('Automatic backups of this Mac') },
  { path: 'launcher/screen-text/', ...never('Pictures being read') },
  { path: 'Scripts/', ...moves('Scripts, as the person wrote them') },
  { path: 'recipe-runs/', ...never('Recipe runs under way') },
  { path: 'shortcuts/', ...never('Files handed over by Shortcuts') },

  // History, signatures, and what tools and downloads keep.
  {
    path: 'sessions.db',
    belongs: 'split',
    what: 'History',
    by: 'tables',
  },
  { path: 'signatures/', ...movesLocked('Saved signatures') },
  {
    path: 'signatures/key',
    ...never('The signatures’ key, wrapped by this Mac’s Keychain'),
  },
  { path: 'tools/', ...never('Tools’ results lists and renames to undo') },
  { path: 'downloads/', ...never('The download list and unfinished ones') },
  {
    path: 'captures/',
    ...never('Captures, kept for a while; those kept are saved as results'),
  },
  { path: 'playback/', ...never('Copies made for the player') },
  { path: 'previews/', ...never('Previews') },
  { path: 'toolkits/', ...never('Toolkits, downloaded on each Mac') },
  { path: 'engines/', ...never('Engines, downloaded on each Mac') },
  { path: 'ffmpeg/', ...never('FFmpeg from an older Offlane') },

  // The core's own.
  {
    path: 'core/',
    ...never('Connected AI apps, their keys, and the core’s notes'),
  },
  {
    path: 'core/audit.db',
    belongs: 'split',
    what: 'What connected AI apps did',
    by: 'tables',
  },
  { path: 'core-busy.json', ...never('Whether tools are running') },
  {
    path: 'folder/',
    ...never(
      'This Mac’s id, folder, key, deletions, snapshots, catalogue, older copies',
    ),
  },
  // Named by when each was made, by reportNames in
  // shared/launcher/permissionCheck.ts: a .json and a .md for each check.
  {
    path: 'permission-check-*',
    ...never('Permission Check’s reports on this Mac'),
  },
  { path: 'run/', ...never('The core’s socket') },
  { path: 'core-profile/', ...never('The core’s own Electron data') },
  { path: 'account/', ...never('The Offlane sign-in and plan') },
  { path: 'usage/', ...never('Usage sharing and its install id') },

  // What Electron keeps for the app's window and itself.
  ...[
    'Cache/',
    'Code Cache/',
    'GPUCache/',
    'GPUPersistentCache/',
    'DawnCache/',
    'DawnGraphiteCache/',
    'DawnWebGPUCache/',
    'GraphiteDawnCache/',
    'Shared Dictionary/',
    'blob_storage/',
    'VideoDecodeStats/',
    'Service Worker/',
  ].map((path) => ({ path, ...never('The window’s caches') })),
  ...[
    'Local Storage/',
    'Session Storage/',
    'WebStorage/',
    'IndexedDB/',
    'databases/',
  ].map((path) => ({
    path,
    ...never('The window’s storage. The app passes Home’s layout on itself'),
  })),
  ...[
    'Cookies',
    'DIPS',
    'Trust Tokens',
    'Network Persistent State',
    'TransportSecurity',
    'Network/',
    'Preferences',
    'Local State',
    'declarative_performance_observer.db',
    'shared_proto_db/',
    'SingletonCookie',
    'SingletonLock',
    'SingletonSocket',
    'DevToolsActivePort',
    'Crashpad/',
    'Partitions/',
  ].map((path) => ({ path, ...never('Electron’s own') })),
];

// --- Finding a path's place ---------------------------------------------------------

/** What SQLite and a whole-file write put beside a file while they work:
 *  they go with it. A write's own temporary file is `<name>.tmp`,
 *  `<name>.<random id>.tmp` or `<name>.<pid>.tmp`, and the busy note's is
 *  `<name>.<pid>.partial`. A write that fails half-way can leave one. */
const BESIDE =
  /(?:-wal|-shm|-journal|\.[0-9a-f-]{36}\.tmp|\.\d+\.tmp|\.tmp|\.\d+\.partial)$/;

const nameMatches = (pattern: string, name: string): boolean => {
  if (!pattern.includes('*')) return pattern === name;
  const [head, ...rest] = pattern.split('*');
  const tail = rest.join('*');
  return (
    !tail.includes('*') &&
    name.length >= head.length + tail.length &&
    name.startsWith(head) &&
    name.endsWith(tail)
  );
};

/** Whether `entry` names the path `names` (split at `/`), or a folder it
 *  is in; how many names it matched, or 0. */
function matchLength(entry: string, names: readonly string[]): number {
  const folder = entry.endsWith('/');
  const parts = (folder ? entry.slice(0, -1) : entry).split('/');
  if (parts.length > names.length) return 0;
  if (!folder && parts.length !== names.length) return 0;
  for (let index = 0; index < parts.length; index += 1) {
    if (!nameMatches(parts[index], names[index])) return 0;
  }
  return parts.length;
}

/** Where the path `relative` in the data folder (`/` between names) belongs:
 *  the entry that names it, or the folder nearest to it that is listed.
 *  What SQLite or a write keeps beside a file goes with that file. Null for
 *  a path nothing claims, or one that leaves the data folder. */
export function placeOf(
  relative: string,
  files: readonly FileEntry[] = FILES,
): FileEntry | null {
  const names = relative.split('/');
  if (
    names.some((name) => name === '' || name === '.' || name === '..') ||
    relative.includes('\0')
  ) {
    return null;
  }
  const find = (wanted: readonly string[]) => {
    let best: FileEntry | null = null;
    let bestLength = 0;
    for (const entry of files) {
      const length = matchLength(entry.path, wanted);
      // The nearest wins: a file listed on its own over its folder, and a
      // name in full over one matched by a `*`.
      if (
        length > bestLength ||
        (length > 0 &&
          length === bestLength &&
          best?.path.includes('*') &&
          !entry.path.includes('*'))
      ) {
        best = entry;
        bestLength = length;
      }
    }
    return best;
  };
  const last = names[names.length - 1];
  const found = find(names);
  // A file named exactly wins; otherwise one beside a listed file goes
  // with it, even inside a listed folder.
  if (found && !found.path.endsWith('/')) return found;
  const stripped = last.replace(BESIDE, '');
  if (stripped !== last && stripped !== '') {
    const owner = find([...names.slice(0, -1), stripped]);
    if (owner && !owner.path.endsWith('/')) return owner;
  }
  return found;
}
