// What a launcher face may ask of the launcher's service, and what it is
// told: every method's name, params and result, and every topic's payload,
// typed in one place. Its shape follows what the launcher's page already
// asks for, so the page reaches the service through these without knowing.
// A face never gets the launcher's stores: only items, views and effects,
// which it shows or carries out. Every method and topic here needs the
// `launcher` scope, which no grant may hold. Types and names only: no
// Electron, Node or React.
import type { BrightnessLine } from '../launcher/brightness';
import type { CalcAnswer } from '../launcher/calc/types';
import type { Acted, Effect } from '../launcher/effects';
import type {
  FileAccessAnswer,
  FileAccessChoice,
  FileAccessView,
} from '../launcher/fileAccess';
import type { HeldSaveInput, HeldShown, HeldState } from '../launcher/held';
import type {
  EdgeTrayState,
  EdgeTrayZone,
  TrayAction,
} from '../launcher/edgeTray';
import type { KeysChanged, KeysPage } from '../launcher/keysPage';
import type { TypedAnswer, TypedRequest } from '../launcher/params';
import type { OverlayView } from '../launcher/overlay';
import type { GridInput } from '../windows/grid';
import type { Permission } from '../launcher/permissions';
import type { PillView } from '../launcher/pill';
import type { QuickJob, QuickJobAction } from '../launcher/quickJobs';
import type { ReadingLine } from '../launcher/readAloud';
import type { Appearance, SchemeBody } from '../launcher/scheme';
import type { SchemesView } from '../launcher/schemeList';
import type { SpeakStats, SpokenPage } from '../launcher/speakHistory';
import type { UndoNext } from '../launcher/undo';
import type {
  ActionDescriptor,
  ActionId,
  LauncherContext,
  LauncherItem,
  LauncherSettingsPatch,
  LauncherSettingsState,
  LauncherState,
  OpenAtLogin,
  PasteAnswer,
  ResultsChunk,
  RunRequest,
  RunResult,
  SearchRequest,
  SearchResponse,
} from '../launcher/types';
import type {
  FormOption,
  FormResult,
  FormToolResult,
  FormValues,
  GridSection,
  LauncherView,
  NativeFooterEntry,
  ViewPatch,
  ViewSection,
} from '../launcher/views';
import type { WalkStep, Walkthrough } from '../launcher/walkthrough';
import type { ProjectMenuLine } from '../projects/launcher';
import type { SaveTargets } from '../saveTargets';
import type { WindowActions } from '../launcher/window';
import type {
  PastSession,
  WorkList,
  WorkSessionLine,
  WorkSessionsState,
} from '../launcher/workSessions';
import type { ActivityHistoryPage, ActivityLive } from '../system/activity';
import type { GaugeId, GaugeLine, GaugeMenu } from '../system/gauges';
import type { JobStatus } from '../types';

// Kept beside the view's rows, which carry it too, and named here as part of
// the search's answer.
export type { NativeFooterEntry } from '../launcher/views';

/** What the menu bar item's menu lists, as the service says it. */
export interface LauncherMenu {
  /** The launcher's hotkey; null if macOS didn't give it. */
  hotkey: string | null;
  downloads: readonly { status: JobStatus }[];
  /** The launcher's runs under way, as their cards say them. */
  runs?: readonly { title: string; detail: string }[];
  /** Timers running. */
  timers: readonly { id: string; name: string; ends: string }[];
  /** Whether clipboard history is recording, paused, or neither. */
  clipboard: 'off' | 'on' | 'paused';
  /** While the Mac is kept awake (Stay Awake), how, as the menu shows it:
   *  "Staying Awake Until 15:42". The command Stop Staying Awake
   *  (`command:system-stay-awake-stop`) ends it. Absent while it isn't. */
  awake?: string;
  /** While every microphone is muted (Mute All Microphones): the menu bar
   *  shows a red sign, and the menu offers Unmute All Microphones
   *  (`command:unmute-microphones`). Absent while they aren't. */
  micsMuted?: true;
  /** While a work session runs: its goal, whether it is on a break, and
   *  when the countdown shown ends (`until`). The commands Take a Break
   *  (`command:work-session-break`), End Break
   *  (`command:work-session-resume`) and End Work Session
   *  (`command:end-work-session`, which answers `confirm` while there is
   *  time left, to be run again once the person is sure) act on it.
   *  Absent while none runs. */
  workSession?: WorkSessionLine;
  /** While a project is open: its id, name and colour. The command Close
   *  Project (`command:close-project`) puts away what it started. Absent
   *  while none is. */
  project?: ProjectMenuLine;
  /** While External Display Brightness is on: the menu has a line for
   *  each external display, with a slider for its brightness and one for
   *  its contrast where it has one, asked for with `launcher.brightness`
   *  as the menu opens. Absent while it is off. */
  brightness?: true;
  /** While Read Aloud reads, or is paused: the first words of what it
   *  reads, whether it is paused, and its speed ("1.25×"). The commands
   *  Pause or Resume Reading (`command:pause-reading`), Stop Reading
   *  (`command:stop-reading`), Read Faster (`command:read-faster`) and
   *  Read Slower (`command:read-slower`) act on it. Absent while nothing
   *  is read. */
  reading?: ReadingLine;
  /** What the core is doing in the background, each line as the menu
   *  shows it. Absent where the service doesn't run in the core. */
  background?: {
    /** Tool jobs queued or running, whoever started them. */
    jobs: number;
    /** "Background: 2 Jobs", which opens Settings › Background; null
     *  with none. */
    jobsLine: string | null;
    /** Toolkit and engine downloads under way: "Whisper Small: 40%". */
    downloads: readonly string[];
  };
}

/** The menu bar item's menu as the launcher's screen is told it, with when
 *  the next timer ends (milliseconds since 1970), for the icon's title. */
export type LauncherMenuState = LauncherMenu & { nextTimer: number | null };

/** What the person is asked to choose in a dialog. */
export type LauncherChoice =
  /** Files to hold, over the panel. */
  | 'files'
  /** One file or folder for a quicklink, over the panel. */
  | 'file-or-folder'
  /** A JSON file of snippets to import, over the panel. */
  | 'snippets-file'
  /** A JSON file of quicklinks to import, over the panel. */
  | 'quicklinks-file'
  /** A backup file to open, over the panel. */
  | 'backup-file'
  /** The folder of script commands, over the main window. */
  | 'scripts-folder'
  /** A folder for the file index to look in, over the main window. */
  | 'index-folder'
  /** An app whose copies clipboard history skips, over the main window. */
  | 'app';

/**
 * What the core asks of the launcher's screen, on `launcher:screen`. Those
 * with an `id` wait for an answer, by method, naming that id: a hotkey's by
 * `launcher.hotkeyResult`, a dialog's by `launcher.chosen`, the selection's
 * by `launcher.context`, effects' by `launcher.carriedOut`. One not
 * answered in time, or whose screen goes, ends as refused or cancelled.
 */
export type LauncherScreenRequest =
  /** The launcher was turned on or off: its panel, hotkey and pill are
   *  made, or let go of for good. */
  | { request: 'turnOn' }
  | { request: 'turnOff' }
  /** Takes this as the panel's hotkey, in place of any before. */
  | { request: 'holdHotkey'; id: string; accelerator: string }
  /** Takes an item's hotkey; each press is told by `launcher.hotkeyPressed`. */
  | { request: 'registerHotkey'; id: string; accelerator: string }
  /** Lets go of an item's hotkey it was given. */
  | { request: 'unregisterHotkey'; accelerator: string }
  /** Has the person choose, in a dialog. */
  | { request: 'choose'; id: string; choice: LauncherChoice }
  /** What is selected in the app in front, once the panel is out of the
   *  way: answered by `launcher.context { selection: { id, text } }`.
   *  Never asked of the native launcher: the core reads it itself. */
  | { request: 'selection'; id: string }
  /** macOS is to ask the person for Accessibility. */
  | { request: 'askAccessibility' }
  /** Offlane is to open at login, or not. */
  | { request: 'openAtLogin'; on: boolean }
  /** Follows a hotkey's run near the pointer while there is no panel:
   *  `launcher.pillOf` says how it goes. */
  | { request: 'followRun'; runId: string }
  /** The run followed has moved on: ask `launcher.pillOf` again. */
  | { request: 'runsChanged' }
  /** Carries out effects the core started itself (an item's hotkey, a
   *  timer, a menu bar action), in order, as `launcher.run` returns them. */
  | { request: 'effects'; id: string; effects: Effect[] }
  /** Shows an overlay away from the panel, in place of any with its id. A
   *  press on one whose clicks don't go through is told by
   *  `launcher.overlayPressed`. */
  | { request: 'overlay'; view: OverlayView }
  /** The overlay with that id goes. */
  | { request: 'overlayHide'; id: string };

/** What the launcher's screen alone knows, as it tells the core. Each is
 *  given when it changes; until one is, the core takes the safe answer
 *  (hidden, can't paste, not trusted, no menu bar icon). */
export interface LauncherScreenContext {
  /** Whether the panel shows now. */
  visible?: boolean;
  /** Whether pasting can be done on this Mac, and now. The native
   *  launcher pastes with the core's Accessibility, so for it the core
   *  answers these three itself, and what it says of them isn't taken. */
  canPaste?: boolean;
  pasteReady?: boolean;
  /** Whether Offlane has Accessibility. */
  trusted?: boolean;
  /** Whether Offlane opens at login. */
  openAtLogin?: OpenAtLogin | null;
  /** Whether the menu bar icon shows. */
  menuBar?: boolean;
  /** The main window's page has drawn its first frame. */
  firstPaint?: true;
  /** The answer to a `selection` request: null for nothing selected. */
  selection?: { id: string; text: string | null };
}

/** Words under the rows: a note of the search, or (`empty`) what is said
 *  when there is nothing to show. */
export interface NativeNote {
  text: string;
  kind: 'note' | 'empty';
}

/** Rows under a heading, in order. A section with no rows is never sent. */
export interface NativeSection {
  heading: string;
  items: LauncherItem[];
}

/** The `seq` (or, for `launcher.search`, the `requestId`) of an answer to
 *  a search that was superseded: below 0, so lower than any `seq` a face
 *  can send (a negative one is refused) and any id of a page that counts
 *  its requests up from 0. */
export const SUPERSEDED_ID = -1;

/**
 * The launcher's search answered as a face draws it, deciding nothing
 * itself. Part 0 answers `launcher.native.search`; later parts (files found)
 * come on `launcher:native-results`, each the whole answer again with a
 * higher `part`, the last with `done`. A part for an older `seq`, or a lower
 * part after a higher one, is to be dropped.
 *
 * A search a later one of the same connection took the place of (or that
 * connection's `launcher.cancel`) stops where it is and answers with
 * `superseded`, no rows, `done` and `seq` SUPERSEDED_ID: that answer is to
 * be dropped too, never drawn, and no part follows it. Its `seq` is lower
 * than any a face sends, so a face that drops older seqs drops it even
 * without knowing `superseded`.
 */
export interface NativeSearchAnswer {
  seq: number;
  part: number;
  /** Whether that is all: no more parts will come for this `seq`. */
  done: boolean;
  /** In the order they are shown, each row once. */
  sections: NativeSection[];
  notes: NativeNote[];
  /** The short names the person gave the rows shown, by row id. */
  aliases: Record<string, string>;
  /** What the footer says for each row, by row id; none for a row with
   *  nothing to do. */
  footers: Record<string, NativeFooterEntry[]>;
  /** What ⌘↵ runs on each row, by row id; a row without one has nothing
   *  for ⌘↵. ↵ runs the first of the row's own `actions`. */
  secondary: Record<string, ActionId>;
  /** Slim Start: only the search field shows, and there are no rows,
   *  until something is typed. */
  slim?: true;
  /** In the files view, until the person has said whether Offlane may
   *  list their files: the view to draw in place of the rows (see
   *  `launcher.fileAccess`). */
  access?: FileAccessView;
  /**
   * The row to select as the answer is drawn, by id, when it isn't simply
   * the first. With nothing typed and nothing held: the newest run that
   * ended since the panel last showed, so ⌘C and ⇥ act on what it made at
   * once; failing that, the first row whose ↵ only opens or shows
   * something (an app, a file, a tool's page, a command that opens a
   * view), never one that acts by itself, such as a capture. Without it,
   * and without `none`, the first row is selected.
   *
   * The same holds when the row a face has selected goes from its rows
   * while the panel shows (hidden, or ranked away as more is found): it
   * selects as the new answer says, here or by `none`.
   */
  selected?: string;
  /** Nothing typed, and no row may be selected first: no row is selected,
   *  and ↵ does nothing, until the person moves to a row or types. Never
   *  sent with `selected`. */
  none?: true;
  /** A later search took this one's place before it was answered: see
   *  above. */
  superseded?: true;
}

/** Each method's params and result. A method with no params takes nothing
 *  or `{}`. */
export interface LauncherMethods {
  // What the page asks each time it shows, and as it is used.
  'launcher.state': { params: undefined; result: LauncherState };
  /** A new search for each key: a later one on the same connection, or
   *  its `launcher.cancel`, takes this one's place, and it answers
   *  `superseded`, with nothing found and `requestId` SUPERSEDED_ID. */
  'launcher.search': { params: SearchRequest; result: SearchResponse };
  /** Stops this connection's search under way, main search and files. */
  'launcher.cancel': { params: undefined; result: void };
  /** Something typed was searched and used, kept for ↑. */
  'launcher.searched': { params: { text: string }; result: void };
  /** The panel is about to show. `kept` says what it shows: what it had as
   *  it hid (what was typed, and the view it was in), whose rows can still
   *  be run, or main search with nothing typed. The core decides, by how
   *  long Settings › Launcher keeps a hidden panel's place, so a face keeps
   *  what it drew until it has asked, and clears itself when told false. */
  'launcher.shown': { params: undefined; result: { kept: boolean } };
  /** The panel has hidden. What was found for that show is forgotten at
   *  once, or, where Settings › Launcher keeps its place, once that time
   *  is up. */
  'launcher.hidden': { params: undefined; result: void };
  /** The search answered as it is drawn: sections in order, notes,
   *  aliases, footers and what ⌘↵ runs. Later parts come on
   *  `launcher:native-results` to the launcher's screen alone. `text: ""`
   *  answers the empty launcher. */
  'launcher.native.search': {
    /** `traceId`: the launcher's id for this search, 8 lowercase hex
     *  characters, repeated in the core's trace line while it is on. */
    params: { text: string; seq: number; traceId?: string };
    result: NativeSearchAnswer;
  };
  /** Every action for a row, for the ⌘K panel; with `filter`, only those
   *  that match what is typed in it, best first. A face that draws
   *  sub-menus says so with `submenus`, and gets some actions folded into
   *  one (actionMenu.ts) while nothing is typed; any other gets them all
   *  in one list, as before. */
  'launcher.actions': {
    params: {
      itemId: string;
      filter?: string;
      submenus?: boolean;
      /** For the calculator's answer, which only the face knows: a colour
       *  is offered in every format. */
      calc?: CalcAnswer;
    };
    result: ActionDescriptor[];
  };
  /** Runs an item's action: what is done, and what the face must do. */
  'launcher.run': { params: RunRequest; result: Acted<RunResult> };
  /** ⌘Z with nothing typed: brings back what was hidden or disabled just
   *  now while the panel shows, or else takes back what Quick Add just
   *  added, or else undoes the newest run, if it has just ended while the
   *  panel shows; what was done, to say. */
  'launcher.undo': { params: undefined; result: string };
  /** What `launcher.undo` would undo now, and until when, without doing
   *  it: for a run, the id its card has, so the card can say "⌘Z to Undo"
   *  exactly while that is so. Told again by `launcher:undo-next` each
   *  time it changes. */
  'launcher.undoNext': { params: undefined; result: UndoNext };
  /** Runs the item a link names ("offlane://run/<id>"), as its hotkey
   *  would. The face passes on a link it was opened with, as it came. */
  'launcher.deepLink': { params: { url: string }; result: void };
  /** Icons for the rows on screen, by key, as data URLs. */
  'launcher.icons': {
    params: { keys: string[] };
    result: Record<string, string>;
  };

  // Views and forms an action opened this show.
  'launcher.viewSearch': {
    params: { viewId: string; query: string; filter?: string };
    result: ViewSection[];
  };
  /** The cells of a grid view, for what is typed in it and its filter. */
  'launcher.gridSearch': {
    params: { viewId: string; query: string; filter?: string };
    result: GridSection[];
  };
  'launcher.resolveForm': {
    params: { viewId: string; text: string };
    result: Record<string, FormOption>;
  };
  'launcher.submitForm': {
    params: { viewId: string; values: FormValues };
    result: FormResult;
  };
  'launcher.formTool': {
    params: { viewId: string; tool: string };
    result: FormToolResult;
  };

  // What is held, and the runs made from it.
  /** Holds the files of rows listed this show, or adds them. */
  'launcher.hold': {
    params: { ids: string[]; add?: true };
    result: HeldState | null;
  };
  /** Holds files dropped on the face, by where they are; or given to it
   *  from the Dock or the main window. With `show`, the panel is shown
   *  first, on whichever screen is the launcher's, and the files are held
   *  only if one showed it: the answer then says which. */
  'launcher.holdFiles': {
    params: {
      paths: string[];
      add: boolean;
      via?: 'drop' | 'dock' | 'app';
      show?: boolean;
    };
    result: HeldState | HeldShown | null;
  };
  /** Holds a dropped link. */
  'launcher.holdLink': { params: { url: string }; result: void };
  /** Holds the files, picture or link on the clipboard, if it has any. */
  'launcher.paste': { params: undefined; result: PasteAnswer };
  /** Has the person choose files to hold. */
  'launcher.choose': { params: undefined; result: void };
  /** Lets go of what is held, or (`last`) of the file added last. */
  'launcher.release': { params: { last?: true }; result: void };
  /** The files a row or the hold stands for, to drag out of the face. */
  'launcher.dragOut': { params: { id: string }; result: Acted<void> };
  /** Where a held row's run would save its results, for each file it would
   *  be given, before it runs: as ↵ would run it, or (`elsewhere`) as ⌘K's
   *  saving the other way once would. Nothing is run or changed. The run's
   *  card says the same of each file it made, once it ends (QuickJob's
   *  `saved`), with the line for a reason worth saying under its detail.
   *  Or, for a tool picked first, where ↵ on a file listed for it would
   *  save: `tool` is the tool's id and `file` the listed row's id. The
   *  file is named as the one file held (`held` 0), as ↵ holds it alone.
   *  Refused where ↵ wouldn't run the tool as it is: one that opens, or
   *  lists its choices, whose rows are then held rows to ask of. */
  'launcher.saveTargets': {
    params:
      | { row: string; elsewhere?: boolean }
      | { tool: string; file: string; elsewhere?: boolean };
    result: SaveTargets<HeldSaveInput>;
  };
  /** What is typed while files are held, read as settings. */
  'launcher.typed': { params: TypedRequest; result: TypedAnswer };
  /** A button of a quick conversion's card. */
  'launcher.jobAction': {
    params: { id: string; action: QuickJobAction };
    result: Acted<{ ask?: string; job?: string }>;
  };

  // The menu bar item's menu.
  'launcher.menu': { params: { hotkey: string | null }; result: LauncherMenu };
  /** When the next timer ends, for the menu bar; null with none. */
  'launcher.nextTimer': { params: undefined; result: number | null };
  'launcher.cancelTimer': { params: { id: string }; result: void };
  /** Reads a text result aloud, in place of anything read before. The
   *  answer's `note` is for the person ("Reading the first part"), or null.
   *  It is refused when no voice speaks the text's language. */
  'launcher.readAloud': {
    params: { text: string };
    result: { note: string | null };
  };
  /** The menu bar's gauges as they are drawn now, each one the person
   *  chose to show, in order; none while the launcher is off. A face draws
   *  each as an item of its own beside Offlane's icon, and is told of
   *  every change on `launcher:gauges`. */
  'launcher.gauges': { params: undefined; result: GaugeLine[] };
  /** A gauge's menu, as it is clicked: its details and the apps that used
   *  the most. The network's asks for the public address, and takes a
   *  second or so to measure the apps. */
  'launcher.gaugeMenu': { params: { id: GaugeId }; result: GaugeMenu };
  /** Test Connection, from the network gauge's menu: macOS's own test,
   *  which says how it went in a notification. Nothing new starts while one
   *  is under way. */
  'launcher.testConnection': { params: undefined; result: void };
  /** An Activity Board opens (`on`) or closes. While one is open on any
   *  connection, the Mac is read every two seconds and each reading is
   *  told on `launcher:activity`; a connection that closes closes its
   *  board. The latest reading, if there is one yet. */
  'launcher.activity.watch': {
    params: { on: boolean };
    result: ActivityLive | null;
  };
  /** The Activity Board's history: a reading a minute for the last day,
   *  the oldest first, a page at a time. `after` is the `next` of the page
   *  before; `limit` at most 360. Empty while the history is off. */
  'launcher.activity.history': {
    params: { after?: number; limit?: number };
    result: ActivityHistoryPage;
  };
  /** External Display Brightness: a line for each external display, as
   *  the menu bar's menu opens; none while it is off. Reading a display
   *  takes a moment the first time. */
  'launcher.brightness': { params: undefined; result: BrightnessLine[] };
  /** The microphones Speak to Type can hear, by uid and name, for its
   *  setting; none where this Mac's helper can't list them. */
  'launcher.microphones': {
    params: undefined;
    result: { uid: string; name: string }[];
  };
  /** A slider in that menu moved: the display is set to it, in percent.
   *  Only where it ends up is sent, as the display can take it. */
  'launcher.setBrightness': {
    params: { id: string; brightness?: number; contrast?: number };
    result: void;
  };
  /** Clipboard history stops keeping copies for a while, or starts again. */
  'launcher.pauseClipboard': { params: undefined; result: void };
  'launcher.resumeClipboard': { params: undefined; result: void };
  /** Copies are left alone while `on`: Offlane itself is writing them. */
  'launcher.holdHistory': { params: { on: boolean }; result: void };

  // The launcher's screen.
  /** This connection is the launcher's screen from now on, in place of
   *  any other, which is told `launcher:detached`. */
  'launcher.attach': { params: undefined; result: void };
  /** This connection is no longer the launcher's screen, and stays open:
   *  what its runs still wait on ends with the safe answers, and its calls
   *  ask the screen of the moment from now on. If it was the screen of the
   *  moment there is none now. One that isn't a screen changes nothing. */
  'launcher.detach': { params: undefined; result: void };
  /** Whether macOS gave the hotkey a request asked for. */
  'launcher.hotkeyResult': {
    params: { id: string; ok: boolean };
    result: void;
  };
  /** An item's hotkey was pressed. */
  'launcher.hotkeyPressed': { params: { accelerator: string }; result: void };
  /** An overlay the core asked for was pressed: on a row of its list, by
   *  the row's id, or anywhere else (null). */
  'launcher.overlayPressed': {
    params: { id: string; itemId: string | null };
    result: void;
  };
  /** A key or a drag on a grid overlay the core asked for, which has the
   *  keys and the pointer while it shows. Esc is said too when it loses
   *  them to another window. */
  'launcher.overlayInput': {
    params: { id: string; input: GridInput };
    result: void;
  };
  /** What the person chose in a dialog the core asked for: files or
   *  folders, an app, or nothing. */
  'launcher.chosen': {
    /** Exactly one of `paths`, `app` (the app's path) or `cancelled`. */
    params: { id: string; paths?: string[]; app?: string; cancelled?: true };
    result: void;
  };
  /** What the screen alone knows, as it changes. */
  'launcher.context': { params: LauncherScreenContext; result: void };
  /** Whether effects the core asked for were carried out: false for a
   *  paste that couldn't be made. */
  'launcher.carriedOut': { params: { id: string; ok: boolean }; result: void };
  /** A hotkey's run, as the pill shows it; null once it has gone. */
  'launcher.pillOf': { params: { runId: string }; result: PillView | null };
  /** The rows the launcher offers for files given to the main window. */
  'launcher.windowActions': {
    params: { given: unknown[] };
    result: WindowActions;
  };
  /** The files ⌘⇧K in the main window hands the launcher to hold. */
  'launcher.launcherPaths': {
    params: { files?: unknown[]; jobs?: string[] };
    result: string[];
  };
  /** A note for the panel, now or when it next shows. */
  'launcher.say': { params: { note: string }; result: void };
  /** One of the buttons of the view that asks for access to files, shown
   *  in place of the files view until the person answers: what to show
   *  next, and what the screen must do (open System Settings, keep the
   *  panel open). */
  'launcher.fileAccess': {
    params: { choice: FileAccessChoice };
    result: Acted<FileAccessAnswer>;
  };
  /** Opens a route of the main window's page. */
  'launcher.openPage': { params: { route: string }; result: Acted<void> };
  /** Shows the panel at one item, by its id: a script's or a quicklink's
   *  row alone, selected, which runs only as any row does, by ↵ or ⌘K.
   *  With `chooseFolder`, a quicklink's form shows in place of its row,
   *  with its folder button pressed (`press` on `pushView`), so a file or
   *  folder on this Mac can be chosen for it. Whoever asks, it shows on
   *  the launcher's screen, by an `effects` request. An item that isn't
   *  there, or can't be shown, is refused, and nothing shows. `shown` is
   *  false where there was no screen to show it on. */
  'launcher.showItem': {
    params: { itemId: string; chooseFolder?: boolean };
    result: { shown: boolean };
  };

  // Settings › Launcher.
  'launcher.settings.get': { params: undefined; result: LauncherSettingsState };
  'launcher.settings.set': {
    params: LauncherSettingsPatch;
    result: LauncherSettingsState;
  };
  /** Forgets frecency, affinity and Calculator History; settings stay. */
  'launcher.settings.resetLearning': { params: undefined; result: void };
  /** Deletes what in the launcher's database can't be read. */
  'launcher.settings.resetDatabase': {
    params: undefined;
    result: LauncherSettingsState;
  };
  /** Deletes an item's alias and hotkey. */
  'launcher.bindings.remove': {
    params: { itemId: string };
    result: LauncherSettingsState;
  };
  /** Settings › Keys and Names: every short name and hotkey, by kind, in
   *  parts; `from` is the `next` of the part before. */
  'launcher.keys.get': { params: { from?: number }; result: KeysPage };
  /** Changes a row's short name, its hotkey or both: only the parts named,
   *  and an empty one, or null, removes it. */
  'launcher.keys.set': {
    params: { itemId: string; alias?: string | null; hotkey?: string | null };
    result: KeysChanged;
  };
  /** Unpins one, or brings one hidden back. */
  'launcher.pins.remove': {
    params: { id: string };
    result: LauncherSettingsState;
  };
  /** Has the person choose an app clipboard history is to leave alone. */
  'launcher.excludedApps.add': {
    params: undefined;
    result: LauncherSettingsState;
  };
  'launcher.excludedApps.remove': {
    params: { bundleId: string };
    result: LauncherSettingsState;
  };
  /** Has the person choose an app that stays open as its last window
   *  closes. */
  'launcher.lastWindowApps.add': {
    params: undefined;
    result: LauncherSettingsState;
  };
  'launcher.lastWindowApps.remove': {
    params: { bundleId: string };
    result: LauncherSettingsState;
  };
  /** Asks macOS for a permission, or shows where it can be changed. */
  'launcher.permissions.request': {
    params: { name: Permission };
    result: Acted<void>;
  };
  /** The button of the first-run walkthrough's step `from` was pressed:
   *  the step to show next, or null after the last. */
  'launcher.walkthrough.next': {
    params: { from: WalkStep };
    result: Walkthrough | null;
  };
  /** The first-run walkthrough was skipped: it isn't shown again. */
  'launcher.walkthrough.skip': { params: undefined; result: void };

  // Colour Schemes. Every change answers with the list as it then stands,
  // and tells the launcher's screen on `launcher:schemes`. A scheme that
  // is badly formed, or whose text can't be read well enough, is refused
  // with a sentence that says why.
  /** Every scheme, Offlane's own first, the one in use, and which of its
   *  two sets is used. */
  'launcher.schemes.list': { params: undefined; result: SchemesView };
  /** Changes the person's scheme `id`, or with no `id` adds a new one;
   *  answers the id it has. Offlane's own can't be changed. */
  'launcher.schemes.save': {
    params: { id?: string; scheme: SchemeBody };
    result: { view: SchemesView; id: string };
  };
  /** Removes one of the person's schemes. If it was in use, Offlane's own
   *  is. */
  'launcher.schemes.delete': { params: { id: string }; result: SchemesView };
  /** Adds the scheme a file's text holds, or the one an
   *  "offlane://scheme/…" link packs: exactly one of the two. It is not
   *  put in use. A face asks the person before it passes on a link. */
  'launcher.schemes.import': {
    params: { text?: string; link?: string };
    result: { view: SchemesView; id: string };
  };
  /** Puts the scheme `id` in use, says which of its sets is used
   *  (`appearance`), or both: at least one of the two. */
  'launcher.schemes.switch': {
    params: { id?: string; appearance?: Appearance };
    result: SchemesView;
  };
  'launcher.scripts.openFolder': {
    params: undefined;
    result: Acted<LauncherSettingsState>;
  };
  'launcher.scripts.chooseFolder': {
    params: undefined;
    result: LauncherSettingsState;
  };
  /** Turns script commands off, forgetting which were approved. */
  'launcher.scripts.turnOff': {
    params: undefined;
    result: LauncherSettingsState;
  };
  /** Moves the scripts of the folder the person chose into the Offlane
   *  folder's, as `scripts.moveOffered` offers, and uses that from then
   *  on. The folder they chose stays. */
  'launcher.scripts.moveToFolder': {
    params: undefined;
    result: LauncherSettingsState;
  };
  /** Has the person choose a folder for the file index to look in,
   *  besides the home folder; it is looked through at once while the index
   *  is on. */
  'launcher.fileIndex.addFolder': {
    params: undefined;
    result: LauncherSettingsState;
  };
  /** Takes a folder off the file index's list: all it listed there is
   *  forgotten. */
  'launcher.fileIndex.removeFolder': {
    params: { folder: string };
    result: LauncherSettingsState;
  };
  /** Has the file index look through every folder again, started at once
   *  if it isn't running. */
  'launcher.fileIndex.lookAgain': {
    params: undefined;
    result: LauncherSettingsState;
  };
  /** Deletes the file index, every file of it; it is then as if never
   *  asked for. */
  'launcher.fileIndex.delete': {
    params: undefined;
    result: LauncherSettingsState;
  };
  /** A page of what Speak to Type typed, the newest first: those before
   *  entry `before`, if given, and those with every word of `query` at the
   *  start of one of theirs, if given; `limit` at most 25. Empty while
   *  nothing is kept. */
  'launcher.speakToType.history': {
    params: { before?: number; query?: string; limit?: number };
    result: SpokenPage;
  };
  /** Deletes one entry of the history; whether it was there. */
  'launcher.speakToType.remove': {
    params: { id: number };
    result: { removed: boolean };
  };
  /** Deletes the whole history, leaving nothing of it on disk. A face asks
   *  the person first. How much was spoken stays. */
  'launcher.speakToType.clearHistory': { params: undefined; result: void };
  /** How many words were spoken today, this week and in all, and on each
   *  of the last 30 days. */
  'launcher.speakToType.stats': { params: undefined; result: SpeakStats };
  /** Forgets how much was spoken. A face asks the person first. */
  'launcher.speakToType.clearStats': {
    params: undefined;
    result: SpeakStats;
  };
  /** Work Sessions: the one running, the lists saved, and the time kept
   *  today, this week and in all. A session is started, paused and ended
   *  by its commands (`command:start-work-session` and the rest). */
  'launcher.workSessions.state': {
    params: undefined;
    result: WorkSessionsState;
  };
  /** Saves a list in place of any of its name, compared without case.
   *  Apps without a bundle id and sites that aren't hosts are left out. A
   *  session under way keeps the copy it started with. */
  'launcher.workSessions.saveList': {
    params: { list: WorkList };
    result: WorkSessionsState;
  };
  'launcher.workSessions.deleteList': {
    params: { name: string };
    result: WorkSessionsState;
  };
  /** A page of the sessions that ended, the newest first: those that
   *  ended before `before` (ms since 1970), if given. */
  'launcher.workSessions.history': {
    params: { before?: number };
    result: { sessions: PastSession[]; more: boolean };
  };
  /** Forgets every session that ended. A face asks the person first. */
  'launcher.workSessions.clearHistory': {
    params: undefined;
    result: WorkSessionsState;
  };

  // The Top-Edge Tray. A face draws it from what it is told: each file by
  // its name, never its path. Every change is told on `launcher:edge-tray`
  // too. The tray holds at most 100 files, so its answer never pages.
  /** What the tray holds, each file looked for first: one moved or
   *  renamed is found again, one gone is taken out. */
  'launcher.edgeTray.state': { params: undefined; result: EdgeTrayState };
  /** Puts files dropped on the tray in it, by where they are. Those not
   *  there, and those it holds already, are left out; `note` says how many
   *  were added, or that it is full. Refused if none is there. */
  'launcher.edgeTray.add': {
    params: { paths: string[] };
    result: EdgeTrayState & { note?: string };
  };
  /** Takes files out of the tray, by their ids; the files are left alone. */
  'launcher.edgeTray.remove': {
    params: { ids: string[] };
    result: EdgeTrayState;
  };
  /** Empties the tray. A face asks the person first. */
  'launcher.edgeTray.clear': { params: undefined; result: EdgeTrayState };
  /** Does something with the tray's files, or (`ids`) some of them: drags
   *  them out (`drag`), sends them by AirDrop (`airdrop`), shows them in
   *  Finder (`reveal`), opens them (`open`), holds them in the launcher,
   *  which shows with the tools for them (`tool`), or runs one of the
   *  person's recipes (`recipe`, by its id, from `recipes.list`) on those
   *  that aren't folders, showing the form of what it asks at each run, or
   *  the launcher with its card. The tray keeps them all the same. */
  'launcher.edgeTray.act': {
    params: { action: TrayAction; ids?: string[]; recipe?: string };
    result: Acted<void>;
  };
  /** Where a drag held over opens the tray on each display (the notch, or
   *  the top centre where there is none), and where the tray shows. */
  'launcher.edgeTray.zones': { params: undefined; result: EdgeTrayZone[] };

  // What needs Accessibility, done by the core for a launcher of its own,
  // so that only Offlane, never the launcher too, need be allowed it.
  /** Presses keys in the app in front: false if Offlane isn't allowed
   *  Accessibility, a password field has the keyboard, or macOS refused.
   *  Given a list of up to `launcherKeysMax` keys, it presses them in order
   *  as one call, stops at the first that fails, and answers how many were
   *  pressed, so that a long typed expansion isn't cut short by the limit
   *  on calls. */
  'launcher.postKeys': {
    params: { keys: LauncherKeys | LauncherKeys[] };
    result: { posted: boolean | number };
  };
  /** What is selected in an app's focused field: null if Offlane isn't
   *  allowed Accessibility, or the app doesn't say. */
  'launcher.selectedText': {
    params: { pid: number };
    result: { text: string | null };
  };
  /** Whether Offlane is allowed Accessibility. With `ask`, macOS asks the
   *  person first, and if it still isn't, its pane in System Settings
   *  opens. */
  'launcher.accessibility': {
    params: { ask?: boolean };
    result: { trusted: boolean };
  };
}

/** The keys `launcher.postKeys` presses: ⌘V and ⌘C, and those a typed
 *  expansion takes back what was typed with. No others. */
export const launcherKeys = Object.freeze([
  'cmd+v',
  'cmd+c',
  'left',
  'delete',
  'space',
  'tab',
  'return',
] as const);

export type LauncherKeys = (typeof launcherKeys)[number];

/** The most keys one `launcher.postKeys` call may press: enough for a long
 *  keyword taken back and the cursor moved through a long snippet. */
export const launcherKeysMax = 1024;

export type LauncherMethodName = keyof LauncherMethods;

/** Every method, written once so the list can't miss one of the types. */
const methodSet: Record<LauncherMethodName, true> = {
  'launcher.state': true,
  'launcher.search': true,
  'launcher.native.search': true,
  'launcher.cancel': true,
  'launcher.searched': true,
  'launcher.shown': true,
  'launcher.hidden': true,
  'launcher.actions': true,
  'launcher.run': true,
  'launcher.undo': true,
  'launcher.undoNext': true,
  'launcher.deepLink': true,
  'launcher.icons': true,
  'launcher.viewSearch': true,
  'launcher.gridSearch': true,
  'launcher.resolveForm': true,
  'launcher.submitForm': true,
  'launcher.formTool': true,
  'launcher.hold': true,
  'launcher.holdFiles': true,
  'launcher.holdLink': true,
  'launcher.paste': true,
  'launcher.choose': true,
  'launcher.release': true,
  'launcher.dragOut': true,
  'launcher.saveTargets': true,
  'launcher.typed': true,
  'launcher.jobAction': true,
  'launcher.menu': true,
  'launcher.nextTimer': true,
  'launcher.gauges': true,
  'launcher.gaugeMenu': true,
  'launcher.testConnection': true,
  'launcher.activity.watch': true,
  'launcher.activity.history': true,
  'launcher.brightness': true,
  'launcher.microphones': true,
  'launcher.setBrightness': true,
  'launcher.cancelTimer': true,
  'launcher.readAloud': true,
  'launcher.pauseClipboard': true,
  'launcher.resumeClipboard': true,
  'launcher.holdHistory': true,
  'launcher.attach': true,
  'launcher.detach': true,
  'launcher.hotkeyResult': true,
  'launcher.hotkeyPressed': true,
  'launcher.overlayPressed': true,
  'launcher.overlayInput': true,
  'launcher.chosen': true,
  'launcher.context': true,
  'launcher.carriedOut': true,
  'launcher.pillOf': true,
  'launcher.windowActions': true,
  'launcher.launcherPaths': true,
  'launcher.say': true,
  'launcher.fileAccess': true,
  'launcher.openPage': true,
  'launcher.showItem': true,
  'launcher.settings.get': true,
  'launcher.settings.set': true,
  'launcher.settings.resetLearning': true,
  'launcher.settings.resetDatabase': true,
  'launcher.bindings.remove': true,
  'launcher.keys.get': true,
  'launcher.keys.set': true,
  'launcher.pins.remove': true,
  'launcher.excludedApps.add': true,
  'launcher.excludedApps.remove': true,
  'launcher.lastWindowApps.add': true,
  'launcher.lastWindowApps.remove': true,
  'launcher.permissions.request': true,
  'launcher.walkthrough.next': true,
  'launcher.walkthrough.skip': true,
  'launcher.schemes.list': true,
  'launcher.schemes.save': true,
  'launcher.schemes.delete': true,
  'launcher.schemes.import': true,
  'launcher.schemes.switch': true,
  'launcher.scripts.openFolder': true,
  'launcher.scripts.chooseFolder': true,
  'launcher.scripts.turnOff': true,
  'launcher.scripts.moveToFolder': true,
  'launcher.fileIndex.addFolder': true,
  'launcher.fileIndex.removeFolder': true,
  'launcher.fileIndex.lookAgain': true,
  'launcher.fileIndex.delete': true,
  'launcher.speakToType.history': true,
  'launcher.speakToType.remove': true,
  'launcher.speakToType.clearHistory': true,
  'launcher.speakToType.stats': true,
  'launcher.speakToType.clearStats': true,
  'launcher.workSessions.state': true,
  'launcher.workSessions.saveList': true,
  'launcher.workSessions.deleteList': true,
  'launcher.workSessions.history': true,
  'launcher.workSessions.clearHistory': true,
  'launcher.edgeTray.state': true,
  'launcher.edgeTray.add': true,
  'launcher.edgeTray.remove': true,
  'launcher.edgeTray.clear': true,
  'launcher.edgeTray.act': true,
  'launcher.edgeTray.zones': true,
  'launcher.postKeys': true,
  'launcher.selectedText': true,
  'launcher.accessibility': true,
};

export const launcherMethodNames = Object.freeze(
  Object.keys(methodSet) as LauncherMethodName[],
);

/** What a face is told without asking, by topic. */
export interface LauncherTopics {
  /** Files for a search, as they are found. */
  'launcher:results': ResultsChunk;
  /** A change to a view that is open. */
  'launcher:view-patch': ViewPatch;
  /** A view to show at once, for an item whose hotkey was pressed. */
  'launcher:push-view': { viewId: string; view: LauncherView };
  /** What is held now, or null once it is let go. */
  'launcher:held': HeldState | null;
  /** What the Top-Edge Tray holds, after each change to it. */
  'launcher:edge-tray': EdgeTrayState;
  /** The quick conversions to show. */
  'launcher:jobs': QuickJob[];
  /** The rows of runs that ended lately. */
  'launcher:finished': LauncherItem[];
  /** What was noticed as the panel showed (a copied link, the front app). */
  'launcher:context': LauncherContext;
  /** Settings › Launcher as it is now, after any change made through the
   *  core, and as a screen attaches. */
  'launcher:settings': LauncherSettingsState;
  /** The colour schemes as they are now, after any change to them. A
   *  screen asks `launcher.schemes.list` as it starts. */
  'launcher:schemes': SchemesView;
  /** The menu bar item's menu, each time it is to be drawn again. */
  'launcher:menu': LauncherMenuState;
  /** The menu bar's gauges, each time one changes, is turned on or off,
   *  or the launcher is: the whole list, which is empty with none to show. */
  'launcher:gauges': GaugeLine[];
  /** A reading of the Activity Board, every two seconds while one is
   *  open. */
  'launcher:activity': ActivityLive;
  /** What the core asks of its screen. */
  'launcher:screen': LauncherScreenRequest;
  /** Another connection is the launcher's screen now; this one is not. */
  'launcher:detached': null;
  /** A later part of a search asked by `launcher.native.search`: the whole
   *  answer again. Told only to the launcher's screen that asked. */
  'launcher:native-results': NativeSearchAnswer;
  /** What `launcher.undo` would undo now, as `launcher.undoNext` says
   *  it, each time that changes: something added by Quick Add, hidden or
   *  disabled, a run ending, the panel showing or hiding, an undo, or ten
   *  seconds running out. */
  'launcher:undo-next': UndoNext;
  /** The wait for Full Disk Access ended of itself: it was turned on (show
   *  the files view, whose index has started) or three minutes passed
   *  (draw the access view as given). */
  'launcher:file-access': FileAccessAnswer;
}

export type LauncherTopic = keyof LauncherTopics;

const topicSet: Record<LauncherTopic, true> = {
  'launcher:results': true,
  'launcher:view-patch': true,
  'launcher:push-view': true,
  'launcher:held': true,
  'launcher:edge-tray': true,
  'launcher:jobs': true,
  'launcher:finished': true,
  'launcher:context': true,
  'launcher:settings': true,
  'launcher:schemes': true,
  'launcher:menu': true,
  'launcher:gauges': true,
  'launcher:activity': true,
  'launcher:screen': true,
  'launcher:detached': true,
  'launcher:native-results': true,
  'launcher:file-access': true,
  'launcher:undo-next': true,
};

export const launcherTopicNames = Object.freeze(
  Object.keys(topicSet) as LauncherTopic[],
);
