// The launcher's shared types, used by the main process and the launcher page.
// No Electron, Node or React imports, since both sides load this.
import type { ExternalToolId } from '../externalTools';
import type { FileKind } from '../fileKinds';
import type { SavedFile } from '../types';
import type { FinderContext } from './finder';
import type { FrecencyTable } from './frecency';

/** Where an item came from. */
export type Source =
  | 'tool'
  | 'command'
  | 'app'
  | 'file'
  | 'output'
  | 'setting'
  | 'fallback'
  | 'context';

/** What can be done to an item: a tool opens (now, or in a background
 *  tab), a command runs, an app opens, shows in Finder or has its path
 *  copied, a file those and more, and any but a file can have its ranking
 *  reset. Main runs each by id, and
 *  refuses one the item doesn't have. */
export type ActionId =
  | 'open'
  | 'open-background'
  | 'run'
  | 'reveal'
  | 'copy-path'
  | 'copy-name'
  | 'quick-look'
  | 'open-in-tool'
  | 'trash'
  | 'reset-ranking';

/** One action as the ⌘K panel lists it (`launcher:actions`). */
export interface ActionDescriptor {
  id: ActionId;
  title: string;
  /** Its key in the launcher: "↵", "⌘↵". */
  shortcut?: string;
  /** Shown in red, and asked for twice. */
  destructive?: boolean;
  /** For actions that open a tool: which. */
  toolId?: string;
}

/** One row in the results. */
export interface LauncherItem {
  /** Stable across launches: `${source}:${key}`, e.g. "tool:video-to-gif". */
  id: string;
  source: Source;
  title: string;
  /** A second line: the tool's group, an app's folder… */
  subtitle?: string;
  keywords?: string[];
  /** For files: which tools can take it. */
  kind?: FileKind;
  /** For files: it is a folder (and has no kind). */
  folder?: boolean;
  /** An icon main makes and caches (an app's), asked for by key with
   *  `launcher:icons` once its row shows. */
  icon?: { type: 'cached'; key: string };
  /** What can be done to it, the first being what ↵ does. */
  actions: ActionId[];
}

/** The page asks main to do something to an item (`launcher:run`). */
export interface RunRequest {
  itemId: string;
  action: ActionId;
  /** What was typed when it ran. */
  query: string;
  /** For open-in-tool: which. */
  toolId?: string;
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
}

/** Main's answer: its apps, scored as rank() and suggest() score. */
export interface SearchResponse {
  requestId: number;
  items: ScoredItem[];
  /** Files Offlane made lately, in order: when only they are searched, or
   *  nothing is typed. */
  outputs?: LauncherItem[];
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
}

/** Main's answer to a run request. */
export interface RunResult {
  kind: 'done';
  /** Whether the panel was hidden for it. */
  hide: boolean;
  /** Not done yet: a destructive action, to be asked for again at once. */
  confirm?: boolean;
  /** A short note of what happened, e.g. "Paused 2 downloads". */
  toast?: string;
}

/** Channel names for the launcher's IPC. */
export const LAUNCHER_IPC = {
  actions: 'launcher:actions',
  cancel: 'launcher:cancel',
  context: 'launcher:context',
  hide: 'launcher:hide',
  icons: 'launcher:icons',
  painted: 'launcher:painted',
  ready: 'launcher:ready',
  results: 'launcher:results',
  run: 'launcher:run',
  search: 'launcher:search',
  shown: 'launcher:shown',
  state: 'launcher:state',
  willHide: 'launcher:will-hide',
} as const;

/** What main noticed as the panel showed (`launcher:context`), sent after
 *  `launcher:shown`, each part as it is known. */
export interface LauncherContext {
  /** The site of a web link on the clipboard. The link stays in main. */
  clipboardHost?: string;
  /** What is selected in Finder, if that is asked. The files stay in main. */
  finder?: FinderContext;
}

/** What the page asks main for each time it shows (`launcher:state`). */
export interface LauncherState {
  /** Programs turned on in Settings › Toolkits: their tools are listed. */
  enabledExternal: ExternalToolId[];
  /** What use has taught the launcher, for ranking (launcher.json). */
  frecency: FrecencyTable;
  affinity: Record<string, FrecencyTable>;
}

/** The launcher's settings, kept in launcher.json (Settings › Launcher). */
export interface LauncherSettings {
  /** Off: no hotkey and no panel. */
  enabled: boolean;
  /** Its hotkey, as accelerator text ("Alt+Space"). */
  hotkey: string;
  /** Whether it asks Finder what is selected, on each show. */
  useFinderSelection: boolean;
}

/** The settings, and how they stand now, for Settings › Launcher. */
export interface LauncherSettingsState extends LauncherSettings {
  /** Whether macOS gave the launcher its hotkey; false when another app
   *  holds it. True while the launcher is off. */
  hotkeyOk: boolean;
  /** A hotkey just asked for that couldn't be had: the one before stays. */
  rejected?: string;
}

/** Channels for Settings › Launcher, sent by the main window only. */
export const LAUNCHER_SETTINGS_IPC = {
  get: 'launcher-settings:get',
  set: 'launcher-settings:set',
  startRecording: 'launcher-settings:start-recording',
  stopRecording: 'launcher-settings:stop-recording',
  resetLearning: 'launcher-settings:reset-learning',
} as const;

/** What the main window's preload exposes as `window.launcherSettings`. */
export interface LauncherSettingsApi {
  get(): Promise<LauncherSettingsState>;
  /** Changes settings; a new hotkey is tried at once (see `rejected`). */
  set(patch: Partial<LauncherSettings>): Promise<LauncherSettingsState>;
  /** While a new hotkey is being pressed, the current one doesn't fire. */
  startRecording(): Promise<void>;
  stopRecording(): Promise<void>;
  /** Forgets frecency and affinity; settings stay. */
  resetLearning(): Promise<void>;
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
  /** A link to open it with, as if pasted there. */
  link?: string;
}
