// The launcher's shared types, used by the main process and the launcher page.
// No Electron, Node or React imports, since both sides load this.
import type { SaidMoment } from '../recordings/said';
import type { ExternalToolId } from '../externalTools';
import type { FileKind } from '../fileKinds';
import type { SettingValue } from '../tools';
import type { SavedFile } from '../types';
import type { CantRun } from './cantRun';
import type { CalcParts } from './calc/highlight';
import type { DecimalSetting, NumberStyle } from './calc/numbers';
import type { Rates } from './calc/rates';
import type { CalcAnswer } from './calc/types';
import type { ClipboardSettings, ClipKind, ExcludedApp } from './clipboard';
import type { BindingRow } from './bindings';
import type { FinderContext } from './finder';
import type { FrecencyTable } from './frecency';
import type { Permission, PermissionRow } from './permissions';
import type { QuicklinkSummary } from './quicklinks';
import type { LauncherView } from './views';
import type { PinRow, PinState } from './pins';
import type { HintId } from './hints';
import type { MoveKeys } from './moveKeys';
import type { Walkthrough } from './walkthrough';
import type { NoMatchChoice, NoMatchRows } from './fallbacks';
import type { FaviconSource } from './favicons';
import type { BluetoothSleepStatus } from './bluetoothSleep';
import type { AlertSettings } from '../system/alerts';
import type { GaugeId } from '../system/gauges';
import type { SwitchStatus } from './lastWindow';
import type { BrightnessStatus } from './brightness';
import type { SpeakToTypeStatus } from './speakToType';
import type { ComboShown } from '../tweaks/comboKey';
import type { FileAccessView } from './fileAccess';
import type { FileIndexStatus, PreparingItem } from './fileIndex';
import type { InputSource } from './inputSource';
import type { EscapeKey, InterfaceSize, ReturnAfter, ShowOn } from './panel';
import type { Strictness } from './rank';
import type { PhraseSection } from './systemPhrases';

/** Where an item came from. */
export type Source =
  | 'tool'
  | 'command'
  | 'app'
  | 'file'
  | 'output'
  | 'setting'
  | 'fallback'
  | 'context'
  | 'calc'
  | 'quicklink'
  | 'library'
  | 'timer'
  | 'new-timer'
  | 'clip'
  | 'snippet'
  | 'script'
  | 'held'
  | 'run'
  | 'hint'
  | 'translation'
  | 'translate-pair'
  | 'character'
  | 'capture'
  | 'menu'
  | 'window-layout'
  | 'window'
  | 'travel'
  | 'pad'
  | 'phrase'
  | 'screen-code'
  | 'qr-code'
  | 'pad'
  | 'reshape'
  /** A process in one of the lists of the Mac's commands (Ports, Top),
   *  handed out for one show of the panel under a new id. */
  | 'process'
  | 'recipe'
  /** A kept project, or one of its files or links while it is open. */
  | 'project'
  /** A row of Quick Add's view. */
  | 'quick-add'
  /** A passage of Search Recordings, handed out while its view is open. */
  | 'said'
  /** An event of the Agenda, handed out while main has it out. */
  | 'agenda';

/** What can be done to an item: a tool opens (now, or in a background
 *  tab), a command runs, an app opens, shows in Finder, has its path
 *  copied or says what it is, is removed with what it left, and while it
 *  runs is hidden, quit, quit by force or quit and opened again, a file
 *  those and more, an answer and what it answers are copied,
 *  a quicklink is filled in, changed or deleted, or added from the library,
 *  a timer is started or cancelled, a copy kept in clipboard history is
 *  pinned or deleted, a snippet inserted, copied, changed or deleted, a
 *  row offered for held files done or opened to adjust, a translation
 *  pasted, copied or put in place of what was selected, its languages
 *  swapped or chosen, the two saved as a command, a character pasted or
 *  copied, given a skin tone or search words of the person's own, a menu
 *  item of the app in front used, an open window switched to, closed,
 *  minimised or moved, and any but a file can have its ranking reset. Main
 *  item of the app in front used, a journey's travel time shown, copied or
 *  opened in Maps, a Pad page opened, copied or put in the bin, the Mac
 *  kept awake (its screen too, or not) or let sleep again, a process
 *  ended (asked twice), its server opened, its address or number copied,
 *  or the Mac kept awake until it ends, and any but a
 *  file can have its ranking reset. Main
 *  runs each by id, and refuses one the item doesn't have. */
export type ActionId =
  | 'open'
  | 'open-background'
  | 'run'
  | 'reveal'
  | 'copy-file'
  | 'copy-path'
  | 'copy-name'
  | 'show-info'
  | 'hide-app'
  | 'quit-app'
  | 'restart-app'
  | 'force-quit-app'
  | 'remove-app'
  | 'quick-look'
  | 'open-in-tool'
  | 'quick-run'
  | 'trash'
  | 'copy-result'
  | 'copy-expression'
  | 'copy-hex'
  | 'copy-rgb'
  | 'copy-hsl'
  | 'copy-oklch'
  | 'copy-swiftui'
  | 'fill'
  | 'edit'
  | 'delete'
  | 'add'
  | 'start-timer'
  | 'cancel-timer'
  | 'set-alias'
  | 'set-hotkey'
  | 'copy-deep-link'
  | 'reset-ranking'
  | 'paste-clip'
  | 'copy-clip'
  | 'open-link'
  | 'download-video'
  | 'pin'
  | 'unpin'
  | 'hide-item'
  | 'save-elsewhere'
  | 'delete-clip'
  | 'delete-all-clips'
  | 'pick-clip'
  | 'paste-in-order'
  | 'paste-together'
  | 'reshape-clip'
  | 'paste-reshaped'
  | 'copy-reshaped'
  | 'insert-snippet'
  | 'copy-snippet'
  | 'edit-snippet'
  | 'delete-snippet'
  | 'run-script'
  | 'do'
  | 'adjust'
  | 'hold'
  | 'dismiss'
  | 'try-again'
  | 'change-settings'
  | 'undo'
  | 'repeat'
  | 'replace-selection'
  | 'paste-translation'
  | 'copy-translation'
  | 'swap-languages'
  | 'choose-source'
  | 'use-language'
  | 'save-pair'
  | 'delete-pair'
  | 'delete-window-set'
  | 'paste-character'
  | 'copy-character'
  | 'set-skin-tone'
  | 'use-skin-tone'
  | 'set-character-words'
  | 'clear-recent-characters'
  | 'press-menu-item'
  | 'allow-accessibility'
  | 'read-menus-again'
  | 'switch-to-window'
  | 'close-window'
  | 'minimise-window'
  | 'move-window-to-display'
  | 'lay-out-window'
  | 'allow-screen-recording'
  | 'move-window-here'
  | 'use-window-layout'
  | 'show-travel-time'
  | 'copy-travel-time'
  | 'open-in-maps'
  | 'open-pad-page'
  | 'copy-pad-page'
  | 'delete-pad-page'
  | 'stay-awake'
  | 'stay-awake-screen-off'
  | 'let-sleep'
  | 'copy-screen-text'
  | 'show-qr-code'
  | 'copy-qr-code'
  | 'save-qr-code'
  | 'copy-qr-text'
  | 'read-aloud'
  | 'end-process'
  | 'force-end-process'
  | 'end-parent'
  | 'open-local'
  | 'copy-address'
  | 'copy-free-port'
  | 'copy-pid'
  | 'stay-awake-until'
  | 'switch-to-app'
  | 'open-airplay-setting'
  | 'open-activity-board'
  | 'open-moment'
  | 'leave-out'
  | 'show-more'
  | 'join-call'
  | 'record-meeting'
  | 'allow-calendar'
  | 'tick-off'
  | 'move-to-tomorrow'
  | 'focus-on-this'
  | 'allow-reminders';

/** Where an action is in the ⌘K panel, in this order: what is done to the
 *  item itself, to its file, the tools it can go to, and what can't be
 *  undone. */
export type ActionGroup = 'main' | 'file' | 'tools' | 'danger';

/** One action as the ⌘K panel lists it (`launcher:actions`). */
export interface ActionDescriptor {
  id: ActionId;
  title: string;
  group: ActionGroup;
  /** Other words it is found by in the panel. */
  keywords?: string[];
  /** Its key in the launcher: "↵", "⌘↵". */
  shortcut?: string;
  /** Shown in red, and asked for twice. */
  destructive?: boolean;
  /** For actions that open a tool: which. */
  toolId?: string;
  /** For a quick run: which of the tool's choices, by its id. */
  choice?: string;
  /** For one of a run's files: which, in the order it made them. */
  index?: number;
  /** The actions it opens beside it instead of being run itself, for a
   *  face that asked for sub-menus (actionMenu.ts). One level deep: none
   *  of these holds a sub-menu of its own. */
  submenu?: SubAction[];
}

/** An action inside a sub-menu: run as any other. */
export type SubAction = Omit<ActionDescriptor, 'submenu'>;

/** One row in the results. */
export interface LauncherItem {
  /** Stable across launches: `${source}:${key}`, e.g. "tool:video-to-gif". */
  id: string;
  source: Source;
  title: string;
  /** A second line: the tool's group, an app's folder… */
  subtitle?: string;
  keywords?: string[];
  /** What it does, in a sentence: a tool's. Its words find it too, after
   *  its name and keywords. */
  description?: string;
  /** For quicklinks: one of their icons, by name (quicklinkIcons.ts). */
  symbol?: string;
  /** For files: which tools can take it. */
  kind?: FileKind;
  /** It is asked for twice. */
  confirm?: boolean;
  /** For a copy in clipboard history: what it is. */
  clip?: ClipKind;
  /** For a calculation: its two lines in parts, to colour numbers, units
   *  and operators differently, and the colours to show beside it. */
  calc?: CalcParts;
  /** The short name it goes by of its own, shown beside it: a snippet's
   *  keyword. Typed alone, it puts the item first. */
  alias?: string;
  /** What a list view's side pane shows of it. */
  detail?: ItemDetail;
  /** For files: it is a folder (and has no kind). */
  folder?: boolean;
  /** For a tool's row offered for held files: what ↵ does with it, said
   *  at its right. */
  does?: 'run' | 'open';
  /** Why it can't be done now, for a row shown dimmed: "Already MP3". */
  dimmed?: string;
  /** A run just ended, not yet seen in a show: it is selected first. */
  fresh?: true;
  /** An icon main makes and caches (an app's), asked for by key with
   *  `launcher:icons` once its row shows. */
  icon?: { type: 'cached'; key: string };
  /** What can be done to it, the first being what ↵ does. */
  actions: ActionId[];
  /** The row is a scale with stops; ← and → move along it (dial.ts). A
   *  face that doesn't know it shows the row's title, and ↵ runs it at
   *  `at`. */
  dial?: Dial;
  /** The terminal command the row stands for, shown at the footer's left:
   *  plain text, never run. */
  command?: string;
  /** What ↵ does, said in the footer in place of its first action's own
   *  words: "Restart Finder". */
  enter?: string;
  /** What kind of thing the row is, said at its right in place of its
   *  source's word: "Setting". */
  label?: string;
}

/** One stop of a dial. */
export interface DialStop {
  /** Under the scale: "2h". */
  label: string;
  /** Large, while it is chosen: "For 2 Hours". */
  title: string;
  /** At the right, while it is chosen: "Until 13:35". */
  note: string;
  /** The terminal command the row stands for at this stop, in place of
   *  the row's own. */
  command?: string;
}

/** A row's scale: its stops, in order, and the one chosen to start with. */
export interface Dial {
  stops: DialStop[];
  at: number;
}

/** What a side pane shows of an item: only what is seen, never more. */
export interface ItemDetail {
  /** The start of its text. */
  text?: string;
  /** A picture of it, as a data: URL. */
  image?: string;
  /** A colour to show, one main has checked is a colour. */
  colour?: string;
  metadata: { label: string; value: string }[];
}

/** The page asks main to do something to an item (`launcher:run`). */
export interface RunRequest {
  itemId: string;
  action: ActionId;
  /** What was typed when it ran. */
  query: string;
  /** For open-in-tool and quick-run: which. */
  toolId?: string;
  /** For quick-run: which of the tool's choices, by its id. Main checks
   *  it is one it offered. */
  choice?: string;
  /** For a run's row: which of the files it made, if not the first. */
  index?: number;
  /** For the calculator's answer, which only the page knows. */
  calc?: CalcAnswer;
  /** For a quicklink: what it is filled with, by name. */
  args?: Record<string, string>;
  /** For a row with a dial: the stop chosen, by its place. Without it,
   *  the dial's own `at`. */
  stop?: number;
}

/** An item with the score it ranked by, so results ranked in main and in
 *  the page can be merged into one list. */
export interface ScoredItem {
  item: LauncherItem;
  score: number;
}

/** The page asks main for the items only it knows (apps) that match what
 *  was typed (`launcher:search`); an empty query asks for the ones used
 *  most. */
export interface SearchRequest {
  /** Rises with each request: an answer to an older one is dropped. */
  requestId: number;
  query: string;
  /** Only files of these kinds, for a tool picked first: no apps, and no
   *  folders. Checked in main. */
  kinds?: FileKind[];
  /** The launcher's id for this search, 8 lowercase hex characters,
   *  repeated in the core's trace line while the trace is on. */
  traceId?: string;
}

/** Main's answer: its apps, scored as rank() and suggest() score. */
export interface SearchResponse {
  requestId: number;
  items: ScoredItem[];
  /** Files Offlane made lately, in order: when only they are searched, or
   *  nothing is typed. */
  outputs?: LauncherItem[];
  /** Copies kept in clipboard history, newest first: when only they are
   *  searched. */
  clips?: LauncherItem[];
  /** The person's scripts offered for what was typed, listed after the
   *  rows every search ends with. */
  fallbacks?: LauncherItem[];
  /** Options inside System Settings' panes that match what was typed,
   *  best first: listed in a section of their own, after the results. */
  settings?: LauncherItem[];
  /** The rows for a phrase that names one of the Mac's commands ("don't
   *  sleep 2h"), in a section of their own above the results, which it
   *  never takes the place of. */
  phrase?: PhraseSection;
  /** While Offlane's file index looks through the person's files for the
   *  first time, or as they asked with Look Again: a status shown first,
   *  above the results, in a part of its own with no heading. Titled
   *  PREPARING_TITLE, with preparingLine(files) under it. It is no result:
   *  it can't be selected and does nothing, so ↵, ⌘K and the arrow keys
   *  pass over it. In main search only, with or without a query; gone as
   *  the look ends. Asked again on `launcher:settings`, told as its count
   *  changes. */
  preparing?: PreparingItem;
  /** A later search took this one's place before it was done: it found
   *  nothing, and is to be dropped, never drawn. */
  superseded?: true;
}

/** Results that take main a while to find (files), sent as they come with
 *  `launcher:results`. Each replaces the one before for its request. */
export interface ResultsChunk {
  requestId: number;
  source: 'file';
  /** Best first, ranked among themselves only. */
  items: ScoredItem[];
  /** Whether that is all. */
  done: boolean;
  /** Why there are none, if there is something to say. */
  note?: string;
  /** In the files view, until the person has said whether Offlane may
   *  list their files: the view to draw in place of the files, which are
   *  then not looked for (`launcher.fileAccess` takes its buttons). */
  access?: FileAccessView;
}

/** Main's answer to a run request: it is done, or a view to push. */
export type RunResult =
  | RunDone
  | { kind: 'push'; viewId: string; view: LauncherView };

export interface RunDone {
  kind: 'done';
  /** Whether the panel was hidden for it. */
  hide: boolean;
  /** Not done yet: a destructive action, to be asked for again at once. */
  confirm?: boolean;
  /** Not done: macOS won't let Offlane, and this is how to say so. */
  refused?: string;
  /** The quick conversion it started, shown under the search field. */
  job?: string;
  /** Goes back from the view it was done in. */
  pop?: boolean;
  /** A short note of what happened, e.g. "Paused 2 downloads". */
  toast?: string;
  /** The panel shows the note a moment, then hides, unless a key is
   *  pressed or the pointer moved meanwhile (laterHide.ts). */
  thenHide?: boolean;
  /** The note takes reading: it is seen a little longer first. */
  slow?: boolean;
  /** The note is why something can't be done (See Why), and its end
   *  matters as much as its start: it is shown whole, wrapping onto a
   *  second line or in a small card, never cut short. */
  whole?: boolean;
}

/** Channel names for the launcher's IPC. */
export const LAUNCHER_IPC = {
  actions: 'launcher:actions',
  cancel: 'launcher:cancel',
  context: 'launcher:context',
  formResolve: 'launcher:form-resolve',
  formSubmit: 'launcher:form-submit',
  formTool: 'launcher:form-tool',
  choose: 'launcher:choose',
  held: 'launcher:held',
  hide: 'launcher:hide',
  dragOut: 'launcher:drag-out',
  edgeTray: 'launcher:edge-tray',
  holdFiles: 'launcher:hold-files',
  holdLink: 'launcher:hold-link',
  keepOpen: 'launcher:keep-open',
  keptOpen: 'launcher:kept-open',
  paste: 'launcher:paste',
  holdItems: 'launcher:hold-items',
  icons: 'launcher:icons',
  jobAction: 'launcher:job-action',
  jobs: 'launcher:jobs',
  finished: 'launcher:finished',
  undo: 'launcher:undo',
  typed: 'launcher:typed',
  menuHeight: 'launcher:menu-height',
  menuReady: 'launcher:menu-ready',
  painted: 'launcher:painted',
  pill: 'launcher:pill',
  searched: 'launcher:searched',
  pushView: 'launcher:push-view',
  recordHotkey: 'launcher:record-hotkey',
  release: 'launcher:release',
  ready: 'launcher:ready',
  results: 'launcher:results',
  run: 'launcher:run',
  search: 'launcher:search',
  shown: 'launcher:shown',
  state: 'launcher:state',
  viewPatch: 'launcher:view-patch',
  viewSearch: 'launcher:view-search',
  willHide: 'launcher:will-hide',
} as const;

/** What the empty launcher offers to paste. */
export type CopiedThing = 'files' | 'image';

/** What ⌘V did: held something, or nothing, and then the text goes in the
 *  field, or why there is none. */
export type PasteAnswer = { held: true } | { held: false; note?: string };

/** What main noticed as the panel showed (`launcher:context`), sent after
 *  `launcher:shown`, each part as it is known. */
export interface LauncherContext {
  /** The site of a web link on the clipboard. The link stays in main. */
  clipboardHost?: string;
  /** What couldn't be said meanwhile: macOS refused the notification. */
  note?: string;
  /** Files or a picture on the clipboard, not read: only that they are. */
  copied?: CopiedThing;
  /** The app in front, by name. */
  frontApp?: string;
  /** That macOS won't let Offlane ask Finder what is selected. What is
   *  selected, when it can be asked, is held (`launcher:held`). */
  finder?: FinderContext;
  /** The screenshot or download made just now, as a row, if Just Now is
   *  on and there is one. Its id names no path. */
  justNow?: LauncherItem;
  /** The second lines of rows that have changed while the panel shows, by
   *  item id: what an inline script said last. A row listed with that id
   *  shows it at once; a later search carries it already. */
  subtitles?: Record<string, string>;
  /** The first-run walkthrough as it is now, after one of the things it
   *  asks to be tried was done. */
  walkthrough?: Walkthrough | null;
}

/** What the page asks main for each time it shows (`launcher:state`). */
export interface LauncherState {
  /** Programs turned on in Settings › Toolkits: their tools are listed. */
  enabledExternal: ExternalToolId[];
  /** The tools that can do their work: only these are listed. It doesn't
   *  change while the app runs. */
  ready: string[];
  /** Why this Mac can't run each of them that it can't now, by tool id:
   *  its row is dimmed, saying so. */
  cantRun: Record<string, CantRun>;
  /** What use has taught the launcher, for ranking (launcher.json). */
  frecency: FrecencyTable;
  affinity: Record<string, FrecencyTable>;
  /** The short names the person gave items, by id. */
  aliases: Record<string, string>;
  /** The links the person saved. */
  quicklinks: QuicklinkSummary[];
  /** How dates and times are written, as macOS is set: "de-DE". */
  locale: string;
  /** How the calculator reads and writes numbers: the Region's way, or
   *  with the decimal sign chosen in Settings › Launcher. */
  numbers: NumberStyle;
  /** The day's exchange rates, which the calculator converts money with;
   *  none until some have been fetched once. They may be days old where
   *  the Mac has been offline: an answer says which day they are of. */
  rates?: Rates;
  /** Whether clipboard history is on: its command and its scope are. */
  clipboardHistory: boolean;
  /** A command's subtitle in place of its usual one, by command id, while
   *  how things stand is worth saying before it is run: Save to Offlane
   *  Folder Now with no folder chosen. Left out when there is none, and a
   *  face that doesn't know it shows the usual subtitle. */
  commandSubtitles?: Record<string, string>;
  /** What is pinned to the empty launcher, and what is never listed. */
  pins: PinState;
  /** What ↵ does on a file found (Settings › Launcher). */
  returnOnFile: LauncherSettings['returnOnFile'];
  /** How long the second ↵ may take, in milliseconds. */
  confirmMs: number;
  /** The sets of ⌃ keys that move the selection (Settings › Launcher). */
  moveKeys: MoveKeys;
  /** What Escape does with something typed (Settings › Launcher; see
   *  escapeDoes in panel.ts). */
  escapeKey: EscapeKey;
  /** How large the panel is drawn (INTERFACE_SCALE in panel.ts). */
  interfaceSize: InterfaceSize;
  /** Whether only the search field shows until something is typed
   *  (showsSlim in panel.ts). */
  slimStart: boolean;
  /** How strictly what is typed is matched: given to rank() with the rest
   *  of what it ranks by. */
  matchStrictness: Strictness;
  /** Which rows are offered for whatever was typed, and in what order
   *  (arrangeFallbacks in fallbacks.ts). */
  noMatchRows: NoMatchRows;
  /** What was searched lately, the newest first, for ↑; memory only. */
  past: string[];
  /** The first-run hints still to show at the end of the empty launcher. */
  hints: HintId[];
  /** The step of the first-run walkthrough to show over the launcher, or
   *  null: it is done, or was skipped. */
  walkthrough: Walkthrough | null;
  /** While Combo Key runs, hotkeys made of its modifiers are shown with ✦
   *  (formatAccelerator in hotkey.ts); null while it doesn't. */
  comboKey: ComboShown | null;
  /** System Settings' panes as this Mac has them, as rows to rank with the
   *  rest: read from the Mac, under its own names. A page that isn't told
   *  lists the hand-written table's (settingItems). */
  settingPanes?: LauncherItem[];
}

/** The launcher's settings, kept in launcher.json (Settings › Launcher). */
export interface LauncherSettings {
  /** Off: no hotkey and no panel. */
  enabled: boolean;
  /** Its hotkey, as accelerator text ("Alt+Space"). */
  hotkey: string;
  /** Whether it asks Finder what is selected, on each show. */
  useFinderSelection: boolean;
  /** Whether its icon is in the menu bar, while it is on. */
  showInMenuBar: boolean;
  /** The display it shows on: the pointer's, the main one, or the front
   *  window's (displayFor in panel.ts). */
  showOn: ShowOn;
  /** How long after hiding it is back at main search with nothing typed,
   *  in seconds: at once, after a while, or never. */
  returnAfter: ReturnAfter;
  /** What Escape does with something typed: clears it first, or closes. */
  escapeKey: EscapeKey;
  /** How large it is drawn. */
  interfaceSize: InterfaceSize;
  /** Slim Start: only the search field shows until something is typed. */
  slimStart: boolean;
  /** How strictly what is typed is matched. */
  matchStrictness: Strictness;
  /** Where a quicklink's site's own icon comes from, if anywhere. Nothing
   *  is asked for over the network until the person chooses a source. */
  faviconSource: FaviconSource;
  /** Which rows are offered for whatever was typed, and in what order. */
  noMatchRows: NoMatchRows;
  /** The input source (keyboard layout) switched to as it opens, by
   *  macOS's id for it; null to leave the keyboard as it is. */
  inputSource: string | null;
  /** Whether a notification says a run has ended, while it is hidden. */
  notifyRuns: boolean;
  /** Whether what is copied is kept, and for how long. */
  clipboardHistory: ClipboardSettings;
  /** The folder whose scripts are commands; null while that is off. */
  scriptsFolder: string | null;
  /** What ↵ does on a file found: opens it, or shows what can be done
   *  with it, as ⇥ does. */
  returnOnFile: 'open' | 'actions';
  /** Where every tool run saves: the save folder, or beside the file it
   *  ran on where it can. */
  saveResults: 'folder' | 'beside';
  /** How long the second ↵ (or ⌘.) may take, in seconds. */
  confirmSeconds: 2 | 5;
  /** Whether a screenshot or download made in the last two minutes is
   *  offered as the launcher shows (Just Now). */
  justNow: boolean;
  /** Screenshot Finder: whether the screenshots and screen recordings on
   *  this Mac are listed and the text in them read, to find them by. Off,
   *  nothing of them is kept. */
  screenshotFinder: boolean;
  /** Offlane's own file index, which the files view searches: whether
   *  the person has asked for it, so that the home folder, and the folders
   *  in `fileIndexFolders`, are listed by name. Until then, and once it is
   *  turned off, nothing of them is kept or read. */
  fileIndex: boolean;
  /** The folders the file index looks in besides the home folder. Chosen
   *  in a dialog, not in a settings change. */
  fileIndexFolders: string[];
  /** Whether Offlane has had Full Disk Access while the file index was
   *  kept: if it is taken away, the files view says some folders aren't
   *  listed. Noted by the core, not in a settings change. */
  fileIndexFullDisk: boolean;
  /** The apps Quit All Apps leaves open, besides Finder. Chosen in the
   *  launcher, not in a settings change. */
  quitAllKeep: ExcludedApp[];
  /** The sets of ⌃ keys that move the selection: ⌃N and ⌃P, ⌃J and ⌃K. */
  moveKeys: MoveKeys;
  /** The calculator's decimal sign: a comma, a point, or whichever the
   *  Mac's Region has. */
  decimalSeparator: DecimalSetting;
  /** Whether Bluetooth is turned off as the Mac goes to sleep, and back on
   *  as it wakes if it was on. */
  bluetoothOffAsleep: boolean;
  /** Window Layouts: the points left between windows laid out side by
   *  side, and between them and the display's edges. */
  windowGap: number;
  screenEdgeGap: number;
  /** Window Layouts: how many columns and rows the window grid cuts a
   *  display into. */
  gridColumns: number;
  gridRows: number;
  /** Whether an app on a disk image as it opens is offered to be copied
   *  to Applications. */
  installFromDiskImages: boolean;
  /** The gauges shown in the menu bar beside Offlane's own icon, in the
   *  order they show in; none as it starts. */
  menuBarGauges: GaugeId[];
  /** Which System Alerts are said: the disk nearly full, the battery low
   *  while unplugged, the CPU busy for a while. All start on. */
  systemAlerts: AlertSettings;
  /** Whether an app is quit as its last window is closed. */
  closeLastWindowQuits: boolean;
  /** The apps that stay open as their last window closes, besides Finder
   *  and those in the menu bar. Chosen with an app picker, not in a
   *  settings change. */
  lastWindowKeep: ExcludedApp[];
  /** Whether Dismiss All Notifications may close the notifications on
   *  screen. */
  dismissNotifications: boolean;
  /** Whether the Activity Board keeps a reading every minute, for the last
   *  day, in memory alone. On as it starts. */
  activityHistory: boolean;
  /** Whether external displays' brightness is read and set over their
   *  cables, from the menu bar's menu and Brighten Display and Dim
   *  Display. */
  externalBrightness: boolean;
  /** Whether Speak to Type listens for its key while the launcher is on. */
  speakToType: boolean;
  /** Its key, as accelerator text; null for the one it starts with
   *  (⌥Space, or ⌥⇧Space while that opens the launcher). */
  speakToTypeKey: string | null;
  /** The microphone it hears, by uid; null for the Mac's default input. */
  speakToTypeMicrophone: string | null;
  /** The speech engine that writes what it hears, by id ("macos",
   *  "whisper-base"); null for the first that can: macOS's, else the
   *  quickest Whisper downloaded. */
  speakToTypeEngine: string | null;
  /** Words and names it is likely to hear, spelled as the person spells
   *  them. */
  speakToTypeVocabulary: string[];
  /** Whether what it typed is kept, to be read and searched again. On as
   *  it starts; turned off, all of it is deleted. */
  speakToTypeHistory: boolean;
  /** Whether a sound is played as it starts and stops listening. On as it
   *  starts. */
  speakToTypeSounds: boolean;
}

/** Whether Offlane opens at login: macOS keeps it, and may want the person to
 *  allow it in System Settings first. */
export type OpenAtLogin = 'on' | 'off' | 'needs-approval';

/** A change to the settings. */
export type LauncherSettingsPatch = Partial<
  Omit<
    LauncherSettings,
    | 'clipboardHistory'
    | 'scriptsFolder'
    | 'quitAllKeep'
    | 'lastWindowKeep'
    | 'fileIndexFolders'
    | 'fileIndexFullDisk'
    | 'moveKeys'
    | 'noMatchRows'
    | 'systemAlerts'
  > & {
    /** Only the alerts named change. */
    systemAlerts: Partial<AlertSettings>;
    /** Only the list named changes: the order, or which are hidden. */
    noMatchRows: Partial<NoMatchRows>;
    /** Only the sets named change. */
    moveKeys: Partial<MoveKeys>;
    openAtLogin: boolean;
    clipboardHistory: Partial<Omit<ClipboardSettings, 'excludedApps'>> & {
      /** With `persist: 'memory'`: the copies kept on disk may be deleted.
       *  Without it they are counted instead (see `confirmDelete`). */
      deleteSaved?: boolean;
    };
  }
>;

/** The settings, and how they stand now, for Settings › Launcher. */
export interface LauncherSettingsState extends LauncherSettings {
  /** Whether macOS gave the launcher its hotkey; false when another app
   *  holds it. True while the launcher is off. */
  hotkeyOk: boolean;
  /** Null where it can't be had: in development. */
  openAtLogin: OpenAtLogin | null;
  /** The aliases and hotkeys given to items. */
  bindings: BindingRow[];
  /** What is pinned, and what is hidden from the launcher. */
  pins: PinRow[];
  /** A hotkey just asked for that couldn't be had: the one before stays. */
  rejected?: string;
  /** Keeping copies in memory only was just asked for while this many are
   *  kept on disk: nothing was changed. Asked again with `deleteSaved`,
   *  they are deleted and it is. */
  confirmDelete?: number;
  /** Why the launcher's encrypted database can't be opened, if it can't,
   *  and what resetting it deletes: all of it, or only clipboard history. */
  databaseProblem?: { message: string; resets: 'all' | 'clipboard' };
  /** What macOS lets it do. */
  permissions: PermissionRow[];
  /** Script commands: how many are listed, and why none can be, if so.
   *  `moveOffered` while the folder the person chose could be moved into
   *  the Offlane folder's (launcher.scripts.moveToFolder). */
  scripts: { count: number; problem?: string; moveOffered?: boolean };
  /** Screenshot Finder: how many captures it lists, and how far reading
   *  the text in the pictures has got. All zero while it is off. */
  screenshots: {
    pictures: number;
    recordings: number;
    /** Pictures whose text is still to be read. */
    waiting: number;
    /** Pictures that couldn't be read. */
    failed: number;
  };
  /** The file index: whether it is looking or up to date, how many files
   *  it lists and the space it takes. Nothing listed while it is off. */
  fileIndexStatus: FileIndexStatus;
  /** Every row there is to offer for whatever was typed, in the order
   *  kept, each with whether it is listed. */
  noMatchChoices: NoMatchChoice[];
  /** The input sources turned on in System Settings, to choose from; none
   *  where this Mac can't say, and then none can be chosen. */
  inputSources: InputSource[];
  /** What turning Bluetooth off during sleep needs that macOS hasn't
   *  given, and why it can't work on this Mac, if it can't. */
  bluetoothAsleep: BluetoothSleepStatus;
  /** The gauges this Mac can show: none where its native part isn't
   *  loaded, and the battery only on a Mac with one. */
  gaugesAvailable: GaugeId[];
  /** What quitting an app as its last window closes needs that macOS
   *  hasn't given, and why it can't work here, if it can't. */
  lastWindowQuits: SwitchStatus;
  /** The same for Dismiss All Notifications, which also says when this
   *  macOS lays notifications out in a way it doesn't know. */
  notificationDismissal: SwitchStatus;
  /** Why External Display Brightness can't work on this Mac, if it
   *  can't. */
  displayBrightness: BrightnessStatus;
  /** The key Speak to Type listens for, what macOS hasn't allowed it yet,
   *  and why it can't listen, if it can't. */
  speakToTypeStatus: SpeakToTypeStatus;
}

/** Channels for Settings › Launcher, sent by the main window only. */
export const LAUNCHER_SETTINGS_IPC = {
  get: 'launcher-settings:get',
  set: 'launcher-settings:set',
  startRecording: 'launcher-settings:start-recording',
  stopRecording: 'launcher-settings:stop-recording',
  resetLearning: 'launcher-settings:reset-learning',
  removeBinding: 'launcher-settings:remove-binding',
  openLoginItems: 'launcher-settings:open-login-items',
  resetDatabase: 'launcher-settings:reset-database',
  addExcludedApp: 'launcher-settings:add-excluded-app',
  removeExcludedApp: 'launcher-settings:remove-excluded-app',
  requestPermission: 'launcher-settings:request-permission',
  openScriptsFolder: 'launcher-settings:open-scripts-folder',
  chooseScriptsFolder: 'launcher-settings:choose-scripts-folder',
  turnOffScripts: 'launcher-settings:turn-off-scripts',
  removePin: 'launcher-settings:remove-pin',
} as const;

/** What the main window's preload exposes as `window.launcherSettings`. */
export interface LauncherSettingsApi {
  get(): Promise<LauncherSettingsState>;
  /** Changes settings; a new hotkey is tried at once (see `rejected`). */
  set(patch: LauncherSettingsPatch): Promise<LauncherSettingsState>;
  /** While a new hotkey is being pressed, the current one doesn't fire. */
  startRecording(): Promise<void>;
  stopRecording(): Promise<void>;
  /** Deletes an item's alias and hotkey. */
  removeBinding(itemId: string): Promise<LauncherSettingsState>;
  /** Shows System Settings › Login Items. */
  openLoginItems(): Promise<void>;
  /** Forgets frecency, affinity and Calculator History; settings stay. */
  resetLearning(): Promise<void>;
  /** Deletes what in the launcher's database can't be read, and starts it
   *  afresh: all of it, with its key, or only clipboard history. */
  resetDatabase(): Promise<LauncherSettingsState>;
  /** Has the person choose an app clipboard history is to leave alone. */
  addExcludedApp(): Promise<LauncherSettingsState>;
  removeExcludedApp(bundleId: string): Promise<LauncherSettingsState>;
  /** Asks macOS for one, or shows where it can be changed. */
  requestPermission(name: Permission): Promise<void>;
  /** Shows the scripts folder in Finder: Offlane's own, made now, if there
   *  is none yet, which turns script commands on. */
  openScriptsFolder(): Promise<LauncherSettingsState>;
  /** Has the person choose the scripts folder. */
  chooseScriptsFolder(): Promise<LauncherSettingsState>;
  /** Turns script commands off, forgetting which were approved. */
  turnOffScripts(): Promise<LauncherSettingsState>;
  /** Unpins one, or brings one hidden back to the launcher. */
  removePin(id: string): Promise<LauncherSettingsState>;
}

/** main → main window: open a page (a tool, History, Settings…). */
export const APP_OPEN = 'app:open';

/**
 * What main sends the main window with APP_OPEN: the route to open, such as
 * "/trim-video" (in a new tab), "/history" or "/settings" (its modal). Main
 * builds it from a checked item, never from the launcher page's text.
 */
export interface OpenRequest {
  path: string;
  /** Open it in a tab behind the current one (⌘↵ in the launcher). */
  background?: boolean;
  /** Files to open it with, as if added there. The page never learns their
   *  paths. */
  items?: SavedFile[];
  /** The option values to open it with, as main worked them out for the
   *  files (a choice offered for them). */
  values?: Record<string, SettingValue>;
  /** A link to open it with, as if pasted there. */
  link?: string;
  /** Start at once with what it was opened with: look the link up. The
   *  page does so once, when it first shows. */
  start?: true;
  /** The app it was opened from, which it offers to go back to once it
   *  has run: by name, or "" where that isn't known. */
  from?: string;
  /** A recording to play from a moment, found by Search Recordings: one of
   *  the Recordings Library's, by its id, or a transcribed file's run in
   *  History, by the run's id. */
  moment?: SaidMoment;
}
