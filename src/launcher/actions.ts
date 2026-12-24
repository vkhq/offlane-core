// What each of the launcher's actions means. Nothing here touches the
// screen: what the panel, the clipboard, Finder or the main window are to do
// is listed as effects (../../../shared/launcher/effects.ts), which the
// screen carries out in order. No Electron import.
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';

import {
  actionTitle,
  type CheckedItem,
  type CheckedRun,
  checkItemId,
  checkRunRequest,
  type CommandId,
  describeActions,
  calcRow,
  COLOUR_ACTIONS,
  ITEM_ACTIONS,
  type KnownIds,
  mayDeepLink,
  mayHaveHotkey,
  APP_COMMANDS,
  orderActions,
  secondaryOf,
} from '../../shared/launcher/commands';
import {
  type CommonFolder,
  commonFolderOf,
} from '../../shared/launcher/commonFolders';
import { runIdOf } from '../../shared/launcher/finished';
import {
  DEEP_LINK_KINDS,
  deepLinkFor,
  parseDeepLink,
} from '../../shared/launcher/deepLink';
import type { ExternalToolId } from '../../shared/externalTools';
import type { FileKind } from '../../shared/fileKinds';
import { colourOfAnswer } from '../../shared/launcher/calc/answer';
import {
  type ColourFormat,
  readColour,
  writeColour,
} from '../../shared/launcher/calc/colour';
import type { NumberStyle } from '../../shared/launcher/calc/numbers';
import {
  CALC_ANSWER_ID,
  type CalcAnswer,
  calcItemId,
  checkAnswer,
} from '../../shared/launcher/calc/types';
import { Confirm } from '../../shared/launcher/confirm';
import {
  type AppIdentity,
  appOffers,
  isRunningAppAction,
} from '../../shared/launcher/appActions';
import { formatAccelerator } from '../../shared/launcher/hotkey';
import { fallbackUrl } from '../../shared/launcher/fallbacks';
import { scriptFallbackIdOf } from '../../shared/launcher/scripts';
import { quicklinkIdOf } from '../../shared/launcher/quicklinks';
import {
  AUTOMATION_REFUSED_ID,
  isSystemCommand,
} from '../../shared/launcher/systemCommands';
import { isWindowCommand, isWindowMore } from '../../shared/windows/commands';
import {
  isSettingId,
  settingItems,
  settingUrl,
} from '../../shared/launcher/settingsPanes';
import { settingOptionUrl } from '../../shared/launcher/settingsOptions';
import { FINDER_REFUSED_ID } from '../../shared/launcher/finder';
import { ACCOUNT_PAGE, accountAllows } from './features/account';
import type { OfflaneFolderCommands } from './features/offlaneFolder';
import { isFolderCommand } from '../../shared/folder/launcherCommands';
import {
  checkHoldItems,
  commonKind,
  displayName,
  type HeldFacts,
  heldAdjusts,
  type HeldFileAction,
  heldRefused,
  type HeldRow,
  type HeldState,
  kindOf,
  SEE_WHY,
} from '../../shared/launcher/held';
import {
  readyToolIds,
  type ToolInfo,
  toolsForKinds,
} from '../../shared/launcher/fileTools';
import type {
  ActionDescriptor,
  OpenRequest,
  RunResult,
} from '../../shared/launcher/types';
import {
  namedFacts,
  type QuickAction,
  quickActions,
} from '../../shared/launcher/heldRows';
import type { Launch, Values } from '../../shared/launcher/launch';
import type { CantRun } from '../../shared/launcher/cantRun';
import { textToCopy, TOO_MUCH_TO_COPY } from '../../shared/launcher/quickJobs';
import { MAX_TEXT_BYTES, type OutputText } from '../../shared/textResult';
import { FRECENCY_HALF_LIFE, valueAt } from '../../shared/launcher/frecency';
import type { Options } from '../../shared/tools';
import type { JobStatus, SavedFile } from '../../shared/types';
import type { ToolReadiness } from '../../shared/launcher/fileTools';
import type { DownloadManager } from '../downloads/manager';
import { readOutputText } from '../tools/outputs';
import type { ExternalTools } from '../engine/external';
import type { SessionStore } from '../storage/sessions';
import type { CopiedLink } from './copiedLink';
import type { AppControl } from './features/appControl';
import type { AppRemover } from './features/appRemover';
import type { ItemBindings } from './features/bindings';
import { PIN_ACTIONS, type Pins } from './features/pins';
import type { Hints } from './features/hints';
import type { WalkthroughFeature } from './features/walkthrough';
import type { RecentFiles } from './providers/recent';
import type { SettingsOptions } from './providers/settingsOptions';
import { actionItemId, actionOf } from '../../shared/launcher/actionHotkeys';
import { actionKeyOf } from '../../shared/launcher/pins';
import { SAVE_FOLDER_NAME, type SavePlace } from '../tools/outputFolder';
import type { ClipboardView } from './features/clipboard/view';
import type { QuickRuns } from './features/quickrun';
import type { Quicklinks } from './features/quicklinks';
import type { ScriptCommands } from './features/scripts';
import type { Backups } from './features/backup';
import type { Snippets } from './features/snippets';
import type { PadRows } from '../pad/rows';
import type { Characters } from './features/characters';
import type { ScreenshotFinder } from './features/screenshotFinder';
import type { DisplayKeeper } from './features/displayKeeper';
import type { MenuSearch } from './features/menuSearch';
import type { IdleCloser } from './features/idleCloser';
import type { WorkSessions } from './features/workSessions';
import type { ProjectRows } from './features/projects';
import type { ShelfFeature } from './features/shelf';
import type { EdgeTray } from './features/edgeTray';
import type { Sound } from './features/sound';
import type { WindowList } from './features/windowList';
import type { TravelTime } from './features/travel';
import type { DismissNotifications } from './features/dismissNotifications';
import type { DisplayBrightness } from './features/brightness';
import type { Translate } from './features/translate';
import type { PasteInOrder } from './features/clipboard/inOrder';
import type { ReshapeText } from './features/clipboard/reshape';
import type { RecipeRows } from './features/recipes';
import type { SystemCommands } from './features/system';
import type { WindowLayouts } from './features/windowLayouts';
import type { ColourSampler } from './features/colourSampler';
import type { WipeDownLock } from './features/wipeLock';
import type { PermissionCheck } from './features/permissionCheck';
import type { ScreenText } from './features/screenText';
import type { CaptureCommands } from '../capture/launcher';
import type { RecordCommands } from '../capture/recordLauncher';
import type { SearchRecordings } from './features/searchRecordings';
import type { SaidMoment } from '../../shared/recordings/said';
import { leftNote, RESULT_GONE, type Trashed } from '../../shared/results';
import type { QrCodes } from './features/qrCode';
import type { ReadAloud } from './features/readAloud';
import type { QuickAddView } from './features/quickAdd';
import type { AgendaRows } from './features/agenda';
import type { TodayRows } from './features/today';
import type { Timers } from './features/timers';
import type { PhraseRows } from './system/phrases';
import type { ProcessLists } from './system/processLists';
import type { FileContents } from './providers/fileContents';
import type { FileSearch, FoundFile } from './providers/files';
import { lookedKinds } from './facts';
import { type Held, pathsToHold } from './held';
import { runHeldRow } from './heldRun';
import {
  type FinderSelection,
  kindsOf,
  selectionForTool,
} from './providers/finder';
import type { Outputs } from './providers/outputs';
import type { AppSearch } from './search';
import type { LauncherStore } from './store';
import type { Views } from './views';
import type { Effects } from './effects';

/** The tools main knows, from their folders: the same manifests the page
 *  lists. Passed in, as only the app's bundler can read the folders. */
export interface ToolCatalog {
  /** Every tool's id. */
  ids: ReadonlySet<string>;
  /** Each tool's name, by id. */
  names: ReadonlyMap<string, string>;
  /** The tools that take files, by id. */
  accepts: ReadonlyMap<string, ToolInfo>;
  /** What each tool needs to be ready. */
  readiness: readonly ToolReadiness[];
  /** Each tool's launch.ts, by id, read when first wanted. */
  launches: () => ReadonlyMap<string, Launch>;
}

/** What running an item needs from the rest of main. */
export interface ActionDeps {
  /** Where what the screen is to do is listed. */
  fx: Effects;
  /** Whether the panel shows now. */
  visible: () => boolean;
  /** The tools there are. */
  catalog: ToolCatalog;
  /** The app's version, for About Launcher. */
  version: string;
  /** How the calculator writes numbers now; with a decimal point where it
   *  isn't said. */
  numbers?: () => NumberStyle;
  /** Moves a file to the Trash. */
  trash: (file: string) => Promise<void>;
  /** Moves a file Offlane saved to the Trash, only while it is as it was
   *  saved, and says what became of it. */
  trashSaved: (file: string) => Promise<Trashed>;
  /** Downloads, for Pause and Resume All Downloads. */
  manager: DownloadManager;
  /** The folder downloads and tools save to, for Show Download Folder. */
  getSaveFolder: () => string;
  /** The Offlane folder's commands, where the core has the folder. */
  folderCommands?: OfflaneFolderCommands;
  /** Whether a folder is one Offlane deletes files from by itself (its
   *  captures): what is run on a file there saves in the save folder
   *  whichever way is chosen. */
  cleared?: (dir: string) => boolean;
  /** What the launcher remembers: each run is recorded there. */
  store: LauncherStore;
  /** The apps main handed the page this show: only those can be run. */
  apps: AppSearch;
  /** And the files, and those Offlane made lately. */
  files: FileSearch;
  outputs: Outputs;
  /** And the web link on the clipboard, if any. */
  copiedLink: CopiedLink;
  /** The views open in the panel. */
  views: Views;
  /** The links the person saved. */
  quicklinks: Quicklinks;
  /** The commands for the Mac itself. */
  system: SystemCommands;
  /** Screen Colour Sampler and Recent Colours. Without it no colour is
   *  picked here. */
  colours?: Pick<ColourSampler, 'pick' | 'view' | 'has' | 'entry'>;
  /** Window Layouts, with the person's own layouts and commands. Without
   *  it no window is moved here. */
  windows?: Pick<
    WindowLayouts,
    'run' | 'runMore' | 'runItem' | 'has' | 'titleOf'
  >;
  /** Whether sign-in is on in this run: the Offlane Account command runs
   *  only while it is. */
  accounts?: () => boolean;
  /** The aliases and hotkeys given to items. */
  bindings: ItemBindings;
  /** The timers running. */
  timers: Timers;
  /** Clipboard history, and the copies it handed the page this show. */
  clipboard: ClipboardView;
  /** Search File Contents, and its pages. */
  contents: Pick<FileContents, 'open' | 'more'>;
  /** Pastes what was copied as its text alone, into the app in front. */
  pastePlain: () => Promise<RunResult>;
  /** Paste in Order: its commands. Without it they aren't offered. */
  inOrder?: Pick<PasteInOrder, 'next' | 'collect' | 'stop'>;
  /** Reshape Text: its view's rows, and its command. */
  reshape?: Pick<ReshapeText, 'has' | 'run' | 'actions' | 'openSelected'>;
  /** The recipes kept, as items. Without it, none is offered. */
  recipes?: Pick<RecipeRows, 'has' | 'titleOf' | 'run' | 'runFiles'>;
  /** Search Recordings: what was said in recordings. */
  searchRecordings?: Pick<SearchRecordings, 'open' | 'has' | 'actions' | 'run'>;
  /** The person's snippets, and those handed the page this show. */
  snippets: Snippets;
  /** Pad's pages found by main search this show. */
  pad?: Pick<PadRows, 'has' | 'run'>;
  backups: Pick<
    Backups,
    | 'exportSnippets'
    | 'exportForm'
    | 'importFile'
    | 'restoreView'
    | 'automaticForm'
  >;
  /** The person's scripts, and those handed the page this show. */
  scripts: ScriptCommands;
  /** Translate's view, its rows out now, and the pairs saved. Without it
   *  nothing is translated here. */
  translate?: Translate;
  /** Character Finder's grid and its cells out now. Without it no
   *  character is found here. */
  characters?: Characters;
  /** Screenshot Finder's grid and its cells out now. Without it no
   *  screenshot is found here. */
  screenshots?: ScreenshotFinder;
  /** Keeps the displays arranged as saved. Without it no arrangement is
   *  saved here. */
  displays?: Pick<DisplayKeeper, 'save' | 'forget'>;
  /** Menu Search's lists and their rows out now. Without it no app's
   *  menus are searched here. */
  menuSearch?: MenuSearch;
  /** Quits the apps chosen once they are left unused. Without it none is
   *  chosen here. */
  idleCloser?: Pick<IdleCloser, 'form'>;
  /** Work Sessions: starting one, its breaks and its end, its lists and
   *  its history. Without it none is started here. */
  workSessions?: Pick<
    WorkSessions,
    'form' | 'view' | 'pause' | 'resume' | 'end' | 'listForm' | 'clearHistory'
  >;
  /** Projects: their rows, opening and closing them, and their form.
   *  Without it none is offered. */
  projects?: Pick<
    ProjectRows,
    'has' | 'titleOf' | 'run' | 'newForm' | 'saveForm' | 'closeOpen' | 'view'
  >;
  /** Shelve Everything and Restore. Without it nothing is shelved here. */
  shelf?: Pick<ShelfFeature, 'shelve' | 'restore' | 'view' | 'forget'>;
  /** The Top-Edge Tray's view and its rows, which are files. Without it
   *  the tray isn't shown here. */
  edgeTray?: Pick<EdgeTray, 'view' | 'clearCommand' | 'has' | 'lookup'>;
  /** Sound outputs and microphones. Without it none is changed here. */
  sound?: Pick<Sound, 'next' | 'form' | 'toggle' | 'unmute'>;
  /** Window List's lists and their rows out now. Without it no window is
   *  listed here. */
  windowList?: WindowList;
  /** Travel time, for a journey typed. Without it none is offered here. */
  travel?: TravelTime;
  /** The rows offered for a phrase that names one of the Mac's commands,
   *  handed out this show. Without it none is offered here. */
  phrases?: Pick<PhraseRows, 'has' | 'run' | 'actions'>;
  /** Copy Text from Screen, and what it found. Without it the screen
   *  isn't read here. */
  screenText?: Pick<ScreenText, 'start' | 'has' | 'actions' | 'run'>;
  /** Capture Area, Window, Screen and Last Area Again. */
  captureCommands?: Pick<CaptureCommands, 'run'>;
  /** Record Area, Window and Screen, Pause or Resume and Stop Recording. */
  recordCommands?: Pick<RecordCommands, 'run'>;
  /** Show as QR Code and Make Wi-Fi QR Code, and the code shown. Without
   *  it no code is made here. */
  qrCodes?: Pick<
    QrCodes,
    'start' | 'wifi' | 'show' | 'has' | 'actions' | 'run'
  >;
  /** Quick Add's view and its rows out now. Without it nothing is added
   *  here. */
  quickAdd?: Pick<QuickAddView, 'open' | 'has' | 'actions' | 'run'>;
  /** The Agenda's view and rows. Without it no event is listed here. */
  agenda?: Pick<AgendaRows, 'open' | 'has' | 'actions' | 'run'>;
  /** Today's view; its rows are run through `agenda`. */
  today?: Pick<TodayRows, 'open'>;
  /** Read Aloud, and its pause, stop and speed. Without it nothing is
   *  read aloud here. */
  readAloud?: Pick<ReadAloud, 'start' | 'pauseOrResume' | 'stop' | 'speed'>;
  /** The lists that name the Mac's processes (Ports, Top), whose rows are
   *  handed out this show. Without it none is offered here. */
  processes?: Pick<ProcessLists, 'has' | 'run' | 'actions'>;
  /** Closes the notifications on screen. Without it none is closed here. */
  dismissal?: Pick<DismissNotifications, 'run'>;
  /** Locks the keys while the keyboard is wiped. Without it they aren't
   *  locked here. */
  wipeLock?: Pick<WipeDownLock, 'start'>;
  /** Permission Check and its results, whose rows open its report.
   *  Without it neither is offered here. */
  permissionCheck?: Pick<PermissionCheck, 'start' | 'view' | 'has' | 'lookup'>;
  /** External displays' brightness. Without it none is set here. */
  displayBrightness?: Pick<DisplayBrightness, 'step'>;
  /** Runs tools on files with no window. */
  quickRuns: QuickRuns;
  /** Finder's selection, for the row offered when macOS won't let it be
   *  asked. */
  finder: FinderSelection;
  /** What is held, and the rows offered for it. */
  held: Held;
  /** Has the person choose files, and holds them. */
  chooseFiles: () => Promise<void>;
  /** Programs the person installed (yt-dlp), and whether each is on. */
  externalTools: ExternalTools;
  /** Keeps a file's path for the main window's page, which names it by a
   *  token. */
  sessions: SessionStore;
  /** The tools that can do their work (readyToolIds): the only ones
   *  offered. Any tool still opens by its id. */
  ready: ReadonlySet<string>;
  /** How each tool is offered for held files, by id (its launch.ts), with
   *  its choices of language as this Mac has them. */
  launches: Pick<ReadonlyMap<string, Launch>, 'get'>;
  /** A tool's options, as its back end checks them; none without one. */
  optionsOf: (toolId: string) => Options | undefined;
  /** The toolkit a tool needs that isn't installed, by name, or null:
   *  for a run on the files called `names`, as an engine may need none. */
  missingToolkit?: (toolId: string, names?: readonly string[]) => string | null;
  /** Why this Mac can't run a tool now, or null (cantRun.ts). */
  cantRun?: (toolId: string) => CantRun | null;
  /** The app a page opened now goes back to (handBackName), if any. */
  cameFrom?: () => string | null;
  /** Passes a page of the main window to the app itself, when the screen
   *  this call's effects go to isn't the app's own: true if it took the
   *  page (or dropped it, as the core stops), so no `openPage` effect is
   *  added. Without it, or when it gives false, the screen is asked. */
  pageToApp?: (request: OpenRequest) => boolean;
  /** What is pinned to the top, and what is never listed. */
  pins?: Pins;
  /** Does what an action's hotkey does (actionHotkey.ts). */
  actionHotkey?: (itemId: string) => Promise<RunResult>;
  /** The first-run hints. */
  hints?: Hints;
  /** The first-run walkthrough, told what was tried. */
  walkthrough?: Pick<WalkthroughFeature, 'tried'>;
  /** The file made just now, offered as the panel shows. */
  recent?: RecentFiles;
  /** Hides and quits apps that run, and says which do. Without it no app
   *  is said to run, so none is hidden or quit here. */
  appControl?: AppControl;
  /** Removes an app and what it left. Without it no app is removed. */
  appRemover?: AppRemover;
  /** The options inside System Settings' panes, by id. Without it only
   *  the panes listed by hand are opened here. */
  settingOptions?: Pick<SettingsOptions, 'find'>;
  /** Where one of the folders everyone has is on this Mac, looked at as it
   *  runs; null where it isn't. Without it none is opened. */
  commonFolders?: { pathOf: (folder: CommonFolder) => string | null };
  /** Asks an app that runs to quit, as ⌘Q does: never by force. Whether
   *  macOS took the request. Without it no app is quit here. */
  quitApp?: (pid: number) => boolean;
  /** The clock System Settings is waited for by, to quit; the real one
   *  unless a test passes its own. */
  clock?: { now: () => number; wait: (ms: number) => Promise<void> };
}

/** For each program that can turn tools on, whether it is on now. */
const externalOn: Record<
  ExternalToolId,
  (status: ReturnType<ExternalTools['status']>) => boolean
> = {
  ytdlp: (status) => status.ytdlp.enabled,
};

/** The programs that are on now. */
export function enabledExternal(tools: ExternalTools): ExternalToolId[] {
  const status = tools.status();
  const ids = Object.keys(externalOn) as ExternalToolId[];
  return ids.filter((id) => externalOn[id](status));
}

/** The tools a file can be opened in, as the ⌘K panel lists them. */
function toolsFor(file: FoundFile | undefined, deps: ActionDeps): ToolInfo[] {
  if (!file || file.folder) return [];
  const name = path.basename(file.path);
  return toolsForFiles([kindOf(name)], [name], deps);
}

/** The ready tools that take files of these kinds, all at once; `names`
 *  are the files' names, in the same order, as a tool that reads
 *  documents takes only those it can read. */
export function toolsForFiles(
  kinds: FileKind[],
  names: readonly string[],
  deps: Pick<ActionDeps, 'externalTools' | 'store' | 'ready' | 'catalog'>,
): ToolInfo[] {
  return toolsForKinds(
    kinds,
    [...deps.catalog.accepts.values()].filter(({ id }) => deps.ready.has(id)),
    enabledExternal(deps.externalTools),
    deps.store.kindUse(commonKind(kinds)),
    Date.now(),
    names,
  );
}

/** How much each tool was used for files of a kind, as a number: what
 *  comes first among the rows for held files. */
export function usedFor(
  kind: FileKind,
  deps: Pick<ActionDeps, 'store'>,
  now = Date.now(),
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(deps.store.kindUse(kind)).map(([toolId, entry]) => [
      toolId,
      valueAt(entry, now, FRECENCY_HALF_LIFE),
    ]),
  );
}

/** The apps and files main handed the page this show, and what it offered
 *  for the copied link and Finder's selection. */
const knownTo = (deps: ActionDeps): KnownIds => ({
  has: (id) =>
    deps.apps.has(id) ||
    deps.files.has(id) ||
    deps.outputs.has(id) ||
    deps.copiedLink.lookup(id) !== null ||
    deps.finder.lookup(id) !== null ||
    deps.held.lookup(id) !== null ||
    deps.quickRuns.offers(id) ||
    (deps.hints?.has(id) ?? false) ||
    (deps.recent?.has(id) ?? false) ||
    (deps.edgeTray?.has(id) ?? false) ||
    (deps.permissionCheck?.has(id) ?? false) ||
    (id === AUTOMATION_REFUSED_ID && deps.system.refused()) ||
    deps.store.calcEntry(id) !== undefined ||
    (deps.colours?.has(id) ?? false) ||
    deps.timers.has(id) ||
    deps.clipboard.has(id) ||
    deps.snippets.has(id) ||
    (deps.pad?.has(id) ?? false) ||
    deps.scripts.has(id) ||
    (deps.translate?.has(id) ?? false) ||
    (deps.quickAdd?.has(id) ?? false) ||
    (deps.agenda?.has(id) ?? false) ||
    (deps.characters?.has(id) ?? false) ||
    (deps.screenshots?.has(id) ?? false) ||
    (deps.menuSearch?.has(id) ?? false) ||
    (deps.windows?.has(id) ?? false) ||
    (deps.windowList?.has(id) ?? false) ||
    (deps.travel?.has(id) ?? false) ||
    (deps.phrases?.has(id) ?? false) ||
    (deps.screenText?.has(id) ?? false) ||
    (deps.qrCodes?.has(id) ?? false) ||
    (deps.reshape?.has(id) ?? false) ||
    (deps.processes?.has(id) ?? false) ||
    (deps.recipes?.has(id) ?? false) ||
    (deps.projects?.has(id) ?? false) ||
    (deps.searchRecordings?.has(id) ?? false) ||
    deps.settingOptions?.find(id) !== undefined ||
    deps.quicklinks.get(quicklinkIdOf(id) ?? '') !== undefined,
});

/** The file behind a file's or an output's row. */
const fileOf = (itemId: string, deps: ActionDeps): FoundFile | undefined =>
  deps.files.lookup(itemId) ??
  deps.outputs.lookup(itemId) ??
  deps.recent?.lookup(itemId) ??
  deps.edgeTray?.lookup(itemId) ??
  deps.permissionCheck?.lookup(itemId);

/** The file behind a row of the files found or of Offlane's outputs, by
 *  its id, if main handed it out this show: the rows holdItems holds. */
export const listedFile = (
  itemId: string,
  deps: ActionDeps,
): FoundFile | undefined =>
  itemId.startsWith('file:') || itemId.startsWith('output:')
    ? fileOf(itemId, deps)
    : undefined;

/** Where one of the folders everyone has is, by its row's id, if it is
 *  one and it is on this Mac. */
const commonFolderPath = (
  itemId: string,
  deps: ActionDeps,
): string | undefined => {
  const folder = commonFolderOf(itemId);
  return (folder && deps.commonFolders?.pathOf(folder)) ?? undefined;
};

/**
 * The files dragged out of the panel: a row's, or (by the hold's id) those
 * held. Only what main has handed out this show, and only those still
 * there; none for anything else.
 */
export function filesToDrag(id: unknown, deps: ActionDeps): string[] {
  if (typeof id !== 'string') return [];
  const state = deps.held.state();
  const files =
    state && state.id === id
      ? state.what === 'files'
        ? deps.held.paths()
        : []
      : runIdOf(id) !== null
        ? (deps.quickRuns.rowOf(id)?.outputs ?? [])
        : [
            fileOf(id, deps)?.path ??
              deps.screenshots?.fileOf(id) ??
              commonFolderPath(id, deps) ??
              '',
          ];
  const there = files.filter((file) => file !== '' && existsSync(file));
  // All or none: part of them dropped elsewhere would mislead.
  return there.length === files.length ? there : [];
}

/** The second ↵ Move to Trash needs, and deleting a quicklink: asked for
 *  here, not only by the page. */
const trashConfirm = new Confirm();

/** The tools that are ready, given those with a back end (`connected`). */
export const readyTools = (
  catalog: Pick<ToolCatalog, 'readiness'>,
  connected: Iterable<string>,
): ReadonlySet<string> => new Set(readyToolIds(catalog.readiness, connected));

/** Downloads that are under way, or waiting their turn: what Pause stops. */
const ACTIVE: readonly JobStatus[] = [
  'queued',
  'probing',
  'downloading',
  'processing',
];

/**
 * Runs what the launcher page asked for. The page only ever names an item
 * and an action; checkRunRequest decides whether that is allowed, and main
 * decides what it means. Throws for anything refused.
 */
export async function runItem(
  request: unknown,
  deps: ActionDeps,
  /** Where it came from: a press in the panel, a hotkey or a link. Only
   *  the panel may end a process, so a caller that doesn't say is taken
   *  for one that may not. */
  from: 'panel' | 'hotkey' | 'link' = 'link',
): Promise<RunResult> {
  const run = checkRunRequest(request, deps.catalog.ids, knownTo(deps));
  if (!run) throw new Error('Unknown item or action');
  const { itemId } = run;
  if (!accountAllows(itemId, deps.accounts?.() ?? false)) {
    throw new Error('Unknown item or action');
  }
  if (run.action === 'reset-ranking') {
    deps.store.forget(itemId);
    // The panel stays open, so the list can be seen to change.
    return { kind: 'done', hide: false, toast: 'Ranking reset' };
  }
  if (run.action === 'set-alias') return deps.bindings.aliasForm(itemId);
  if (run.action === 'set-hotkey') {
    // A held row's is its action's, with its choice, for any files.
    return deps.bindings.hotkeyForm(
      run.kind === 'held' ? heldActionItem(itemId, deps) : itemId,
    );
  }
  // The link that runs it from anywhere: only its id goes into it.
  if (run.action === 'copy-deep-link') {
    deps.fx.add({ kind: 'copy', text: deepLinkFor(itemId) });
    // The panel stays, to say so: nothing else shows it was copied.
    return { kind: 'done', hide: false, toast: 'Link copied' };
  }
  // Kept at the top, or never listed; a copy's pin is clipboard history's.
  if (deps.pins && run.kind !== 'clip' && PIN_ACTIONS.includes(run.action)) {
    return deps.pins.run(itemId, run.action);
  }
  // A file's use isn't remembered: files rank by name and date, and their
  // paths are best not kept.
  if (run.kind === 'file') return runFile(run, deps);
  // Nor what is done with held files: they are what they are, whatever was
  // done with them before.
  if (run.kind === 'held') return runHeld(run, deps);
  // Nor a run's: what it made is no one's to learn from.
  if (run.kind === 'run') return runFinished(run, deps);
  // Nor a hint's, which goes once used.
  if (run.kind === 'hint') {
    if (!deps.hints) throw new Error('That isn’t offered');
    return deps.hints.run(run.itemId, run.action);
  }
  // Nor a copied link's or Finder's selection's: they are offered whenever
  // there is one.
  if (run.kind === 'context') {
    if (
      run.itemId === AUTOMATION_REFUSED_ID ||
      run.itemId === FINDER_REFUSED_ID
    ) {
      return openAutomationSettings(deps);
    }
    const link = deps.copiedLink.lookup(run.itemId);
    if (!link) throw new Error('There’s no copied link');
    // Picked for that link alone: it is looked up at once.
    return downloadLink(link, deps);
  }
  // Nor what is done with other text, which says nothing of what it finds.
  if (run.kind === 'fallback') {
    // One of the person's scripts, given what was typed.
    if (scriptFallbackIdOf(run.itemId) !== null) {
      return deps.scripts.runTyped(run.itemId, run.query);
    }
    const url = fallbackUrl(run.itemId, run.query);
    if (!url) throw new Error('Type something first');
    deps.fx.add({ kind: 'hide' }, { kind: 'open', url });
    return { kind: 'done', hide: true };
  }
  // Kept as a calculation instead.
  if (run.kind === 'calc') return copyCalc(run, deps);
  // Its use is remembered once it opens, which may be after a form.
  if (run.kind === 'quicklink') return runQuicklink(run, deps, from);
  // A timer's length says nothing of what is used.
  if (run.kind === 'new-timer') return deps.timers.startTyped(run.query);
  if (run.kind === 'timer') return deps.timers.cancelItem(run.itemId);
  if (run.kind === 'library') return deps.quicklinks.add(run.itemId);
  // Nor a copy's: its id says nothing, and what it holds is kept apart.
  if (run.kind === 'clip') return deps.clipboard.run(run);
  // A snippet's use is learnt by its id alone, once it is inserted.
  if (run.kind === 'snippet') return deps.snippets.run(run);
  // A page's use is learnt by its id alone, once it is opened or copied.
  if (run.kind === 'pad') {
    if (!deps.pad) throw new Error('That isn’t offered');
    return deps.pad.run(run);
  }
  // A script's use is learnt once it has started.
  if (run.kind === 'script') return deps.scripts.run(run);
  // What is added is no one's to learn from.
  if (run.kind === 'quick-add') {
    if (!deps.quickAdd) throw new Error('That isn’t offered');
    return deps.quickAdd.run(run);
  }
  // Nor is what is done to the person's events.
  if (run.kind === 'agenda') {
    if (!deps.agenda) throw new Error('That isn’t offered');
    return deps.agenda.run(run);
  }
  // What is translated is no one's to learn from; a saved pair's use is
  // learnt once its view has opened.
  if (run.kind === 'translation' || run.kind === 'translate-pair') {
    if (!deps.translate) throw new Error('That isn’t offered');
    return run.kind === 'translation'
      ? deps.translate.run(run)
      : deps.translate.runPair(run);
  }
  // A character's use is kept by Character Finder itself, as used lately.
  if (run.kind === 'character') {
    if (!deps.characters) throw new Error('That isn’t offered');
    return deps.characters.run(run);
  }
  // A layout's or window command's use is learnt once it has moved a
  // window.
  if (run.kind === 'window-layout') {
    if (!deps.windows) throw new Error('That isn’t offered');
    return deps.windows.runItem(run);
  }
  // Nor a screenshot's: which were opened is best not kept.
  if (run.kind === 'capture') {
    if (!deps.screenshots) throw new Error('That isn’t offered');
    return deps.screenshots.run(run);
  }
  // Nor hiding or quitting an app, asking what it is or removing it: none
  // of that is using it.
  if (run.kind === 'app' && run.action === 'remove-app') {
    return removeApp(run, deps);
  }
  if (
    run.kind === 'app' &&
    (run.action === 'show-info' || isRunningAppAction(run.action))
  ) {
    return controlApp(run, deps);
  }
  // A menu item is the app's: nothing of it is learnt.
  if (run.kind === 'menu') {
    if (!deps.menuSearch) throw new Error('That isn’t offered');
    return deps.menuSearch.run(run);
  }
  // A window is the app's: nothing of it is learnt.
  if (run.kind === 'window') {
    if (!deps.windowList) throw new Error('That isn’t offered');
    return deps.windowList.run(run);
  }
  // Nor a journey: where the person goes is best not kept.
  if (run.kind === 'travel') {
    if (!deps.travel) throw new Error('That isn’t offered');
    return deps.travel.run(run);
  }
  // Nor a phrase's: what was typed is read again, and says nothing of what
  // is used.
  if (run.kind === 'phrase') {
    if (!deps.phrases) throw new Error('That isn’t offered');
    return deps.phrases.run(run, from);
  }
  // Nor what was read off the screen, which may be anything.
  if (run.kind === 'screen-code') {
    if (!deps.screenText) throw new Error('That isn’t offered');
    return deps.screenText.run(run);
  }
  // Nor a code made, which may hold anything, a password too.
  if (run.kind === 'qr-code') {
    if (!deps.qrCodes) throw new Error('That isn’t offered');
    return deps.qrCodes.run(run);
  }
  // Nor what was reshaped: Reshape Text keeps only which were used last.
  if (run.kind === 'reshape') {
    if (!deps.reshape) throw new Error('That isn’t offered');
    return deps.reshape.run(run);
  }
  // Nor a process's: it is in a list for one show, and may be ended.
  if (run.kind === 'process') {
    if (!deps.processes) throw new Error('That isn’t offered');
    return deps.processes.run(run, from);
  }
  // A recipe's use is learnt once it has started, which may be after its
  // form.
  if (run.kind === 'recipe') {
    if (!deps.recipes) throw new Error('That isn’t offered');
    return deps.recipes.run(run);
  }
  // A project's, once it has opened.
  if (run.kind === 'project') return offered(deps.projects).run(run, from);
  // Nor a passage found in a recording: what is searched for is best not
  // kept.
  if (run.kind === 'said') {
    return offered(deps.searchRecordings).run(run);
  }
  // Its use is remembered (frecency) once it has worked: fully for what ↵
  // does, a little less for other actions.
  const weight = run.action === ITEM_ACTIONS[run.kind][0] ? 1 : 0.7;
  const result =
    run.kind === 'tool'
      ? openInMainWindow(`/${run.toolId}`, deps, {
          background: run.action === 'open-background',
        })
      : run.kind === 'app'
        ? await runApp(run, deps)
        : run.kind === 'setting'
          ? await openSetting(run.itemId, deps)
          : run.kind === 'folder'
            ? runFolder(run, deps)
            : await runCommand(run, deps);
  // Not for only being asked, or refused.
  if (result.kind === 'done' && (result.confirm || result.refused)) {
    return result;
  }
  // Only once it has been done: a file that couldn't be opened isn't used.
  await deps.fx.flush();
  deps.store.recordUse(itemId, run.query, weight);
  if (run.kind === 'app') deps.walkthrough?.tried('app');
  return result;
}

/** The file an item stands for, if it stands for one: a file found, or
 *  one Offlane made. */
function pathsOf(
  item: CheckedItem,
  deps: ActionDeps,
): { paths: readonly string[]; kinds?: FileKind[] } {
  const found = item.kind === 'file' ? fileOf(item.itemId, deps) : undefined;
  return found && !found.folder
    ? { paths: [found.path], kinds: [kindOf(path.basename(found.path))] }
    : { paths: [] };
}

/** The item id of the action a held row offers ("action:convert-audio:mp3"),
 *  for its hotkey; throws for a row that isn't a tool's that runs. */
function heldActionItem(itemId: string, deps: ActionDeps): string {
  const row = deps.held.lookup(itemId);
  const key = row && actionKeyOf(row);
  if (!row || !key || row.does !== 'run') {
    throw new Error('That can’t have a hotkey');
  }
  return actionItemId(key);
}

/** What can be run on these files at once (⌘K's quick conversions): each
 *  tool that runs on several, as it is or with its first useful choice. */
function quickFor(
  {
    paths,
    kinds = kindsOf(paths),
  }: { paths: readonly string[]; kinds?: FileKind[] },
  deps: ActionDeps,
): QuickAction[] {
  if (paths.length === 0) return [];
  const tools = toolsForFiles(kinds, namesOf(paths), deps).filter(({ id }) =>
    deps.quickRuns.can(id),
  );
  const facts = paths.map((file, at) =>
    namedFacts(path.basename(file), kinds[at] ?? 'file'),
  );
  return quickActions(
    tools,
    (id) => deps.launches.get(id),
    facts,
    deps.cantRun,
  );
}

/**
 * Runs a tool on files, as ⌘K offered it for them: as it is, or with the
 * choice it named, worked out again here, as the page names only them. The
 * panel stays, to show how it goes.
 */
async function quickRun(
  toolId: string | undefined,
  choice: string | undefined,
  paths: readonly string[],
  deps: ActionDeps,
  kinds = kindsOf(paths),
): Promise<RunResult> {
  const offered = quickFor({ paths, kinds }, deps).some(
    (one) => one.toolId === toolId && one.choice === choice,
  );
  if (!toolId || !offered) throw new Error('That can’t be done to this');
  return startRun({ toolId, choice, paths, kinds }, deps);
}

/** Starts a tool on files, as main worked it out, and learns it for that
 *  kind of file once it has worked. The panel stays, its card taking the
 *  keys. */
function startRun(
  {
    toolId,
    choice,
    paths,
    kinds,
    facts,
    label,
  }: {
    toolId: string;
    choice?: string;
    paths: readonly string[];
    kinds: FileKind[];
    facts?: HeldFacts;
    label?: string;
  },
  deps: ActionDeps,
): RunResult {
  // Learnt only once it has worked: a refused run isn't a use.
  const kind = commonKind(kinds);
  const job = deps.quickRuns.start(
    { toolId, choice, paths, facts, label },
    { worked: () => deps.store.recordKind(kind, toolId, choice) },
  );
  deps.walkthrough?.tried('tool');
  return { kind: 'done', hide: false, job };
}

/** The name of an item that can have an alias or a hotkey, if it is there. */
export function nameOfItem(
  itemId: string,
  {
    apps,
    quicklinks,
    scripts,
    catalog,
    translate,
    windows,
    settingOptions,
    recipes,
    projects,
  }: Pick<
    ActionDeps,
    | 'apps'
    | 'quicklinks'
    | 'scripts'
    | 'catalog'
    | 'translate'
    | 'windows'
    | 'settingOptions'
  > &
    Partial<Pick<ActionDeps, 'recipes' | 'projects'>>,
): string | null {
  const item = checkItemId(itemId, catalog.ids, {
    has: (id) =>
      settingOptions?.find(id) !== undefined ||
      apps.find(id) !== undefined ||
      quicklinks.get(quicklinkIdOf(id) ?? '') !== undefined ||
      scripts.titleOf(id) !== null ||
      (translate?.titleOf(id) ?? null) !== null ||
      (windows?.titleOf(id) ?? null) !== null ||
      (recipes?.has(id) ?? false) ||
      (projects?.has(id) ?? false),
  });
  switch (item?.kind) {
    case 'tool':
      return catalog.names.get(item.toolId) ?? null;
    case 'command':
      return APP_COMMANDS.find(({ id }) => id === item.id)?.title ?? null;
    case 'app':
      return apps.find(itemId)?.name ?? null;
    case 'folder':
      return item.folder.title;
    case 'setting':
      // As the Mac names it, where its panes are read: a pane may be named
      // otherwise on this version of macOS than in the table, or be gone.
      return settingOptions
        ? (settingOptions.find(itemId)?.title ?? null)
        : (settingItems.find(({ id }) => id === itemId)?.title ?? null);
    case 'quicklink':
      return quicklinks.get(item.id)?.name ?? null;
    case 'script':
      return scripts.titleOf(itemId);
    case 'translate-pair':
      return translate?.titleOf(itemId) ?? null;
    case 'window-layout':
      return windows?.titleOf(itemId) ?? null;
    case 'recipe':
      return recipes?.titleOf(itemId) ?? null;
    case 'project':
      return projects?.titleOf(itemId) ?? null;
    // The view's own rows are no item to name.
    case 'translation':
      return null;
    default:
      return actionName(itemId, catalog);
  }
}

/** An action's name, for its hotkey: its choice's ("Convert to MP3"), or
 *  its tool's; null where the tool no longer offers it. */
function actionName(itemId: string, catalog: ToolCatalog): string | null {
  const action = actionOf(itemId);
  if (!action) return null;
  const name = catalog.names.get(action.toolId);
  if (!name || action.choice === undefined) return name ?? null;
  return (
    catalog
      .launches()
      .get(action.toolId)
      ?.choices?.find(({ id }) => id === action.choice)?.title ?? null
  );
}

/**
 * Does what ↵ does to an item, for its hotkey: with no panel. A tool takes
 * the files selected in Finder, if it can and that is turned on. An app's
 * hotkey may be set to show or hide it instead (`how` 'hotkey'); a link to
 * an app only ever opens it.
 */
export async function runHotkey(
  itemId: string,
  deps: ActionDeps,
  how: 'hotkey' | 'link' = 'hotkey',
): Promise<RunResult> {
  if (nameOfItem(itemId, deps) === null) {
    throw new Error('What that hotkey was for isn’t there any more');
  }
  if (!mayHaveHotkey(itemId)) throw new Error('That can’t have a hotkey');
  // Turned off, it runs from nowhere: a hotkey held a moment too long, or
  // a link kept from before.
  if (deps.pins?.isOff(itemId)) throw new Error(TURNED_OFF);
  // An action's: on Finder's selection, with no panel.
  if (actionOf(itemId)) {
    if (!deps.actionHotkey) throw new Error('That can’t be done now');
    return deps.actionHotkey(itemId);
  }
  deps.apps.admit(itemId);
  deps.scripts.admit(itemId);
  const item = checkItemId(itemId, deps.catalog.ids, knownTo(deps));
  if (!item) throw new Error('Unknown item');
  // Only one that is approved runs from a hotkey: there is nowhere to ask.
  if (item.kind === 'script') {
    return deps.scripts.run(
      { ...item, action: 'run-script', query: '' },
      { hotkey: true },
    );
  }
  if (item.kind === 'app' && how === 'hotkey' && deps.appControl) {
    const app = deps.apps.lookup(itemId);
    const mode = deps.bindings.hotkeyMode(itemId);
    // Hidden, or nothing to hide: not a use of it, and nothing to say.
    if (app && mode !== 'open' && deps.appControl.pressed(app, mode)) {
      return { kind: 'done', hide: false };
    }
  }
  if (item.kind === 'tool' && deps.store.getSettings().useFinderSelection) {
    const selected = await selectionForTool(item.toolId, (kinds, names) =>
      toolsForFiles(kinds, names, deps),
    );
    if (selected) {
      const result = await openFilesInTool(selected.tool, selected.paths, deps);
      deps.store.recordUse(itemId, '', 1);
      return result;
    }
  }
  return runItem(
    { itemId, action: ITEM_ACTIONS[item.kind][0], query: '' },
    deps,
    how,
  );
}

/** Said of an item run after it was hidden or disabled. */
export const TURNED_OFF =
  'That is turned off. Settings › Launcher turns it back on.';

/**
 * Runs the item a link names ("offlane://run/<id>"), as its hotkey would:
 * with no panel, and nothing asked. Anything may open a link, so it is
 * read as untrusted: only an item a link can be made to runs, never one
 * that is asked for twice, nor one that was turned off.
 */
export async function runDeepLink(
  link: unknown,
  deps: ActionDeps,
): Promise<RunResult> {
  const itemId = deepLinkItem(link, deps);
  if (itemId === null) throw new Error('That link doesn’t run anything');
  return runHotkey(itemId, deps, 'link');
}

/** The item a link runs, if it names one that is there and may be linked
 *  to; null for any other. */
export function deepLinkItem(
  link: unknown,
  deps: Pick<
    ActionDeps,
    | 'apps'
    | 'quicklinks'
    | 'scripts'
    | 'catalog'
    | 'translate'
    | 'settingOptions'
  > &
    Partial<Pick<ActionDeps, 'recipes' | 'projects'>>,
): string | null {
  const itemId = parseDeepLink(link);
  if (itemId === null || !mayDeepLink(itemId)) return null;
  const item = checkItemId(itemId, deps.catalog.ids, {
    has: (id) =>
      deps.settingOptions?.find(id) !== undefined ||
      deps.apps.find(id) !== undefined ||
      deps.quicklinks.get(quicklinkIdOf(id) ?? '') !== undefined ||
      deps.scripts.titleOf(id) !== null ||
      (deps.translate?.titleOf(id) ?? null) !== null ||
      (deps.recipes?.has(id) ?? false) ||
      (deps.projects?.has(id) ?? false),
  });
  return item && DEEP_LINK_KINDS.includes(item.kind) ? itemId : null;
}

/**
 * Holds the files behind rows main handed the page this show (files found,
 * and Offlane's outputs), named by id, or adds them to what is held. A
 * folder isn't held yet.
 */
export async function holdItems(
  request: unknown,
  deps: ActionDeps,
): Promise<HeldState | null> {
  const { ids, add } = checkHoldItems(request);
  // A run's row holds what it made, as main recorded it.
  const found = () =>
    ids.flatMap((id) => {
      if (runIdOf(id) === null)
        return pathsToHold([id], (one) => fileOf(one, deps));
      const outputs = deps.quickRuns.rowOf(id)?.outputs ?? [];
      if (outputs.length === 0) throw new Error('That can’t be held');
      return outputs;
    });
  const kinds = await lookedKinds(found());
  // Refused if the panel hid meanwhile: nothing is listed any more.
  const paths = found();
  if (add && deps.held.paths().length > 0) deps.held.add(paths, { kinds });
  else deps.held.hold(paths, 'search', { kinds });
  return deps.held.state();
}

/** The names of a run's files, without their folders, for what it needs. */
const namesOf = (paths: readonly string[]) =>
  paths.map((file) => path.basename(file));

/** Does what a quick conversion's card was asked; its arguments, from the
 *  page, are untrusted. */
export async function runJobAction(
  id: unknown,
  action: unknown,
  deps: ActionDeps,
): Promise<{ ask?: string; job?: string }> {
  const {
    action: asked,
    files,
    ask,
    session,
    settings,
  } = deps.quickRuns.act(id, action);
  // Asked again to be sure, as it has run a while.
  if (ask) return { ask };
  // What failed tried again, unless its toolkit is missing: then its page,
  // where that is installed, as Change Settings opens it.
  if (settings) {
    if (
      asked === 'retry' &&
      !deps.missingToolkit?.(settings.toolId, namesOf(settings.paths))
    ) {
      return { job: deps.quickRuns.retry(String(id)) };
    }
    await openRunTool(settings, deps);
    return {};
  }
  if (asked === 'cancel' || asked === 'dismiss') return {};
  // The text it made, read here from what main recorded it made, never
  // named by the page; written before the panel goes, as any copy is.
  if (asked === 'copy') {
    // One at a time, each of at most MAX_TEXT_BYTES, and no more than that
    // in all.
    const texts: OutputText[] = [];
    let length = 0;
    for (const file of files) {
      const text = await readOutputText(file);
      length += text.text.length;
      if (length > MAX_TEXT_BYTES) throw new Error(TOO_MUCH_TO_COPY);
      texts.push(text);
    }
    const copied = textToCopy(texts);
    if (copied === null) throw new Error(TOO_MUCH_TO_COPY);
    deps.fx.add({ kind: 'copy', text: copied }, { kind: 'hide' });
    return {};
  }
  // Its session in History, by the ids main made for it, at the address
  // History itself opens a session at.
  if (session) {
    openInMainWindow(
      `/${session.toolId}?session_id=${encodeURIComponent(session.id)}`,
      deps,
    );
    return {};
  }
  deps.fx.add({ kind: 'hide' });
  const [first] = files;
  if (!first || asked === 'background') return {};
  deps.fx.add(
    asked === 'reveal'
      ? { kind: 'reveal', paths: [first] }
      : { kind: 'open', path: first },
  );
  return {};
}

/**
 * Does what was asked of the row of a run that ended lately: opens, shows
 * or previews what it made (by its place, for one of several), holds it,
 * or puts the row away. Only what main recorded the run made, and only
 * what its row offers.
 */
async function runFinished(
  run: Extract<CheckedRun, { kind: 'run' }>,
  deps: ActionDeps,
): Promise<RunResult> {
  const row = deps.quickRuns.rowOf(run.itemId);
  const item = deps.quickRuns.itemOf(run.itemId);
  // One of several files it made, by its place: opened, as ⌘K lists them.
  const oneOf = run.action === 'open' && run.index !== undefined;
  if (!row || !(item?.actions.includes(run.action) || oneOf)) {
    throw new Error('That isn’t offered any more');
  }
  const file = row.outputs[run.index ?? 0];
  switch (run.action) {
    case 'open':
      if (!file) throw new Error('That isn’t offered any more');
      return hideAndOpen(file, deps);
    case 'reveal':
      return hideAndReveal(row.outputs, deps);
    case 'quick-look':
      if (!file) throw new Error('That isn’t offered any more');
      deps.fx.add({ kind: 'quickLook', path: file });
      return { kind: 'done', hide: false };
    case 'copy-file':
      return copyAndHide(row.outputs, deps);
    case 'hold':
      await holdItems({ ids: [run.itemId] }, deps);
      return { kind: 'done', hide: false };
    case 'dismiss':
      deps.quickRuns.dismiss(run.itemId);
      return { kind: 'done', hide: false };
    case 'try-again': {
      // Its toolkit missing: its page, where that is installed.
      const settings = deps.quickRuns.settingsOf(row.id);
      if (deps.missingToolkit?.(settings.toolId, namesOf(settings.paths))) {
        return openRunTool(settings, deps);
      }
      return { kind: 'done', hide: false, job: deps.quickRuns.retry(row.id) };
    }
    case 'change-settings':
      return openRunTool(deps.quickRuns.settingsOf(row.id), deps);
    case 'repeat': {
      // The files it was run on, held again: what can be done with them is
      // listed, its own choices among it.
      const kinds = await lookedKinds(row.paths);
      deps.held.hold(row.paths, 'search', { kinds });
      return { kind: 'done', hide: false };
    }
    case 'undo': {
      // The panel stays, so the row can be seen to go. What was left, and
      // why, is seen long enough to read, and whole, as ⌘Z's note is.
      const { said, slow, whole } = await deps.quickRuns.undoRow(run.itemId);
      return {
        kind: 'done',
        hide: false,
        toast: said,
        ...(slow && { slow: true }),
        ...(whole && { whole: true }),
      };
    }
    default:
      throw new Error('Not an action for a run');
  }
}

/** Opens a run's tool with the files and the values it ran with, as main
 *  recorded them, to change them and run it again. */
async function openRunTool(
  {
    toolId,
    paths,
    values,
  }: { toolId: string; paths: string[]; values: Values },
  deps: ActionDeps,
): Promise<RunResult> {
  const kinds = kindsOf(paths);
  const tool = toolsForFiles(kinds, namesOf(paths), deps).find(
    ({ id }) => id === toolId,
  );
  if (!tool) throw new Error('That tool doesn’t take these files');
  return openFilesInTool(tool, paths, deps, kinds, { values });
}

/** The ⌘K panel's actions for a run's row: what its row offers, and each
 *  file it made, by name, to open. */
function finishedActions(itemId: string, deps: ActionDeps): ActionDescriptor[] {
  const item = deps.quickRuns.itemOf(itemId);
  const row = deps.quickRuns.rowOf(itemId);
  if (!item || !row) throw new Error('Unknown item');
  const secondary = secondaryOf(item);
  const actions = item.actions.map((id, place): ActionDescriptor => ({
    id,
    title:
      id === 'copy-file' && row.outputs.length > 1
        ? 'Copy Files'
        : actionTitle(id, 'run', itemId),
    group:
      place === 0 || id === secondary
        ? 'main'
        : id === 'quick-look' || id === 'reveal' || id === 'copy-file'
          ? 'file'
          : id === 'undo'
            ? // To the Trash, where it can be put back.
              'file'
            : 'main',
    shortcut:
      place === 0
        ? '↵'
        : id === secondary
          ? '⌘↵'
          : id === 'quick-look'
            ? '⌘Y'
            : id === 'copy-file'
              ? '⌘C'
              : id === 'hold'
                ? '⇥'
                : id === 'repeat'
                  ? '⌘R'
                  : undefined,
  }));
  const files =
    row.outputs.length > 1
      ? row.outputs.map((file, index): ActionDescriptor => ({
          id: 'open',
          title: `Open ${displayName(path.basename(file))}`,
          group: 'file',
          index,
        }))
      : [];
  return orderActions([...actions, ...files]);
}

/** Every action for an item, for the ⌘K panel. Throws for an unknown id. */
export function listActions(
  request: unknown,
  deps: ActionDeps,
): ActionDescriptor[] {
  const itemId =
    request && typeof request === 'object' && 'itemId' in request
      ? request.itemId
      : undefined;
  const item = checkItemId(itemId, deps.catalog.ids, knownTo(deps));
  if (!item || !accountAllows(item.itemId, deps.accounts?.() ?? false)) {
    throw new Error('Unknown item');
  }
  if (item.kind === 'clip') return deps.clipboard.actions(item);
  if (item.kind === 'reshape') {
    if (!deps.reshape) throw new Error('Unknown item');
    return deps.reshape.actions(item);
  }
  if (item.kind === 'translation' || item.kind === 'translate-pair') {
    if (!deps.translate) throw new Error('Unknown item');
    return deps.translate.actions(item);
  }
  if (item.kind === 'quick-add') {
    if (!deps.quickAdd) throw new Error('Unknown item');
    return deps.quickAdd.actions(item);
  }
  if (item.kind === 'agenda') {
    if (!deps.agenda) throw new Error('Unknown item');
    return deps.agenda.actions(item);
  }
  if (item.kind === 'character') {
    if (!deps.characters) throw new Error('Unknown item');
    return deps.characters.actions(item);
  }
  if (item.kind === 'capture') {
    if (!deps.screenshots) throw new Error('Unknown item');
    return deps.screenshots.actions(item);
  }
  if (item.kind === 'menu') {
    if (!deps.menuSearch) throw new Error('Unknown item');
    return deps.menuSearch.actions(item);
  }
  if (item.kind === 'said') {
    if (!deps.searchRecordings) throw new Error('Unknown item');
    return deps.searchRecordings.actions(item);
  }
  if (item.kind === 'window') {
    if (!deps.windowList) throw new Error('Unknown item');
    return deps.windowList.actions(item);
  }
  if (item.kind === 'travel') {
    if (!deps.travel) throw new Error('Unknown item');
    return deps.travel.actions(item);
  }
  if (item.kind === 'screen-code') {
    if (!deps.screenText) throw new Error('Unknown item');
    return deps.screenText.actions(item);
  }
  if (item.kind === 'qr-code') {
    if (!deps.qrCodes) throw new Error('Unknown item');
    return deps.qrCodes.actions(item);
  }
  if (item.kind === 'run') return finishedActions(item.itemId, deps);
  if (item.kind === 'phrase') {
    if (!deps.phrases) throw new Error('Unknown item');
    return deps.phrases.actions(item);
  }
  if (item.kind === 'process') {
    if (!deps.processes) throw new Error('Unknown item');
    return deps.processes.actions(item);
  }
  if (item.kind === 'held') {
    const row = deps.held.lookup(item.itemId);
    // The row itself runs: ↵ does it, and ⌘↵ opens it to adjust first. One
    // refused for the files runs nothing: ↵ only says why, as heldStep has
    // it.
    const refused = !!row && heldRefused(row);
    const actions = describeActions(item).map((action) =>
      action.id === 'do' && refused
        ? { ...action, title: SEE_WHY }
        : action.id === 'do' &&
            row?.does === 'run' &&
            (row.toolId || row.recipe || row.again)
          ? { ...action, title: row.title }
          : action,
    );
    // Opening to adjust is the same as ↵ while ↵ opens; and saving
    // elsewhere is for a row that runs, on files that can be saved beside:
    // a capture's or a recording's results go to the save folder both ways.
    const runs = row?.does === 'run' && !!row.toolId && !row.blocked;
    const elsewhere = runs && !holdsCaptures(deps);
    const keyed = runs && row && actionKeyOf(row) !== null;
    return (
      (
        row && heldAdjusts(row)
          ? actions
          : actions.filter((action) => action.id !== 'adjust')
      )
        .filter(({ id }) => id !== 'save-elsewhere' || elsewhere)
        // A hotkey is for an action that runs, as it is or with its choice.
        .filter(({ id }) => id !== 'set-hotkey' || keyed)
        .map((action) =>
          action.id === 'save-elsewhere'
            ? {
                ...action,
                title:
                  otherPlace(deps) === 'beside'
                    ? 'Run and Save Beside the Original'
                    : `Run and Save in the ${SAVE_FOLDER_NAME}`,
              }
            : action,
        )
        .filter(({ id }) => deps.pins?.offers(item.itemId, id) ?? true)
    );
  }
  const tools =
    item.kind === 'file' ? toolsFor(fileOf(item.itemId, deps), deps) : [];
  if (item.kind === 'calc') {
    // The answer to what is typed is the face's to give; one kept is ours.
    const given =
      item.itemId === CALC_ANSWER_ID && typeof request === 'object'
        ? checkAnswer((request as { calc?: unknown } | null)?.calc)
        : null;
    const answer = given ?? keptAnswer(item.itemId, deps);
    return describeActions(item, [], [], answer).filter(
      ({ id }) => deps.pins?.offers(item.itemId, id) ?? true,
    );
  }
  const actions = describeActions(
    item,
    tools,
    quickFor(pathsOf(item, deps), deps),
  ).filter(({ id }) => deps.pins?.offers(item.itemId, id) ?? true);
  if (item.kind === 'app') {
    // Hiding and quitting are for an app that runs now, and removing for
    // one App Remover may take.
    const app = deps.apps.lookup(item.itemId);
    return actions.filter(({ id }) =>
      id === 'remove-app'
        ? app !== undefined && deps.appRemover?.offers(app) === true
        : !app
          ? !isRunningAppAction(id)
          : deps.appControl
            ? deps.appControl.offers(app, id)
            : appOffers(id, app, { running: false }) && id !== 'show-info',
    );
  }
  if (item.kind !== 'quicklink') return actions;
  // Filling in is for one that takes something.
  const { id } = item;
  const takes = deps.quicklinks
    .summaries()
    .some((link) => link.id === id && link.arguments.length > 0);
  return actions.filter((action) =>
    action.id === 'fill'
      ? takes
      : action.id !== 'show-qr-code' || (!takes && deps.qrCodes !== undefined),
  );
}

/** The panel goes, then a file or folder opens; one that can't be opened
 *  is said, with why. */
function hideAndOpen(file: string, deps: Pick<ActionDeps, 'fx'>): RunResult {
  deps.fx.add({ kind: 'hide' }, { kind: 'open', path: file });
  return { kind: 'done', hide: true };
}

/** The panel goes, then Finder shows these, in front. */
function hideAndReveal(
  paths: readonly string[],
  deps: Pick<ActionDeps, 'fx'>,
): RunResult {
  deps.fx.add({ kind: 'hide' }, { kind: 'reveal', paths: [...paths] });
  return { kind: 'done', hide: true };
}

/** The panel goes, then a web link (or another app's) opens. */
function hideAndOpenUrl(url: string, deps: Pick<ActionDeps, 'fx'>): RunResult {
  deps.fx.add({ kind: 'hide' }, { kind: 'open', url });
  return { kind: 'done', hide: true };
}

/** Text is copied, written before the panel goes, as any copy is. */
function copyText(text: string, deps: Pick<ActionDeps, 'fx'>): RunResult {
  deps.fx.add({ kind: 'copy', text }, { kind: 'hide' });
  return { kind: 'done', hide: true };
}

/**
 * Opens an app, shows it in Finder, or copies its path. The page named it
 * by id only: its path comes from the item cache, which holds just what
 * main itself found and handed out this show.
 */
async function runApp(
  run: Extract<CheckedRun, { kind: 'app' }>,
  deps: ActionDeps,
): Promise<RunResult> {
  const found = deps.apps.lookup(run.itemId);
  if (!found) throw new Error('Unknown app');
  switch (run.action) {
    case 'open':
      return hideAndOpen(found.path, deps);
    case 'reveal':
      return hideAndReveal([found.path], deps);
    case 'copy-path':
      return copyText(found.path, deps);
    default:
      throw new Error('Not an action for an app');
  }
}

/**
 * Hides an app that runs, quits it, or says what it is. As above, the app
 * is the one main found for the id; whether it runs is asked of macOS now,
 * never taken from the page.
 */
async function controlApp(
  run: Extract<CheckedRun, { kind: 'app' }>,
  deps: ActionDeps,
): Promise<RunResult> {
  const found = deps.apps.lookup(run.itemId);
  if (!found) throw new Error('Unknown app');
  if (!deps.appControl) throw new Error('That can’t be done on this Mac');
  if (isRunningAppAction(run.action)) {
    return deps.appControl.run(found, run.action);
  }
  return deps.views.push(await deps.appControl.info(found));
}

/** Opens App Remover's list for an app: as above, the app is the one main
 *  found for the id, never taken from the page. */
async function removeApp(
  run: Extract<CheckedRun, { kind: 'app' }>,
  deps: ActionDeps,
): Promise<RunResult> {
  const found = deps.apps.lookup(run.itemId);
  if (!found) throw new Error('Unknown app');
  if (!deps.appRemover) throw new Error('That can’t be done on this Mac');
  return deps.appRemover.form(found);
}

/**
 * Opens a file, previews it, or does something else to it. As with an app,
 * its path comes from the item cache, never from the page.
 */
async function runFile(
  run: Extract<CheckedRun, { kind: 'file' }>,
  deps: ActionDeps,
): Promise<RunResult> {
  const found = fileOf(run.itemId, deps);
  if (!found) throw new Error('Unknown file');
  switch (run.action) {
    case 'open':
      return hideAndOpen(found.path, deps);
    case 'reveal':
      return hideAndReveal([found.path], deps);
    case 'open-in-tool':
      return openInTool(run.inTool, found, deps);
    case 'quick-run':
      if (found.folder) throw new Error('Not for a folder');
      return quickRun(run.inTool, run.inChoice, [found.path], deps, [
        kindOf(path.basename(found.path)),
      ]);
    case 'quick-look':
      // The panel stays, behind the preview.
      deps.fx.add({ kind: 'quickLook', path: found.path });
      return { kind: 'done', hide: false };
    case 'copy-file':
      return copyAndHide([found.path], deps);
    case 'copy-path':
    case 'copy-name':
      return copyText(
        run.action === 'copy-path' ? found.path : path.basename(found.path),
        deps,
      );
    case 'trash':
      if (!trashConfirm.ask(run.itemId)) {
        return { kind: 'done', hide: false, confirm: true };
      }
      if (deps.outputs.has(run.itemId)) {
        // Listed as Offlane's: another file may have its name since.
        const said = await deps.trashSaved(found.path);
        const note = leftNote(said);
        if (note) {
          return {
            kind: 'done',
            hide: false,
            toast: note,
            slow: true,
            whole: true,
          };
        }
        if (said.moved === 0) {
          deps.outputs.forget(run.itemId);
          throw new Error(RESULT_GONE);
        }
      } else await deps.trash(found.path);
      deps.files.forget(found.path);
      deps.outputs.forget(run.itemId);
      // The panel stays open, so the file can be seen to go.
      return { kind: 'done', hide: false, toast: 'Moved to Trash' };
    default:
      throw new Error('Not an action for a file');
  }
}

/**
 * Opens one of the folders everyone has in Finder, shows it there, or
 * copies its path or name. Its path is worked out here from its id, never
 * taken from the page, and only once it is seen to be on this Mac.
 */
function runFolder(
  run: Extract<CheckedRun, { kind: 'folder' }>,
  deps: ActionDeps,
): RunResult {
  const where = deps.commonFolders?.pathOf(run.folder) ?? null;
  if (where === null) throw new Error('That folder isn’t on this Mac');
  switch (run.action) {
    case 'open':
      // The Trash opens as Finder's Trash: Finder shows its own folder so.
      return hideAndOpen(where, deps);
    case 'reveal':
      return hideAndReveal([where], deps);
    case 'quick-look':
      // The panel stays, behind the preview.
      deps.fx.add({ kind: 'quickLook', path: where });
      return { kind: 'done', hide: false };
    case 'copy-path':
      return copyText(where, deps);
    case 'copy-name':
      return copyText(run.folder.title, deps);
    default:
      throw new Error('Not an action for a folder');
  }
}

/** Copies files, to paste in another app. */
function copyAndHide(
  files: readonly string[],
  deps: Pick<ActionDeps, 'fx'>,
): RunResult {
  // Written before the panel goes, as any copy is.
  deps.fx.add({ kind: 'copy', files: [...files] }, { kind: 'hide' });
  return { kind: 'done', hide: true };
}

/** Looks a link up in Download Video at once. */
const downloadLink = (link: string, deps: ActionDeps) =>
  openInMainWindow('/download-video', deps, { link, start: true });

/** Does what a row offered for a held link does. */
async function runHeldLink(
  row: HeldRow,
  link: string,
  deps: ActionDeps,
): Promise<RunResult> {
  if (row.toolId) return downloadLink(link, deps);
  if (row.file === 'copy-link') return copyText(link, deps);
  if (row.file === 'open-link') return hideAndOpenUrl(link, deps);
  deps.fx.add({ kind: 'hide' });
  return { kind: 'done', hide: true };
}

/** Does what a row offered for held files does (see heldRun.ts), with
 *  what it needs of Electron. */
const runHeld = (
  run: Extract<CheckedRun, { kind: 'held' }>,
  deps: ActionDeps,
): Promise<RunResult> =>
  runHeldRow(run.itemId, run.action, {
    held: deps.held,
    quickRuns: deps.quickRuns,
    finder: deps.finder,
    store: deps.store,
    walkthrough: deps.walkthrough,
    launches: deps.launches,
    toolsFor: (kinds, names) => toolsForFiles(kinds, names, deps),
    openInTool: (tool, paths, kinds, with_) =>
      openFilesInTool(tool, paths, deps, kinds, with_),
    fileAction: (action, paths) => heldFile(action, paths, deps),
    linkAction: (row, link) => runHeldLink(row, link, deps),
    privacy: async () => openPrivacySettings(deps),
    kindsOf: lookedKinds,
    confirm: runConfirm,
    sizeOf: async (paths) =>
      (
        await Promise.all(
          paths.map((file) =>
            stat(file).then(
              (info) => info.size,
              () => 0,
            ),
          ),
        )
      ).reduce((sum, size) => sum + size, 0),
    // Where ⌘K's one-off choice saves.
    elsewhere: otherPlace(deps),
    runRecipe: async (recipeId, paths, kinds) => {
      if (!deps.recipes) throw new Error('That isn’t offered any more');
      return deps.recipes.runFiles(recipeId, paths, kinds, true);
    },
  });

/** Whether any file held is a capture or a recording, kept where Offlane
 *  deletes it by itself. */
const holdsCaptures = (deps: Pick<ActionDeps, 'held' | 'cleared'>) =>
  deps.held.paths().some((file) => deps.cleared?.(path.dirname(file)) ?? false);

/** Where the one-off choice in ⌘K saves: where Settings doesn't. */
export const otherPlace = (deps: Pick<ActionDeps, 'store'>): SavePlace =>
  deps.store.getSettings().saveResults === 'beside' ? 'folder' : 'beside';

/** The second ↵ a heavy run needs. */
const runConfirm = new Confirm();

/** What a File row does to the held files. */
async function heldFile(
  action: HeldFileAction,
  paths: string[],
  deps: ActionDeps,
): Promise<RunResult> {
  const [first] = paths;
  if (!first) throw new Error('Nothing is held');
  switch (action) {
    case 'open':
      if (paths.length !== 1) throw new Error('Open one file at a time');
      return hideAndOpen(first, deps);
    case 'reveal':
      return hideAndReveal(paths, deps);
    case 'quick-look':
      // The panel stays, behind the preview, which shows the first.
      deps.fx.add({ kind: 'quickLook', path: first });
      return { kind: 'done', hide: false };
    case 'copy-file':
      return copyAndHide(paths, deps);
    case 'copy-path':
      return copyText(paths.join('\n'), deps);
    case 'privacy':
      return openPrivacySettings(deps);
    case 'open-link':
    case 'copy-link':
      throw new Error('That is for a link');
  }
}

/** System Settings where macOS lists the folders Offlane may read. */
const openPrivacySettings = (deps: ActionDeps): RunResult =>
  hideAndOpenUrl(
    'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders',
    deps,
  );

/**
 * Opens a tool in the main window with a file already added, as if it had
 * been dropped there. The main window's page gets a token for it, not its
 * path; the token is the one a dropped file gets.
 */
async function openInTool(
  toolId: string | undefined,
  file: FoundFile,
  deps: ActionDeps,
): Promise<RunResult> {
  const tool = toolsFor(file, deps).find(({ id }) => id === toolId);
  if (!tool) throw new Error('That tool doesn’t take this file');
  return openFilesInTool(tool, [file.path], deps);
}

/** The same, for several files in a tool that takes them all. */
export async function openFilesInTool(
  tool: ToolInfo,
  paths: readonly string[],
  deps: ActionDeps,
  kinds = kindsOf(paths),
  { values, choice }: { values?: Values; choice?: string } = {},
): Promise<RunResult> {
  // Looked at only now that they were picked; one may have gone since it
  // was found, which is said while the panel is still there.
  const files = await Promise.all(
    paths.map(async (found) => {
      const name = path.basename(found);
      const info = await stat(found).catch(() => null);
      if (!info?.isFile()) throw new Error(`Couldn’t open ${name}`);
      return { found, name, size: info.size };
    }),
  );
  const items = files.map(({ found, name, size }) =>
    deps.sessions.addFile(found, { name, size, type: '' }),
  );
  const result = openInMainWindow(`/${tool.id}`, deps, {
    items,
    values,
  });
  // The whole action is learnt for this kind of file, its choice and all.
  deps.store.recordKind(commonKind(kinds), tool.id, choice);
  deps.walkthrough?.tried('tool');
  return result;
}

/** System Settings, as macOS lists it while it runs. */
const SYSTEM_SETTINGS: AppIdentity = {
  bundleId: 'com.apple.systempreferences',
  path: '/System/Applications/System Settings.app',
};

/** How long System Settings is waited for to quit, and how often it is
 *  looked at meanwhile. */
const SETTINGS_QUIT_MS = 2000;
const SETTINGS_QUIT_POLL_MS = 50;

const realClock = {
  now: () => Date.now(),
  // Held, not unref'd: what is awaited here must come, and the whole wait
  // is at most two seconds. An unref'd timer would leave the action
  // waiting for ever wherever nothing else keeps the process going.
  wait: (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }),
};

/**
 * Asks System Settings to quit, as ⌘Q does, and waits up to 2 s for it to
 * go. A sheet left open there makes it ignore every link to a pane, so it
 * starts afresh to take one. It is never ended by force: one that won't
 * quit in time is left as it is, and the link is opened all the same.
 */
async function quitSystemSettings(deps: ActionDeps): Promise<void> {
  const { appControl, quitApp } = deps;
  if (!appControl || !quitApp) return;
  const first = appControl.state(SYSTEM_SETTINGS);
  if (!first.running) return;
  for (const pid of first.pids) {
    try {
      quitApp(pid);
    } catch (error) {
      console.warn(
        '[launcher] System Settings couldn’t be asked to quit:',
        error,
      );
    }
  }
  const { now, wait } = deps.clock ?? realClock;
  const until = now() + SETTINGS_QUIT_MS;
  while (appControl.state(SYSTEM_SETTINGS).running && now() < until) {
    await wait(SETTINGS_QUIT_POLL_MS);
  }
}

/**
 * A pane of System Settings, one that is listed (checkItemId), or an
 * option inside one, at its spot where it has one. The panel goes first;
 * System Settings, if it runs, is asked to quit before the link opens.
 */
async function openSetting(
  itemId: string,
  deps: ActionDeps,
): Promise<RunResult> {
  let url: string;
  if (isSettingId(itemId)) {
    url = settingUrl(itemId);
  } else {
    const option = deps.settingOptions?.find(itemId);
    if (!option) throw new Error('That option isn’t there any more');
    url = settingOptionUrl(option);
  }
  deps.fx.add({ kind: 'hide' });
  if (deps.appControl?.state(SYSTEM_SETTINGS).running) {
    // Not left showing while it is waited for.
    await deps.fx.flush();
    await quitSystemSettings(deps);
  }
  deps.fx.add({ kind: 'open', url });
  return { kind: 'done', hide: true };
}

/** System Settings where macOS lists what Offlane may control: Finder. */
const openAutomationSettings = (deps: ActionDeps): RunResult =>
  hideAndOpenUrl(
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
    deps,
  );

/** What the launcher does and its keys, as a view. */
function aboutLauncher(deps: ActionDeps): RunResult {
  const { hotkey, useFinderSelection } = deps.store.getSettings();
  return deps.views.push({
    type: 'detail',
    title: 'About Launcher',
    markdown: ABOUT,
    metadata: [
      { label: 'Version', value: deps.version },
      { label: 'Hotkey', value: formatAccelerator(hotkey) },
      { label: 'Finder Selection', value: useFinderSelection ? 'On' : 'Off' },
    ],
  });
}

const ABOUT = `Search apps, files, System Settings and Offlane's tools from anywhere.

## Keys

- **↵** does the main thing with the selected row, and **⌘↵** the second
- **↑** and **↓** move through the rows, as do **⌃P** and **⌃N**. **↑** in the empty field, on the first row, goes back through what you searched lately, and **↓** comes forward again
- **⌘K** lists everything that can be done with the selected row
- **⌘1** to **⌘9** do what **↵** does on the first nine rows; hold **⌘** to see their numbers
- **⌘Y** previews a file, and **⌘C** copies it, or the files held, to paste in Finder, Mail or another app
- **Drag** a file, an output, a run that just finished or what is held out of the launcher into another app
- **⇥** on a file or a recent output holds it, to see what can be done with it, as **→** does at the end of the text; **⇧⇥** lets go
- **⇧↑** and **⇧↓** choose several files, which **⇥** then holds together
- **⇥** on a tool that takes files asks which file, and lists only those it takes; **↵** then does it, **⌘↵** opens it to adjust, and **Esc** goes back
- **⇥** with a run under way goes to its card, where **←** and **→** go between its buttons
- **Drop** files or a link on the launcher to see what can be done with them, or **⌘V** them into the empty field; **⌥** as you drop adds to what is held. With text in the field, **⌘V** and **⌘Z** are the field's own
- **⌫** in the empty field takes off the files added last
- **⌘O** chooses files, **⌘⇧O** searches for more to add to what is held
- **⌘⇧L** keeps the launcher open
- **⌘⇧P** pins the selected app, tool or command to the top of the empty launcher, or unpins it
- **⌘R** with files held does again what was done last to files of their kind; on a run that just finished it holds its files again, to choose what else to do with them
- **⌘Z** with nothing typed takes back what was done in the last ten seconds, the first of these there is: an item hidden or a command disabled from **⌘K**, even after the launcher closed and opened again; what Quick Add added; then a run that ended, whose files go to the Trash. Later, a run's Undo is in its row's **⌘K**. Only files the run made and that haven't changed since go
- **⌘.** cancels the run whose card is selected, or the newest under way; one that has run over a minute asks again first. **↵** on a run's name opens it in History
- **⌘,** opens Settings › Launcher
- **Esc** goes back, clears what was typed, lets go of what is held, then closes the launcher

## Sums, units, times and dates

Type one for its answer: \`20% of 80\`, \`1920x1080\`, \`45 mb in kb\`, \`2:30 at 30fps\`, \`16:9 of 1080\`, \`5pm london in sf\`, \`days until 25 dec\`. **↵** copies the answer, and **⌘↵** what was worked out. Calculator History keeps the last 50 copied.

## Travel time

Type a journey for how long it takes, asked of Apple Maps: \`drive to Heathrow\`, \`walk to the British Museum\`, \`train from Leeds to York\`, \`travel time to Brighton\`. **↵** shows it, with the distance; there, change the places, or choose Car, On Foot or Public Transport with **⌘P**. **↵** copies it and **⌘↵** opens the journey in Maps. From where you are, macOS asks you to allow Location the first time. Journeys are kept only while the launcher shows.

## Timers

Type \`timer 25m\`, with a name after it if you like: \`timer 4 min tea\`. Start Pomodoro is 25 minutes, then a 5 minute break. The menu bar shows the time left, and Timers lists and cancels them. They go on after a restart, but ring only while Offlane is running.

## Quicklinks

Save a link with \`{query}\` in it and give it an alias such as \`yt\`: then \`yt cats\` and **↵** opens it with cats filled in. **⇥** asks for what a quicklink takes.

## Running tools

With files held, rows marked **Run**, such as Compress Video or Convert to MP3, run with **↵**, using the settings last used for that tool, and **⌘↵** opens the tool with those settings to change them first. Rows marked **Opens**, such as Trim Video, open the tool. Type a setting to have it read: \`mp3\`, \`1.5x\`, \`720p\`, \`9:16\`, \`0:10-0:25\`, \`left\`, \`q60\`, or for one file \`first 30s\` and \`last 10s\`; what was understood is the first row. **⌘K** on a video or a sound found by a search lists what can be run on it at once. How a run goes shows under the search field, where it can be cancelled; close the launcher and it goes on, and a notification says when it is done. For ten minutes after, what it made is first in the empty launcher: **↵** opens it, **⌘↵** shows it in Finder, **⇥** holds it to do something else with it, and **⌘K** lists each file. The files run on are never changed: what is made is saved as new files, in the Download Folder. Settings › Launcher can save them beside the original instead. Links, downloads, what was pasted, and captures and screen recordings (Offlane deletes those after a while) always go to the Download Folder, as does a file in a folder Offlane can't write to. Settings › Launcher can have **↵** on a file show what can be done with it rather than open it; **⌘K** on an action saves the other way, once. In the main window, files dropped on Home or History list the same actions, and **⌘⇧K** opens the launcher holding the page's files. With Just Now on in Settings › Launcher, a screenshot or download made in the last two minutes is offered as the launcher opens, one **⇥** away.

## Clipboard History

Turned on in Settings › Launcher, it keeps what you copy, encrypted on this Mac, and skips what password managers mark as secret. Clipboard History lists it: **↵** pastes one into the app you are in, once Accessibility is allowed in Settings › Launcher, and **⌘↵** copies it; **⌘K** opens a link, downloads its video, or opens a picture in a tool. **⌘P** shows one kind, **⌘⇧P** pins a copy so it is never deleted, and **⌃X** deletes one.

**Paste in Order:** pick copies with **⌘K › Add to Paste in Order**, then choose **Paste in Order**, or run **Start Collecting** and copy as usual. Each press of **Paste Next in Order**'s hotkey pastes the next one, with a count at the top of the screen. It ends with the last one, after 10 minutes unused, or on **Esc**. **Paste All Together** pastes the picked texts as one, with a line break, comma or space between.

**Reshape Text** works on the text selected in the app you are in, or else what you copied; **⌘K › Reshape…** does the same for a copy. It changes capitals, joins, sorts, numbers or tidies lines, tidies or compacts JSON, encodes and decodes links and Base64, pulls out links or email addresses, and counts words. Each row shows the result at the side, and **↵** pastes it. The three used last come first. It all runs on this Mac.

## Snippets

Create Snippet saves text to insert, with placeholders such as \`{clipboard}\`, \`{selection}\`, \`{browser-tab}\` for the page in front in your browser, \`{date}\`, \`{cursor}\` for where the cursor goes after, or \`{argument name="to"}\` to fill in. Give one a keyword and type it alone to put it first. **↵** pastes it into the app you are in, once Accessibility is allowed in Settings › Launcher, and **⌘↵** copies it. Search Snippets lists them, and **⌘K** edits or deletes one. Import Snippets reads a JSON list of \`{ "name", "text", "keyword" }\`. They are kept on this Mac only, encrypted, names and keywords too.

## Translate

**Translate** turns what you type into another language, a moment after you stop typing. It starts with the text selected in the app in front, if there is some. **⌘P** chooses the language to translate into; the language you typed in is detected, until you choose it with **⌘K › Translate From…**. **↵** pastes the translation, in place of what was selected, and **⌘↵** copies it. **Swap Languages** translates it back. **Save as Command** keeps the two languages as a command of their own, such as English to German, which can have a hotkey. Nothing you translate is kept.

## Character Finder

**Character Finder** lists every emoji and symbol in a grid, with those you used lately first. Type a name or a word for one, in English or your Mac’s language, and move with the arrow keys. **↵** pastes the one selected into the app you are in, once Accessibility is allowed in Settings › Launcher, and **⌘C** copies it. **⌘P** shows one group. **⌘K › Choose Skin Tone…** sets the tone for every character that takes one, and **Set Search Words…** gives a character words of your own to find it by.

## Screenshot Finder

Turned on in Settings › Launcher, **Screenshot Finder** lists the screenshots and screen recordings on this Mac in a grid, newest first, and finds a screenshot by the text in it. **↵** opens the one selected, **⌘↵** shows it in Finder, **⌘C** copies it and **⌘Y** previews it; **⌘K** opens it in a tool that compresses or converts it. **⌘P** shows those of today, this week or longer ago, or only pictures or recordings. **Clear Out Old Screenshots** moves those older than you choose to the Trash, once it has shown you how many. The text read from them is kept on this Mac only, encrypted, and deleted when you turn Screenshot Finder off.

## Window Layouts

Once Accessibility is allowed in Settings › Launcher, commands such as **Left Half**, **Centre Window** and **Move to Next Display** move and size the window in front; a half asked for again becomes two thirds, then a third. **Restore Window** puts it back where it was before, and again further back. **Exact Window Size…** gives it a width and height of your choosing. **Place Window on Grid** draws a grid over its display: drag across the cells, or use the arrow keys (with **⇧** to grow), and **↵** puts the window there. **Save Window Layout…** keeps where every open window is, by name; run the layout to put them back, even once their titles have changed. **Create Window Command…** makes a command of your own, a part of the display such as the left two fifths. Give any of them a hotkey with **⌘K**. Settings › Launcher sets a gap between windows and at the display’s edges, and how many columns and rows the grid has.

## Displays

**Save Display Arrangement** remembers where each of your displays is. When the same displays come back arranged another way, after sleep or a cable pulled, Offlane puts them back, while the launcher is on. Other displays are left as they are. **Forget Display Arrangement** stops it.

Turned on in Settings › Launcher, **External Display Brightness** sets the brightness of displays connected by cable, and their contrast where they offer it, from a slider for each in the menu bar’s menu. **Brighten Display** and **Dim Display** step the display under the pointer by a sixteenth; give each a hotkey to use them as keys. A display that doesn’t answer is listed as not supported: many televisions, and some docks, don’t pass the settings on. It talks to displays in a way Apple doesn’t document, so a macOS update may stop it, and Settings then says so.

## Menu Search

**Search Menu Items** lists the menu commands of the app you are in, each with the menus it is in and its shortcut, such as Format › Font · ⌘B. Type any part of a command’s name or its menus to find it; commands the app has turned off for now are dimmed. **↵** uses the one selected, once the launcher has gone. It needs Accessibility, allowed in Settings › Launcher. Once you have used it, the menus of the app in front are read again each time the launcher opens, so they are ready when you search them.

## Colours

**Pick Colour from Screen** shows a magnifier: click anywhere to copy that colour as hex, or press **Esc** to leave it. **Recent Colours** keeps the last ten you picked, each copied as hex, RGB, HSL, OKLCH or SwiftUI from **⌘K**. Settings › Launcher forgets them with the rest of what was learnt.

## Idle App Closer

**Idle App Closer** quits the apps you tick once they haven’t been in front for the time you choose, while the launcher is on. Each is asked to quit as **⌘Q** asks; one playing sound, or with changes not saved, is left open. It needs Accessibility, to see unsaved changes. Untick every app to turn it off.

## Work Sessions

**Start Work Session** asks for a goal, how long, and what to keep away: a list made with **New Work Session List**, of apps to block, or of the only apps allowed. While it runs, an app kept away is asked to quit as **⌘Q** asks when it starts or comes forward, and you are reminded of your goal. Finder and Offlane are never kept away. The menu bar counts down. **Take a Break** pauses it for 5 minutes and pushes the end out; **End Break** goes back sooner. **End Work Session** asks once more if there is time left. **Work Sessions** shows the time kept today, this week and in all, kept on this Mac only; **Clear Work Session History** forgets it.

## Sound

**Next Output** moves sound to the next output, and says which at the bottom of the screen. **Sound Outputs** chooses the outputs it goes through, in order (every output, with none ticked), and the volume the speakers are set to when headphones disconnect.

**Mute All Microphones** mutes every microphone, and any you connect later, until you unmute them; the menu bar shows a red sign meanwhile. Run it again, or **Unmute All Microphones**, and each is put back exactly as it was. Give it a hotkey to use it as a switch. Turning the launcher off unmutes them.

## Window List

**Search Windows** lists every open window, on every Space the system reports, the one you used most lately first; the window you were just in comes second, so **↵** on the first goes back to the one before. Type part of a window’s title or its app’s name to find it. **↵** switches to it; **⌘K** closes or minimises it, moves it to another display, or lays it out as a Window Layouts command would. It needs Accessibility, allowed in Settings › Launcher. With Screen Recording allowed too, the windows show as pictures, and those on other Spaces have their names; until then, the last row of the list asks for it.

## Mac-wide switches

Turned on in Settings › Launcher, each needing Accessibility:

- **Close Last Window Quits** quits an app when you close its last window, as **⌘Q** would, so it can still ask about unsaved changes. Finder, apps that live in the menu bar and those you choose stay open.
- **Dismiss All Notifications** is a command that closes every notification on screen. Where macOS shows notifications in a way Offlane doesn’t know, or in a language whose buttons it doesn’t know, nothing is pressed, and Settings says so.

## Script Commands

Turned on in Settings › Launcher, your own scripts in one folder become commands. **New Script** writes one to start from and opens it. A script says what it is in a comment near its top: \`# @offlane.title Say Hello\`, and if you like \`# @offlane.mode silent\`, \`compact\`, \`inline\` or \`full\`, \`# @offlane.argument1 {"placeholder": "Name"}\` (up to 3) and \`# @offlane.icon sparkles\`. An inline script’s last line shows in its own row, read again each time the launcher shows, and as often as \`# @offlane.refresh 5m\` says while it stays. With \`# @offlane.fallback true\`, a script is offered for whatever you type, which it is given. Only files in that folder itself are listed, executable, yours, and changeable by you alone. The first time one runs, and whenever it has changed, **↵** says so and a second **↵** trusts it. It runs with no shell, for 30 seconds at most, and quitting Offlane stops it. Offlane never downloads scripts.

## Aliases and hotkeys

**⌘K** on an app, tool, command, setting, quicklink or script sets an alias, which typed alone puts it first, or a hotkey, which does what **↵** does from any app. An action offered for files, such as Convert to MP3, can have a hotkey too: pressed with files selected in Finder, it runs on them with no panel, and a small pill near the pointer shows how it goes. Settings › Launcher lists them.

## Pins

**⌘K** on an app, tool or command pins it to the top of the empty launcher, up to five, or hides it from the launcher. On an action offered for files, it pins that action first for files of that kind, or hides it. Settings › Launcher lists what is pinned and hidden, to unpin it or bring it back.

## Searching one kind of thing

- \`f\` and a space: files
- \`a\` and a space: apps
- \`o\` and a space: what Offlane made lately
- \`c\` and a space: clipboard history, while it is on

## What it remembers

How often you use each item, what you typed to find it, the sums you copied and the colours you picked, kept on this Mac only. Never which files, nor what you typed to find a snippet. Settings › Launcher forgets it. What you searched lately, for **↑**, is kept in memory only, until the launcher is turned off.
`;

/** Opens a quicklink, asks what to fill it with, or changes or deletes it. */
function runQuicklink(
  run: Extract<CheckedRun, { kind: 'quicklink' }>,
  deps: ActionDeps,
  from: 'panel' | 'hotkey' | 'link',
): RunResult | Promise<RunResult> {
  const { quicklinks } = deps;
  switch (run.action) {
    case 'open':
      // One from the Offlane folder that isn't approved here yet opens
      // only from the panel, where it can be asked about.
      return quicklinks.open(run.id, run.args ?? {}, run.query, from);
    case 'fill':
      return quicklinks.fillIn(run.id, run.args ?? {}, from);
    case 'edit':
      return quicklinks.form(run.id);
    case 'show-qr-code': {
      // Only one whose address is whole: one with placeholders is filled
      // in as it opens, and a code of the template would mislead.
      const link = quicklinks.get(run.id);
      if (!link || !deps.qrCodes) throw new Error('Unknown quicklink');
      if (/\{[^{}]*\}/.test(link.template)) {
        throw new Error('This quicklink is filled in as it opens');
      }
      return deps.qrCodes.show({ kind: 'text', text: link.template });
    }
    case 'delete':
      return trashConfirm.ask(`delete ${run.itemId}`)
        ? quicklinks.remove(run.id)
        : { kind: 'done', hide: false, confirm: true };
    default:
      throw new Error('Not an action for a quicklink');
  }
}

/** Copies a calculation's answer, or the calculation. The one just typed is
 *  kept; one from Calculator History already is. */
function copyCalc(
  run: Extract<CheckedRun, { kind: 'calc' }>,
  deps: ActionDeps,
): RunResult {
  const answer = run.calc ?? keptAnswer(run.itemId, deps);
  if (!answer) throw new Error('Unknown calculation');
  const format = COLOUR_ACTIONS[run.action];
  // Refused before anything is kept: a number has no other format.
  const colour = format && colourCopy(answer, format, run.calc && run.query);
  if (format && !colour) throw new Error('Not a colour');
  if (run.calc) deps.store.recordCalc(run.calc);
  deps.walkthrough?.tried('sum');
  return copyText(
    colour ?? (run.action === 'copy-result' ? answer.copy : answer.expression),
    deps,
  );
}

/** A calculation kept, or a colour picked lately, which is copied as one. */
const keptAnswer = (itemId: string, deps: ActionDeps) =>
  deps.store.calcEntry(itemId) ?? deps.colours?.entry(itemId);

/** An answer that is a colour, in another format; null if it isn't one. */
function colourCopy(
  answer: CalcAnswer,
  format: ColourFormat,
  typed: string | undefined,
): string | null {
  // What was typed gives the colour exactly, where the answer is still its
  // answer: what is copied has been rounded to be written.
  const read = typed === undefined ? null : readColour(typed);
  const exact =
    read?.copy === answer.copy
      ? read.copies.find((copy) => copy.format === format)
      : undefined;
  if (exact) return exact.value;
  const colour = colourOfAnswer(answer);
  return colour && writeColour(colour, format);
}

/** The calculations kept, as a view. */
/** Numbers with a decimal point: what is written where nothing says. */
const POINT: NumberStyle = { decimal: '.', group: ',' };

function calcHistory(deps: ActionDeps): RunResult {
  const numbers = deps.numbers?.() ?? POINT;
  return deps.views.push({
    type: 'list',
    title: 'Calculator History',
    sections: [
      {
        title: 'Copied Lately',
        items: deps.store.calcHistory().map((entry) => ({
          id: calcItemId(entry),
          ...calcRow(entry, numbers),
          keywords: [entry.expression],
        })),
      },
    ],
  });
}

/** What a command needs, or the refusal when it isn't offered here. */
function offered<T>(feature: T | undefined): T {
  if (!feature) throw new Error('That isn’t offered');
  return feature;
}

/** Runs an app command (see APP_COMMANDS). */
async function runCommand(
  run: Extract<CheckedRun, { kind: 'command' }>,
  deps: ActionDeps,
): Promise<RunResult> {
  const id: CommandId = run.id;
  if (isSystemCommand(id)) return deps.system.run(id);
  if (isFolderCommand(id)) return offered(deps.folderCommands).run(id, deps);
  if (isWindowCommand(id)) {
    if (!deps.windows) throw new Error('That isn’t offered');
    return deps.windows.run(id);
  }
  if (isWindowMore(id)) {
    if (!deps.windows) throw new Error('That isn’t offered');
    return deps.windows.runMore(id);
  }
  switch (id) {
    case 'command:calc-history':
      return calcHistory(deps);
    case 'command:create-quicklink':
      return deps.quicklinks.form();
    case 'command:create-quicklink-from-tab':
      return deps.quicklinks.formFromTab();
    case 'command:edit-quicklinks':
      return deps.quicklinks.editView();
    case 'command:quicklink-library':
      return deps.quicklinks.libraryView();
    case 'command:export-quicklinks':
      return deps.quicklinks.exportFile();
    case 'command:import-quicklinks':
      return deps.quicklinks.importFile();
    case 'command:start-timer':
      return deps.timers.form();
    case 'command:pomodoro':
      return deps.timers.pomodoro();
    case 'command:timers':
      return deps.timers.view();
    case 'command:clipboard-history':
      return deps.clipboard.open();
    case 'command:paste-plain-text':
      return deps.pastePlain();
    case 'command:reshape-text':
      if (!deps.reshape) throw new Error('That isn’t offered');
      return deps.reshape.openSelected();
    case 'command:paste-next-in-order':
    case 'command:collect-copies':
    case 'command:stop-paste-in-order':
      if (!deps.inOrder) throw new Error('That isn’t offered');
      return run.id === 'command:paste-next-in-order'
        ? deps.inOrder.next()
        : run.id === 'command:collect-copies'
          ? deps.inOrder.collect()
          : deps.inOrder.stop();
    case 'command:translate':
      if (!deps.translate) throw new Error('That isn’t offered');
      return deps.translate.open();
    case 'command:quick-add':
      if (!deps.quickAdd) throw new Error('That isn’t offered');
      return deps.quickAdd.open();
    case 'command:agenda':
      if (!deps.agenda) throw new Error('That isn’t offered');
      return deps.agenda.open();
    case 'command:today':
      if (!deps.today) throw new Error('That isn’t offered');
      return deps.today.open();
    case 'command:character-finder':
      if (!deps.characters) throw new Error('That isn’t offered');
      return deps.characters.open();
    case 'command:screenshot-finder':
      if (!deps.screenshots) throw new Error('That isn’t offered');
      return deps.screenshots.open();
    case 'command:clear-out-screenshots':
      if (!deps.screenshots) throw new Error('That isn’t offered');
      return deps.screenshots.clearOutForm();
    case 'command:save-display-arrangement':
      if (!deps.displays) throw new Error('That isn’t offered');
      return deps.displays.save();
    case 'command:forget-display-arrangement':
      if (!deps.displays) throw new Error('That isn’t offered');
      return deps.displays.forget();
    case 'command:search-menus':
      if (!deps.menuSearch) throw new Error('That isn’t offered');
      return deps.menuSearch.open();
    case 'command:pick-colour':
      if (!deps.colours) throw new Error('That isn’t offered');
      return deps.colours.pick();
    case 'command:recent-colours':
      if (!deps.colours) throw new Error('That isn’t offered');
      return deps.colours.view();
    case 'command:copy-screen-text':
      if (!deps.screenText) throw new Error('That isn’t offered');
      return deps.screenText.start();
    case 'command:capture-area':
    case 'command:capture-window':
    case 'command:capture-screen':
    case 'command:capture-last-area':
    case 'command:capture-scrolling-area':
      return offered(deps.captureCommands).run(id);
    case 'command:record-area':
    case 'command:record-window':
    case 'command:record-screen':
    case 'command:pause-recording':
    case 'command:stop-recording':
      return offered(deps.recordCommands).run(id);
    case 'command:search-recordings':
      return offered(deps.searchRecordings).open();
    case 'command:show-qr-code':
      if (!deps.qrCodes) throw new Error('That isn’t offered');
      return deps.qrCodes.start();
    case 'command:wifi-qr-code':
      if (!deps.qrCodes) throw new Error('That isn’t offered');
      return deps.qrCodes.wifi();
    case 'command:read-aloud':
      if (!deps.readAloud) throw new Error('That isn’t offered');
      return deps.readAloud.start();
    case 'command:pause-reading':
      if (!deps.readAloud) throw new Error('That isn’t offered');
      return deps.readAloud.pauseOrResume();
    case 'command:stop-reading':
      if (!deps.readAloud) throw new Error('That isn’t offered');
      return deps.readAloud.stop();
    case 'command:read-faster':
    case 'command:read-slower':
      if (!deps.readAloud) throw new Error('That isn’t offered');
      return deps.readAloud.speed(
        id === 'command:read-faster' ? 'faster' : 'slower',
      );
    case 'command:idle-app-closer':
      if (!deps.idleCloser) throw new Error('That isn’t offered');
      return deps.idleCloser.form();
    case 'command:start-work-session':
      return offered(deps.workSessions).form();
    case 'command:work-session':
      return offered(deps.workSessions).view();
    case 'command:work-session-break':
      return offered(deps.workSessions).pause();
    case 'command:work-session-resume':
      return offered(deps.workSessions).resume();
    case 'command:end-work-session':
      return offered(deps.workSessions).end();
    case 'command:new-work-list':
      return offered(deps.workSessions).listForm();
    case 'command:clear-work-history':
      return offered(deps.workSessions).clearHistory();
    case 'command:save-as-project':
      return offered(deps.projects).saveForm();
    case 'command:new-project':
      return offered(deps.projects).newForm();
    case 'command:close-project':
      return offered(deps.projects).closeOpen();
    case 'command:projects':
      return offered(deps.projects).view();
    case 'command:shelve-everything':
      return offered(deps.shelf).shelve();
    case 'command:restore-shelf':
      return offered(deps.shelf).restore();
    case 'command:shelf':
      return offered(deps.shelf).view();
    case 'command:forget-shelf':
      return offered(deps.shelf).forget();
    case 'command:edge-tray':
      return offered(deps.edgeTray).view();
    case 'command:clear-edge-tray':
      return offered(deps.edgeTray).clearCommand();
    case 'command:next-output':
      if (!deps.sound) throw new Error('That isn’t offered');
      return deps.sound.next();
    case 'command:sound-outputs':
      if (!deps.sound) throw new Error('That isn’t offered');
      return deps.sound.form();
    case 'command:mute-microphones':
      if (!deps.sound) throw new Error('That isn’t offered');
      return deps.sound.toggle();
    case 'command:unmute-microphones':
      if (!deps.sound) throw new Error('That isn’t offered');
      return deps.sound.unmute();
    case 'command:search-windows':
      if (!deps.windowList) throw new Error('That isn’t offered');
      return deps.windowList.open();
    case 'command:dismiss-notifications':
      if (!deps.dismissal) throw new Error('That isn’t offered');
      return deps.dismissal.run();
    case 'command:wipe-down-lock':
      if (!deps.wipeLock) throw new Error('That isn’t offered');
      return deps.wipeLock.start();
    case 'command:permission-check':
      return offered(deps.permissionCheck).start();
    case 'command:permission-check-results':
      return offered(deps.permissionCheck).view();
    case 'command:brighter-display':
      if (!deps.displayBrightness) throw new Error('That isn’t offered');
      return deps.displayBrightness.step(1);
    case 'command:dimmer-display':
      if (!deps.displayBrightness) throw new Error('That isn’t offered');
      return deps.displayBrightness.step(-1);
    case 'command:search-snippets':
      return deps.snippets.view();
    case 'command:search-file-contents':
      return deps.contents.open();
    case 'command:more-file-contents':
      return deps.contents.more();
    case 'command:create-snippet':
      return deps.snippets.form();
    case 'command:import-snippets':
      return deps.snippets.importFile();
    case 'command:export-snippets':
      return deps.backups.exportSnippets();
    case 'command:export-everything':
      return deps.backups.exportForm();
    case 'command:import-backup':
      return deps.backups.importFile();
    case 'command:restore-backup':
      return deps.backups.restoreView();
    case 'command:automatic-backups':
      return deps.backups.automaticForm();
    case 'command:new-script':
      // Written from the template, then opened in the app that edits it.
      return hideAndOpen(await deps.scripts.create(), deps);
    case 'command:choose-file':
      // From its hotkey, the panel isn't there yet; the dialog is over it.
      await deps.fx.now({ kind: 'show' });
      await deps.chooseFiles();
      return { kind: 'done', hide: false };
    case 'command:keep-open':
      deps.fx.add({ kind: 'show' }, { kind: 'keepOpen' });
      return { kind: 'done', hide: false };
    case 'command:about-launcher':
      return aboutLauncher(deps);
    case 'command:open-offlane':
      return openInMainWindow('/', deps);
    case 'command:history':
      return openInMainWindow('/history', deps);
    case 'command:settings':
      return openInMainWindow('/settings', deps);
    case 'command:launcher-settings':
      return openInMainWindow('/settings/launcher', deps);
    case 'command:account':
      return openInMainWindow(ACCOUNT_PAGE, deps);
    case 'command:show-save-folder':
      return hideAndOpen(deps.getSaveFolder(), deps);
    case 'command:pause-downloads': {
      const jobs = deps.manager
        .list()
        .filter((job) => ACTIVE.includes(job.status));
      for (const job of jobs) deps.manager.pause(job.id);
      // The panel stays to say so, then hides by itself.
      return {
        kind: 'done',
        hide: false,
        toast: countNote(jobs, 'Paused', 'No downloads to pause'),
        thenHide: true,
        slow: true,
      };
    }
    case 'command:resume-downloads': {
      const jobs = deps.manager.list().filter((job) => job.status === 'paused');
      for (const job of jobs) deps.manager.resume(job.id);
      // The panel stays to say so, then hides by itself.
      return {
        kind: 'done',
        hide: false,
        toast: countNote(jobs, 'Resumed', 'No downloads to resume'),
        thenHide: true,
        slow: true,
      };
    }
    default: {
      // Every command is handled above; a new one must be added here.
      const unhandled: never = id;
      throw new Error(`Unhandled command ${String(unhandled)}`);
    }
  }
}

/** "Paused 2 downloads", "Resumed 1 download", or `none`. */
function countNote(jobs: readonly unknown[], verb: string, none: string) {
  if (jobs.length === 0) return none;
  return `${verb} ${jobs.length} download${jobs.length === 1 ? '' : 's'}`;
}

/**
 * Opens a page in the main window: the panel goes, the main window comes
 * back if it was closed, and its page is told which route to open (a tool
 * in a new tab, History, Settings' modal). Offlane comes to the front,
 * except for a background tab, which opens behind whatever you were doing.
 * Only the app's own screen can open its page; any other screen could only
 * bring Offlane forward, on whatever page it was showing, so the page is
 * passed to the app itself instead, and that screen is asked for nothing.
 */
export function openInMainWindow(
  path: string,
  deps: Pick<ActionDeps, 'fx' | 'cameFrom' | 'pageToApp'>,
  {
    background = false,
    items,
    values,
    link,
    start,
    moment,
  }: {
    background?: boolean;
    items?: SavedFile[];
    values?: Values;
    link?: string;
    start?: true;
    moment?: SaidMoment;
  } = {},
): RunResult {
  // Before Offlane comes forward: the app the page can go back to.
  const from = background ? null : (deps.cameFrom?.() ?? null);
  const request: OpenRequest = {
    path,
    ...(background && { background }),
    ...(items && { items }),
    ...(items && values && { values }),
    ...(link && { link }),
    ...(link && start && { start }),
    ...(moment && { moment }),
    ...(from !== null && { from }),
  };
  // The panel hides either way, as it does for a page its screen opens.
  if (!deps.pageToApp?.(request)) deps.fx.add({ kind: 'openPage', request });
  return { kind: 'done', hide: true };
}
