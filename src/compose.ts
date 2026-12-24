// SPDX-License-Identifier: GPL-3.0-or-later
// The core, put together: every store, manager and engine that does
// Offlane's work, the methods that reach them, and the launcher's service.
// What it has to say goes to one EventHub, never to a window; whoever runs
// it (the app's main, for now in the same process) forwards what its pages
// follow. It knows nothing of windows, menus, protocols or the launcher's
// screen, and imports no Electron value: what it needs of Electron comes in
// as `electron` (see electron/), and each tool's modules as `tools`, as
// finding them needs the bundler. That is what lets tests build it under
// plain Node, and the line along which it can later run on its own.
import path from 'node:path';

import { existsSync, realpathSync, rmSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { cpus, hostname, release, tmpdir, totalmem, userInfo } from 'node:os';

import { version as coreVersion } from '../package.json';
import { brand } from '../shared/brand';
import type { PermissionRow } from '../shared/launcher/permissions';
import { ENGINE_DOWNLOADS_IPC } from '../shared/engineDownloads';
import { ENGINE_IPC, MACOS } from '../shared/engines';
import type { HelperNeed } from '../shared/helper/reasons';
import {
  MAC_IPC,
  macChoices,
  macView,
  toolReason,
} from '../shared/helper/reasons';
import { IPC } from '../shared/ipc';
import type { ToolInfo, ToolReadiness } from '../shared/launcher/fileTools';
import type { Launch } from '../shared/launcher/launch';
import type { OpenAtLogin, OpenRequest } from '../shared/launcher/types';
import { toolkitsForRun } from '../shared/media/engines';
import { systemAudioReason } from '../shared/media/recordInputs';
import type { StorageItemId } from '../shared/storage';
import { partDirection } from '../shared/text/translationRoutes';
import { type ToolkitId, toolkitNames } from '../shared/toolkits';
import { engineOption, type Options, secretKeys } from '../shared/tools';
import { catalog } from '../shared/tools/catalog';
import { ACCOUNT_TOPIC } from '../shared/account/api';
import { USAGE_TOPIC } from '../shared/usage/api';
import { MEETING_LINE_TOPIC, MEETING_TOPIC } from '../shared/meetings/api';
import type { JobStatus, SessionStatus } from '../shared/types';
import { groups as toolGroups } from '../tools/groups';
import { ACCOUNT_DIR, createAccountService } from './account';
import { accountsSwitch, cloudConfig } from './account/cloud';
import { EventHub } from './api/events';
import { Registry } from './api/registry';
import { coreWorkers } from './electron/fork';
import type { CoreElectron } from './electron/types';
import { DownloadManager } from './downloads/manager';
import { resolveBinaries, resolveFfmpeg } from './engine/binaries';
import { installedBrowsers } from './engine/browsers';
import { setDemo } from './engine/demo';
import { ExternalTools, stopShellReads } from './engine/external';
import { fetchThumbnail } from './engine/thumbnail';
import { Engines, setEngines } from './engines';
import { EngineDownloads } from './engines/downloads';
import {
  setDocumentConverter,
  ToolkitDocumentConverter,
} from './engines/documents';
import { InstalledEngines } from './engines/installed';
import { LlamaEngine, QWEN } from './engines/llama';
import { SubjectEngine } from './engines/subject';
import {
  installedRawReader,
  offeredRawReader,
  setRawProgram,
} from './engines/libraw';
import { setRawAccess } from './images/raw/access';
import { Tesseract } from './engines/tesseract';
import {
  ENGINE_PART as TRANSLATION_ENGINE,
  MozillaTranslation,
} from './engines/translation';
import { PandocConverter, setPandocConverter } from './engines/pandoc';
import { Whisper } from './engines/whisper';
import { addAuditMethods, AuditLog } from './grants/audit';
import { GrantStore } from './grants/store';
import { MacCapabilities } from './helper/capabilities';
import { appHelperProgram, helperBinaryPath, runHelper } from './helper/run';
import { watchHelper } from './helper/watch';
import { SpeechLanguages } from './helper/speechLanguages';
import { launcherNative } from './native/launcher';
import { appSoundHelper } from './launcher/features/sound';
import { appSpeakHelper } from './launcher/features/speakToType';
import { appPermissionHelper } from './launcher/features/permissionCheck';
import {
  createLauncherService,
  type LauncherFace,
  type LauncherFinders,
  type LauncherService,
} from './launcher';
import { systemShortcutsReader } from './launcher/features/systemHotkeys';
import type { CarryOut } from './launcher/effects';
import { LauncherScreens, type ScreenNative } from './launcher/screen';
import type { LauncherUsageDeps } from './launcher/usage';
import { LauncherLife, type LauncherActivity } from './launcher/life';
import { addAccountMethods } from './methods/account';
import { addDownloadMethods } from './methods/downloads';
import { addEngineMethods } from './methods/engines';
import { addGrantMethods } from './methods/grants';
import { addJobMethods } from './methods/jobs';
import { addLauncherMethods } from './methods/launcher';
import { addPadMethods } from './methods/pad';
import { addProjectMethods } from './methods/projects';
import { addRecipeMethods } from './methods/recipes';
import { addAppRecipeMethods } from './methods/recipesForApps';
import { addRuleMethods } from './methods/rules';
import { addAgendaMethods } from './methods/agenda';
import { addAgendaScreenMethods } from './methods/agendaScreens';
import { EventAlerts } from './agenda/alerts';
import { helperToday, Today } from './agenda/today';
import { addTodayMethods } from './methods/today';
import { addCaptureMethods } from './methods/capture';
import { addCaptureCardMethods } from './methods/captureCard';
import { CaptureCards } from './capture/card';
import { Agenda, helperAgenda } from './agenda/agenda';
import { AgendaStore } from './agenda/store';
import { addNotesMethods } from './methods/notes';
import { addMeetingNotesMethods } from './methods/meetingNotes';
import { MeetingNotesMaker } from './meetings/notes';
import { OfflaneFolderInUse } from './folder/inUse';
import { macFolderKey } from './folder/macKey';
import { folderParts } from './folder/parts';
import { macPlaces } from './folder/place';
import { scriptNamesIn } from './folder/scripts';
import { OfflaneFolderService } from './folder/service';
import { gatherStillNeeded } from './folder/stillNeeded';
import { openSession } from './folder/session';
import { thisMacId, thisMacName } from './folder/thisMac';
import { folderOps, threadWriter, WRITER_THREAD_FILE } from './folder/writer';
import { addFolderMethods } from './methods/folder';
import { FOLDER_TOPIC } from '../shared/folder/api';
import { scriptsFolderIn } from '../shared/folder/scripts';
import { NotesFolder } from './notes/folder';
import { addBreakMethods } from './methods/breaks';
import { BreakNudges } from './breaks/nudges';
import { helperReminders, QuickAdd } from './agenda/quickAdd';
import { addQuickAddMethods } from './methods/quickAdd';
import { Captures } from './capture/captures';
import { withCaptures } from './capture/finder';
import { pictureReader } from './launcher/screenshots/read';
import { readCaptureLocation } from './launcher/screenshots/find';
import { screenshotsFolder } from './launcher/providers/recent';
import { CaptureStore } from './capture/store';
import { ScreenRecordings } from './capture/recording';
import { addScreenRecordingMethods } from './methods/screenRecording';
import { RECORDING_TOPIC } from '../shared/capture/recording';
import { CARDS_TOPIC } from '../shared/capture/card';
import { SCROLL_TOPIC } from '../shared/capture/scroll';
import { CAPTURE_TOPIC } from '../shared/capture/types';
import { RULES_TOPIC } from '../shared/rules/types';
import { addShortcutMethods } from './methods/shortcuts';
import { ShortcutTasks } from './shortcuts/tasks';
import type { RecipeTool, RecipeTools } from '../shared/recipes/check';
import { addTidyMethods } from './methods/tidy';
import { toolRows } from './launcher/ordered';
import { addMacMethods } from './methods/mac';
import { addTweaksMethods } from './methods/tweaks';
import { InputMonitor, inputTapOf } from './input/monitor';
import { Tweaks } from './tweaks';
import { buttonMapperTweak } from './tweaks/buttonMapper';
import { dockClickTweak } from './tweaks/dockClick';
import { edgeSnapTweak } from './tweaks/edgeSnap';
import { fillScreenTweak } from './tweaks/fillScreen';
import { finderKeysTweak } from './tweaks/finderKeys';
import { holdToQuitTweak } from './tweaks/holdToQuit';
import { windowCyclerTweak } from './tweaks/windowCycler';
import { launcherTweaks } from './tweaks/launcher';
import { playKeyGuardTweak } from './tweaks/playKeyGuard';
import { scrollShapingTweak } from './tweaks/scrollShaping';
import { splitScrollTweak } from './tweaks/splitScroll';
import { comboKeyTweak, runHidutil } from './tweaks/comboKey';
import {
  clickChatterFilterTweak,
  keyChatterFilterTweak,
} from './tweaks/chatterFilters';
import { typedExpansionsTweak } from './tweaks/typedExpansions';
import { characterNamesTweak } from './tweaks/characterNames';
import { macosFromDarwin } from '../shared/tweaks/decide';
import { deepLinkFor } from '../shared/launcher/deepLink';
import { RECIPE_RUN_TOPIC } from '../shared/recipes/run';
import { TWEAKS_TOPIC, type NeedState } from '../shared/tweaks/types';
import { addDiagnosticsMethods } from './methods/diagnostics';
import { Diagnostics } from './diagnostics';
import { macOpen } from './diagnostics/open';
import {
  addMediaMethods,
  addPlayMethods,
  MediaPrepares,
  mediaSources,
} from './methods/media';
import { addNotedMethod } from './methods/noted';
import { addPictureMethods } from './methods/pictures';
import { addPdfMethods, type PdfMethods } from './methods/pdf';
import { addMeetingMethods } from './methods/meetings';
import { addRecordingMethods } from './methods/recordings';
import {
  addRecordingsLibraryMethods,
  TRANSCRIBE_TOOL,
} from './methods/recordingsLibrary';
import { addRecordingSearchMethods } from './methods/recordingSearch';
import { hearForSearch, sweepHeard } from './recordings/hearForSearch';
import { RecordingSources } from './recordings/saidSources';
import { addResultMethods } from './methods/results';
import { HistoryInFolder } from './folder/history';
import { addSessionMethods } from './methods/sessions';
import { addSettingsMethods } from './methods/settings';
import { addHomeLayoutMethods } from './methods/homeLayout';
import { addSignatureMethods } from './methods/signatures';
import { addSilenceMethods } from './methods/silences';
import { addCutWordsMethods } from './methods/cutWords';
import { FileWords, setFileWords } from './media/fileWords';
import { addStorageMethods } from './methods/storage';
import {
  addToolkitMethods,
  inUseWords,
  type RunNeeds,
  runNeeds,
} from './methods/toolkits';
import { addToolMethods } from './methods/tools';
import { addUsageMethods } from './methods/usage';
import { useMocks } from './mocks';
import { PdfDocs } from './pdf/docs';
import { pdfFound } from './pdf/facts';
import { PdfLooks } from './pdf/looks';
import { PdfOut } from './pdf/out';
import { PdfPictures } from './pdf/pictures';
import { pdfJobs } from './pdf/pool';
import { macPaper } from './pdf/print';
import { pdfReader } from './pdf/reader';
import { pdfSecrets } from './pdf/secrets';
import { reencodePng, serveSignatures, SignatureStore } from './pdf/signatures';
import { Player } from './player';
import { fitPicture, previewFile } from './preview';
import { StorageInventory } from './storage/inventory';
import { NEWER_NOTE, newerFiles } from './storage/kept';
import { finishWrites } from './storage/lastWrites';
import { recordAmong, SavedFiles } from './storage/savedFiles';
import { SessionStore } from './storage/sessions';
import { defaultSettings, SettingsStore } from './storage/settings';
import { ToolSettings } from './storage/tool-settings';
import { HomeLayoutStore } from './storage/home-layout';
import { refreshThumbnails } from './thumbnails';
import { OFFICE_CONVERT, RAW_PROGRAM } from './toolkits/catalog';
import { FEED, type FeedSource } from './toolkits/feed';
import { publishedParts } from './toolkits/publishedParts';
import { Toolkits } from './toolkits/service';
import {
  migrateLegacyFfmpeg,
  ToolkitMissingError,
  ToolkitStore,
  vendorToolkits,
} from './toolkits/store';
import { canWrite, inFolder, isInside } from './tools/outputFolder';
import { createUsageService } from './usage';
import { readUsageConfig } from './usage/config';
import { usageDir } from './usage/consent';
import { createUsageEmitter, type UsageEmitter } from './usage/emit';
import { countryOf } from './usage/send';
import { type ToolHandler, ToolQueue, programToolkits } from './tools/queue';
import { Recordings } from './tools/recordings';
import { MeetingRecorder } from './meetings/recorder';
import {
  LIBRARY_KBPS,
  RecordingsLibrary,
  takeChannels,
} from './recordings/library';
import { aacBitrate, afconvertArgs, runAfconvert } from './media/afconvert';
import { renameInfo } from './tools/renameInfo';
import type { OwnerKey } from '../shared/core/owner';
import { setAppProcesses } from './appProcesses';
import { downloadsUnderWay } from './lifecycle';
import type { WorkUnderWay } from './lifecycle/bundle';

/** Every tool's modules, as whoever runs the core finds them in tools/, or
 *  as a test gives them. */
export interface ToolModules {
  handlers: Map<string, ToolHandler>;
  options: Map<string, Options>;
  names: Map<string, string>;
  groups: Map<string, string>;
  accepts: Map<string, ToolInfo>;
  needs: Map<string, readonly HelperNeed[]>;
  requirements: Map<string, readonly ToolkitId[]>;
  readiness: ToolReadiness[];
  launches: Map<string, Launch>;
}

/** A Storage item's clearing, for the items only the app's window holds. */
type StorageAction = () => Promise<void> | void;

export interface ComposeOptions {
  /** Where Offlane keeps everything: the app's userData folder. */
  dataRoot: string;
  /** A packaged build: no demo links, mocks or vendor toolkits. */
  isPackaged: boolean;
  /** The computer toolkits are built for, as "darwin-arm64". */
  target: string;
  electron: CoreElectron;
  tools: ToolModules;
  /** Whether to run the launcher's service (macOS only, for now). */
  launcher: boolean;
  /** Whether the service starts with the core, with no screen in this
   *  process, as in the core's own process, where faces reach it through
   *  its methods. Otherwise it starts once a screen attaches. */
  launcherAlone?: boolean;
  /** Whether `owner` names a page that is open now, for the app's own
   *  pages; one on another connection counts as open until it closes. */
  pageOpen: (owner: OwnerKey) => boolean;
  /** How the app clears what only its window holds (Chromium's caches and
   *  the page's data), for Settings › Storage to list and clear in order. */
  appStorage?: Partial<Record<StorageItemId, StorageAction>>;
  /** What Erase All also removes outside the data folder: in a packaged
   *  core, the launcher's secret in the Keychain, made again at once. */
  eraseElsewhere?: () => Promise<void>;
  /** The system's temporary folder: recordings and pages taken out of PDFs
   *  are kept there. Tests give their own. */
  tempDir?: string;
  /** The signed feed of newer toolkit builds; none, none is asked for. */
  feed?: FeedSource | null;
  /** The process's environment, for the development switches. */
  env?: NodeJS.ProcessEnv;
  /** Has macOS show a file in Finder or open a link, in place of the
   *  system's own `open`: a test's, so none opens anything. */
  open?: (args: string[]) => Promise<void>;
  /** Where the launcher finds apps and files, in place of this Mac's own:
   *  a test server's fixtures. */
  launcherFinders?: LauncherFinders;
  /** Where the launcher's use is counted, in place of the core's own
   *  usage service: a test's, to see what would be counted. */
  launcherUsage?: Pick<LauncherUsageDeps, 'record' | 'panel'>;
  /** What the core says of pasting, and reads as selected, for the native
   *  launcher's screen, in place of its own native part: a test server's
   *  stand-in, so a launcher's tests don't hang on this Mac's settings. */
  launcherAccess?: () => ScreenNative | null;
  /** Passes a page of the main window to the app (the `app:open` event),
   *  for a launcher whose screen isn't the app's own: the core's process
   *  gives it. Without it every page goes to the screen as an effect. */
  openPageInApp?: (request: OpenRequest) => void;
}

/** The launcher's service, and how its screen joins it. */
export interface CoreLauncher {
  service: LauncherService;
  /**
   * The launcher's screen: what it shows, and how it carries out what the
   * service decides. The service turns on, if it is, once the first is
   * given; until then it shows nothing and holds no hotkey.
   */
  attach(face: LauncherFace, carryOut: CarryOut): void;
  /** What it is doing on its own, for the core's status. */
  activity(): LauncherActivity;
  /** Start at Login, as the screen of the moment registers it with macOS:
   *  whether it is on (null with no screen, or in development), turning it
   *  on, and being told each time a screen says how it stands. */
  startAtLogin: {
    state(): OpenAtLogin | null;
    turnOn(): void;
    onReported(listener: () => void): void;
  };
}

/**
 * The core's parts the app's own screen work still reaches directly while
 * both run in one process: the player and PDF pictures its protocols serve,
 * the jobs its Dock bar and quit question count, and the files a dialog or
 * the Finder is shown. Each goes once the app reaches the core by its
 * methods alone.
 */
export interface CoreLocal {
  manager: DownloadManager;
  tools: ToolQueue;
  settings: SettingsStore;
  player: Player;
  storage: StorageInventory;
  pdfPictures: PdfPictures;
  pdfLooks: PdfLooks;
  macCapabilities: MacCapabilities;
  /** An editor's file, from our own records (see methods/media.ts). */
  mediaOf: ReturnType<typeof mediaSources>;
}

export interface Core {
  registry: Registry;
  hub: EventHub;
  /** The grants AI apps and the command line connect by: their keys are
   *  checked here, and a revoked grant's connections are ended by
   *  whoever holds them (`onCut`). */
  grants: GrantStore;
  /** What AI apps did: give `record` to the socket's sessions as their
   *  `audit`, so each grant's calls are written down. */
  audit: AuditLog;
  launcher: CoreLauncher | null;
  local: CoreLocal;
  /** Starts the work that runs on its own: downloads, the Mac's answer,
   *  installs left unfinished, sweeps of old files. Once. */
  start(): void;
  /** Lets go of what every page on `connection` owned: PDFs, passwords,
   *  which runs it started, its tools' previews, recordings it was making
   *  (kept on disk). */
  forgetConnection(connection: string): void;
  /** Lets go of what one page owned: its page went. */
  forgetOwner(owner: OwnerKey): void;
  /** Stops it all, writing what is kept; resolves once done. Once. */
  shutdown(): Promise<void>;
  /** Asks the signed feed for newer toolkit builds again, as the core's own
   *  process does each day and when the app connects. */
  checkForUpdates(): Promise<void>;
  /** Work under way, and suspending what can carry on after a restart,
   *  for a restart onto a new version (see lifecycle/bundle.ts). */
  work: CoreWork;
  /** Counts the core's start, if the person shares usage data. */
  usage: Pick<UsageEmitter, 'coreStarted'>;
}

/** Work under way, as a restart onto a new version waits for it. */
export interface CoreWork {
  /** Tool runs queued or running, which end with the process; and
   *  downloads, toolkit installs and engine downloads, which resume. */
  underWay(): WorkUnderWay;
  /** Suspends downloads and installs as shutdown does, each to resume at
   *  the next start. */
  suspendResumable(): Promise<void>;
  /** Whether something the person is doing now runs here, which a pause
   *  would be felt in: Speak to Type listening, or a screen, meeting or
   *  page recording. */
  live(): boolean;
}

/** Every topic the core tells its hub, each a main window page's channel. */
export const CORE_TOPICS = [
  IPC.jobUpdated,
  IPC.jobRemoved,
  IPC.toolJobUpdated,
  IPC.toolJobRemoved,
  IPC.toolPreviewProgress,
  IPC.playbackProgress,
  IPC.toolkitsChanged,
  IPC.externalToolsChanged,
  IPC.sessionsChanged,
  ENGINE_IPC.changed,
  ENGINE_DOWNLOADS_IPC.changed,
  MAC_IPC.changed,
  USAGE_TOPIC,
  ACCOUNT_TOPIC,
] as const;

/** A download's status, as its session in History shows it. */
export function downloadStatus(status: JobStatus): SessionStatus {
  if (status === 'completed') return 'done';
  if (status === 'canceled') return 'cancelled';
  if (status === 'paused' || status === 'failed') return status;
  return 'running';
}

/** How long shutdown may take before whoever runs the core stops waiting. */
export const SHUTDOWN_MS = 8000;

/** How long shutdown waits for cancelled runs to delete what they had half
 *  made, leaving time for what is kept to be written within SHUTDOWN_MS. */
export const TOOLS_STOP_MS = 4000;

/** How long shutdown waits for what is kept to be written. */
export const WRITES_STOP_MS = 2000;

/** How long shutdown waits for the tweaks to stop. */
export const TWEAKS_STOP_MS = 1000;

/**
 * How the launcher opens a page of the main window. The app's own screen
 * (its launcher, on its connection or in this process) opens it as an
 * effect, as it always has. Any other screen, or none, could only bring
 * Offlane forward on whatever page it showed: the page goes to the app
 * itself, which is started for it if it isn't running. Which screen is the
 * one this call's effects go to, as they would be carried out, so a call
 * made from the app's own screen still gets its effect while another has
 * attached since. Without a way to reach the app, every page is an effect.
 */
export function pageToApp(
  screens: Pick<LauncherScreens, 'effectsKind'>,
  openPageInApp: ((request: OpenRequest) => void) | undefined,
): ((request: OpenRequest) => boolean) | undefined {
  if (!openPageInApp) return undefined;
  return (request) => {
    if (screens.effectsKind() === 'classic') return false;
    openPageInApp(request);
    return true;
  };
}

/** Each permission's state as the launcher knows it; none where there is
 *  no launcher, or it can't say yet. */
function permissionRows(
  state: () => { permissions: PermissionRow[] } | undefined,
): PermissionRow[] {
  try {
    return state()?.permissions ?? [];
  } catch {
    return [];
  }
}

/** A folder's real path, links followed; as given where it can't be
 *  found. */
function realOrSame(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** The Offlane folder's lines in the log: never a path. */
const folderLog = (line: string) => console.log(`[folder] ${line}`);

/** The names that give the person away in a log: their account's, their
 *  home folder's and their Mac's. */
function personNames(home: string): string[] {
  const names = [path.basename(home), hostname().split('.')[0] ?? ''];
  try {
    names.push(userInfo().username);
  } catch {
    // An account with no entry of its own: the home folder's name is it.
  }
  return [...new Set(names.filter((name) => name.length > 0))];
}

export function composeCore(options: ComposeOptions): Core {
  const { dataRoot: userData, isPackaged, target, electron } = options;
  const env = options.env ?? process.env;
  const temp = options.tempDir ?? tmpdir();
  const hub = new EventHub();
  const registry = new Registry();
  const toolModules = options.tools;

  // A file a newer Offlane saved is left as it is, and the person is told
  // once, whichever part finds the first, now or later.
  newerFiles.listen(() => electron.notifier.show({ ...NEWER_NOTE }, () => {}));

  /** The launcher's service, once made; tools ask it where to save. */
  let launcher: LauncherService | null = null;

  // The workers and the Mac helper that engines start the first time they
  // are needed, from the app's own binary; each is ended by stopAll, or at
  // once if it is first needed after that.
  const startedProcesses: (() => void)[] = [];
  let processesStopped = false;
  // Every worker comes from the core's own files, through one wrapper that
  // ends any still running when the core stops (./electron/fork.ts). This
  // file's folder is the built core's, or src/ from source.
  const workers = coreWorkers(electron.fork, { coreDir: __dirname });
  setAppProcesses({
    fork: workers.fork,
    onShutdown: (stop) => {
      if (processesStopped) stop();
      else startedProcesses.push(stop);
    },
    helper: helperBinaryPath({
      packaged: isPackaged,
      resourcesPath: electron.app.resourcesPath,
      // This file's folder: the built core's, or src/ from source.
      coreDir: __dirname,
    }),
    ...(electron.printWindows && {
      print: {
        windows: electron.printWindows,
        paper: () => macPaper(electron.app.locale()),
      },
    }),
  });

  /**
   * The native programs tools use aren't part of the app: they come in
   * toolkits, downloaded on demand into <userData>/toolkits (see
   * ./toolkits). A development build starts like a production one, with no
   * toolkit until it is installed, so the install prompts can be tried as a
   * user meets them. OFFLANE_USE_VENDOR=1 counts vendor/<os>-<arch>/bin,
   * from `npm run fetch-binaries`, as installed instead, so the tests need
   * no downloads.
   */
  const useVendor = !isPackaged && env.OFFLANE_USE_VENDOR === '1';
  const vendorBin = path.join(electron.app.appPath, 'vendor', target, 'bin');
  const toolkitStore = new ToolkitStore(
    path.join(userData, 'toolkits'),
    useVendor ? vendorToolkits(vendorBin) : {},
  );
  // yt-dlp was once in a Downloader toolkit. The app no longer ships or
  // downloads it, so a copy it downloaded earlier goes.
  for (const leftover of ['downloader', '.resume-downloader']) {
    rmSync(path.join(toolkitStore.root, leftover), {
      recursive: true,
      force: true,
    });
  }
  // A GPL FFmpeg installed before toolkits existed becomes the Media toolkit.
  migrateLegacyFfmpeg(path.join(userData, 'ffmpeg'), toolkitStore);
  // The camera RAW reader comes with the Media toolkit, where it does:
  // Batch Rename and the launcher read RAW files' details with it.
  setRawProgram(() => toolkitStore.findBinary('media', RAW_PROGRAM));
  const toolkits = new Toolkits({
    store: toolkitStore,
    target,
    feed: options.feed === undefined ? FEED : options.feed,
    // Not removed, or switched for another variant, under a job using it.
    inUse: (id) => toolkitInUse(id),
  });
  // A RAW file macOS can't open is made by LibRaw where the Media toolkit
  // has it; where it could but doesn't, the person is told to install or
  // update it. Looked up as each image job starts.
  setRawAccess(() => {
    try {
      return { program: toolkits.program('media', RAW_PROGRAM) };
    } catch (error) {
      if (error instanceof ToolkitMissingError) {
        return { offer: error.update ? 'update' : 'install' };
      }
      // No build of it for this Mac.
      return null;
    }
  });
  // Office files to PDF and back, through the Documents toolkit's program,
  // looked up for each conversion: while it isn't installed the tool is
  // told to offer it, and on a Mac it isn't built for, says so.
  setDocumentConverter(
    new ToolkitDocumentConverter({
      program: () => toolkits.program('documents', OFFICE_CONVERT),
    }),
  );

  // Demo links (https://demo.test/…) run predefined flows offline; see
  // ./engine/demo.ts. Development builds only.
  setDemo(!isPackaged);

  // Offline test mode (see ./mocks.ts); development builds only.
  const mocksDir = isPackaged ? undefined : env.OFFLANE_MOCKS;
  if (mocksDir) useMocks(mocksDir);

  // yt-dlp as the person installed it, and whether Download Video is on
  // (see ./engine/external.ts). The offline tests' fake yt-dlp, or with
  // OFFLANE_USE_VENDOR a development checkout's, is found first.
  const externalTools = new ExternalTools({
    file: path.join(userData, 'external-tools.json'),
    firstDirs: [
      ...(mocksDir ? [mocksDir] : []),
      ...(useVendor ? [path.join(vendorBin, 'yt-dlp'), vendorBin] : []),
    ],
  });

  const settings = new SettingsStore(
    path.join(userData, 'settings.json'),
    electron.app.downloads,
  );
  const manager = new DownloadManager({
    getBinaries: () => resolveBinaries(toolkitStore, externalTools),
    getSettings: () => settings.get(),
    workDir: path.join(userData, 'downloads'),
  });

  // The toolkits each tool needs, from its manifest.
  const { requirements, names: toolNames } = toolModules;

  // What this Mac can do, for the tools that use macOS itself: asked once as
  // the core starts and again when the app is come back to after a while;
  // their pages are told why one can't run, and their runs are refused.
  const macTools = [...toolModules.needs].map(([id, needs]) => ({
    id,
    name: toolNames.get(id) ?? id,
    needs,
  }));
  const macCapabilities = new MacCapabilities({
    // Through the helper; where there is none yet, the ask fails and this
    // Mac is unknown.
    ask: (signal) => runHelper('capabilities', {}, { signal }),
    onChange: (state) => {
      hub.emit(MAC_IPC.changed, macView(state, macTools));
      sendEngines();
      launcher?.macChanged();
    },
  });
  const macReason = (toolId: string) => {
    const tool = macTools.find((one) => one.id === toolId);
    return tool
      ? toolReason(tool.name, tool.needs, macCapabilities.current())
      : null;
  };

  // The downloaded engines' programs and models, each installed on its own.
  const installedEngines = new InstalledEngines({
    root: path.join(userData, 'engines'),
    target,
    // Not removed under a job using it.
    inUse: (id) => partInUse(id),
  });
  installedEngines.on('changed', () => sendEngines());
  // Whisper runs its installed program and model, each checked first.
  const whisper = new Whisper({
    file: (id, relative) => installedEngines.file(id, relative),
  });
  // Summarize's downloaded model, run through llama.cpp's programs, each
  // file checked against its hash before it is used.
  const llama = new LlamaEngine(QWEN, {
    file: (part, relative) => installedEngines.file(part, relative),
  });

  // The engines each tool with an Engine option offers, from what this Mac
  // can do and what is downloaded; handlers run their work through them.
  const engineTools = [...toolModules.options].flatMap(([id, toolOptions]) => {
    const found = engineOption(toolOptions);
    return found
      ? [{ id, name: toolNames.get(id) ?? id, area: found[1].area }]
      : [];
  });
  // Extract Text's downloaded engine, reading with the language files
  // downloaded, each checked against its hash before it is used.
  const tesseract = new Tesseract({ parts: installedEngines });
  // Translate's downloaded engine: Mozilla's, in a worker of its own, with
  // the directions published for it. A worker with nothing to do lets go
  // of its models when downloads change, so none removed stays loaded.
  const mozillaTranslation = new MozillaTranslation({
    published: publishedParts.flatMap((part) => {
      const direction =
        part.program === TRANSLATION_ENGINE ? partDirection(part.id) : null;
      return direction ? [direction] : [];
    }),
    installed: (id) => installedEngines.installed(id),
    start: () =>
      workers.fork(path.join(__dirname, 'translation-worker.cjs'), [], {
        serviceName: `${brand.productName} Translation`,
      }),
  });
  installedEngines.on('changed', () => mozillaTranslation.stopIfIdle());
  // The document converter, in a worker of its own, on its installed
  // program, checked against its hash before it runs. A worker with
  // nothing to do lets go of it when downloads change, so a build removed
  // or updated isn't kept.
  const pandocConverter = new PandocConverter({
    installed: (id) => installedEngines.installed(id),
    start: () =>
      workers.fork(path.join(__dirname, 'pandoc-worker.cjs'), [], {
        serviceName: `${brand.productName} Documents`,
      }),
  });
  installedEngines.on('changed', () => pandocConverter.stopIfIdle());
  setPandocConverter(pandocConverter);
  const subjectEngine = new SubjectEngine({
    file: (id, relative) => installedEngines.file(id, relative),
    verify: (id) => installedEngines.verify(id),
  });
  const engines = new Engines({
    tools: engineTools,
    mac: () => macCapabilities.current(),
    run: runHelper,
    // What is downloaded, and what could be, through the download sheet.
    part: (id) => installedEngines.part(id),
    // Qwen needs more memory than some Macs have.
    memory: () => totalmem(),
    installed: (id) => installedEngines.installedBytes(id),
    // The downloaded engines that can run, each on its installed files.
    downloaded: (id) =>
      id === 'birefnet-lite'
        ? subjectEngine.run
        : id === QWEN.model.part
          ? llama.run
          : id === 'tesseract'
            ? tesseract.run
            : id === 'mozilla-translation'
              ? mozillaTranslation.run
              : whisper.runner(id),
    // Tesseract reads the languages whose files are downloaded, and
    // Mozilla's engine translates between those of its models downloaded;
    // Whisper's are those it is defined with.
    languages: (id) =>
      id === 'tesseract'
        ? tesseract.languages()
        : id === 'mozilla-translation'
          ? mozillaTranslation.languages()
          : null,
    // FFmpeg comes in the Media toolkit, which Settings installs whole.
    toolkit: (id) => {
      const status = toolkits.list().find((one) => one.id === id);
      const offer =
        status?.offers.find((one) => one.default) ?? status?.offers[0];
      if (!status || (!status.installed && !offer)) return null;
      return {
        installed: status.installed ? (status.installed.size ?? 0) : null,
        offered: offer?.size ?? null,
      };
    },
  });
  setEngines(engines);
  // Translate's name, as its engines' reasons say it.
  const translateName = toolNames.get('translate') ?? 'Translate';
  // What the download sheet and Settings › Engines ask for, checked against
  // what the app knows before anything is fetched.
  const engineDownloads = new EngineDownloads({
    parts: installedEngines,
    catalog: publishedParts,
    tools: engineTools,
    offers: (toolId) => engines.offersFor(toolId),
  });
  engineDownloads.on('changed', () => sendEngineDownloads());
  // Told only when it has changed, as the engines are.
  let engineDownloadsSent = '';
  function sendEngineDownloads() {
    const view = engineDownloads.view();
    const said = JSON.stringify(view);
    if (said === engineDownloadsSent) return;
    engineDownloadsSent = said;
    hub.emit(ENGINE_DOWNLOADS_IPC.changed, view);
  }
  // Told only when it has changed: a toolkit's download says how it is
  // going many times a second, which changes no engine until it is done.
  let enginesSent = '';
  function sendEngines() {
    // Settings › Engines follows the same changes: downloads, and the Mac.
    sendEngineDownloads();
    const view = engines.view();
    const said = JSON.stringify(view);
    if (said === enginesSent) return;
    enginesSent = said;
    hub.emit(ENGINE_IPC.changed, view);
  }

  // Captures and recordings of the screen are kept here (see below), and
  // deleted with everything beside them.
  const captureFolder = path.join(userData, 'captures');
  const inCaptures = inFolder(captureFolder);
  // What is pasted or recorded is kept in the temporary folder a while:
  // never saved beside, by a tool's run or a recipe's.
  const keptAWhile = (dir: string) =>
    isInside(dir, tmpdir()) || isInside(dir, realpathSync(tmpdir()));

  // Which Offlane folder is in use, for every part that keeps out of it:
  // none until the folder's owner is started and says where it is.
  const offlaneFolder = new OfflaneFolderInUse();

  // Every other tool's jobs, run by the handlers in tools/.
  const tools = new ToolQueue({
    handlers: toolModules.handlers,
    getFfmpeg: () => resolveFfmpeg(toolkitStore),
    requirements,
    assertToolkits: (ids) => toolkits.assertInstalled(ids),
    program: (toolkit, name) => toolkits.program(toolkit, name),
    getOutputDir: () => settings.get().downloadDir,
    // Beside the file run on, if the person chose that in Settings ›
    // Launcher.
    savePlace: () => launcher?.store.getSettings().saveResults ?? 'folder',
    // What is pasted or recorded is kept in the temporary folder a while:
    // never saved beside.
    temporary: keptAWhile,
    // What is saved beside a capture or a recording would be deleted with
    // it: saved in the save folder instead, as the job then says.
    cleared: inCaptures,
    // Batch Rename leaves the Offlane folder alone.
    leftAlone: offlaneFolder.leftAlone,
    // Finished runs, still listed after a restart, as downloads are.
    file: path.join(userData, 'tools', 'jobs.json'),
    // Refused where this Mac can't run the tool, or hasn't the language.
    macReason,
    macChoices: () => macChoices(macCapabilities.current()),
    // Refused unless the engine chosen can run.
    engineOffers: (toolId) => engines.offersFor(toolId),
    // What hears Burn In Subtitles' speech, whose languages it is checked
    // against.
    areaEngine: (toolId, area) =>
      engines.first(area, toolNames.get(toolId) ?? toolId),
  });

  // What each queued or running job needs, so that no toolkit or engine
  // part it uses is removed, or switched for another variant, under it; an
  // update keeps the old build until no job needs it (see
  // methods/toolkits.ts).
  function runsInUse(): RunNeeds[] {
    return runNeeds(tools.underWay(), {
      nameOf: (toolId) => toolNames.get(toolId),
      requires: (toolId) => requirements.get(toolId) ?? [],
      catalog: publishedParts,
    });
  }
  function toolkitInUse(id: ToolkitId): string | null {
    return inUseWords(runsInUse().filter((run) => run.toolkits.includes(id)));
  }
  function partInUse(id: string): string | null {
    return inUseWords(runsInUse().filter((run) => run.parts.includes(id)));
  }
  const sweepOldBuilds = () => {
    toolkits
      .sweep()
      .catch((error) => console.error('[toolkits] sweeping failed:', error));
    installedEngines
      .sweep()
      .catch((error) => console.error('[engines] sweeping failed:', error));
  };
  tools.on('job-updated', (job) => {
    if (job.status !== 'queued' && job.status !== 'running') sweepOldBuilds();
  });

  // The settings each tool was last run with, of those it says are worth
  // remembering: run again from the launcher with them.
  const toolSettings = new ToolSettings(
    path.join(userData, 'tool-settings.json'),
    {
      launchOf: (toolId) => toolModules.launches.get(toolId),
      optionsOf: (toolId) => tools.optionsOf(toolId),
    },
  );

  // Home's layout, as the app passes it on: kept with this Mac's own
  // settings in the Offlane folder.
  const homeLayout = new HomeLayoutStore(
    path.join(userData, 'home-layout.json'),
  );

  // Tool sessions, listed in History and opened again from there. A
  // password typed in a tool is never saved with one.
  const sessions = new SessionStore(path.join(userData, 'sessions.db'), {
    secretKeys: (toolId) => secretKeys(toolModules.options.get(toolId) ?? {}),
  });
  const sessionsChanged = () => hub.emit(IPC.sessionsChanged, null);
  // History's copy in the Offlane folder, joined once a folder is in use;
  // removing and clearing go through it until then too.
  const history = new HistoryInFolder({
    store: sessions,
    home: electron.app.home,
    changed: sessionsChanged,
    log: (line) => console.log(`[folder] ${line}`),
  });

  // Saved signatures, sealed with a key the Keychain wraps.
  const signatures = new SignatureStore({
    dir: path.join(userData, 'signatures'),
    sealer: electron.keychain,
    reencode: reencodePng,
  });
  // Tools' runs read signatures' pictures from it too, as Sign PDF does.
  serveSignatures(signatures);

  // Plays finished downloads in the app, rewrapping or re-encoding what
  // Chromium can't play as it is.
  const ffmpegTools = () => {
    const found = resolveFfmpeg(toolkitStore);
    return found ? { ffmpeg: found.ffmpeg, ffprobe: found.ffprobe } : null;
  };
  const preview = (file: string) => previewFile(ffmpegTools(), file);
  const player = new Player({
    getFfmpeg: ffmpegTools,
    cacheDir: path.join(userData, 'playback'),
    onProgress: (progress) => hub.emit(IPC.playbackProgress, progress),
  });

  // Every change to a toolkit (progress, install, removal) is told.
  toolkits.on('changed', (list) => {
    hub.emit(IPC.toolkitsChanged, list);
    sendEngines();
    // An engine downloaded or removed: what the launcher holds may run now.
    launcher?.macChanged();
  });
  externalTools.on('changed', (status) =>
    hub.emit(IPC.externalToolsChanged, status),
  );

  // How each run last stood, so its session in History is only updated
  // when that changes, not on every tick of progress.
  const runStatuses = new Map<string, SessionStatus>();
  const recordRun = (id: string, status: SessionStatus) => {
    if (runStatuses.get(id) === status) return;
    runStatuses.set(id, status);
    try {
      // Where its results are, kept with its session for History on
      // another Mac, before the end that saves the session's day.
      if (status === 'done') {
        const output = manager.get(id)?.outputPath;
        sessions.setResults(id, output ? [output] : tools.outputsOf(id));
      }
      if (sessions.setJobStatus(id, status)) sessionsChanged();
      // A tool's run that worked and saved nothing, as a file already as
      // small as it gets: History says so, once all of its session's have.
      if (
        status === 'done' &&
        tools.savedNothing(id) &&
        sessions.noteNothingSaved(id)
      ) {
        sessionsChanged();
      }
    } catch (error) {
      console.error('[sessions] status update failed:', error);
    }
  };

  // Downloads' and tools' progress is told as it happens.
  manager.on('job-updated', (job) => {
    hub.emit(IPC.jobUpdated, job);
    recordRun(job.id, downloadStatus(job.status));
  });
  manager.on('job-removed', (id) => hub.emit(IPC.jobRemoved, id));
  tools.on('job-updated', (job) => {
    hub.emit(IPC.toolJobUpdated, job);
    recordRun(
      job.id,
      job.status === 'queued' ? 'running' : (job.status as SessionStatus),
    );
  });
  tools.on('job-removed', (id) => hub.emit(IPC.toolJobRemoved, id));

  /** What finished downloads, tools' runs and recipes saved, told from a
   *  person's own file put under the same name since. */
  const saved = new SavedFiles(() => [
    ...manager.savedRecords(),
    ...tools.savedRecords(),
  ]);

  // Everything Offlane keeps on this computer, for Settings › Storage, and
  // how each kind is cleared: always by the part that owns it. The packaged
  // app's bundle id (see shared/brand.ts).
  const { home } = electron.app;
  const inventory = new StorageInventory({
    userData,
    home,
    saveFolder: () => settings.get().downloadDir,
    savedFiles: () => saved.untouched(),
    offlaneFolder: () => offlaneFolder.now()?.root ?? null,
    systemFiles:
      process.platform === 'darwin'
        ? [
            path.join(
              home,
              'Library',
              'Preferences',
              `${brand.appBundleId}.plist`,
            ),
            path.join(
              home,
              'Library',
              'Saved Application State',
              `${brand.appBundleId}.savedState`,
            ),
            electron.app.logs,
          ]
        : [electron.app.logs],
    actions: {
      // What was saved for the person goes to the Trash, never straight to
      // deletion, and the downloads that went come off the list.
      'saved-files': async () => {
        const files = await saved.moveToTrash((file) =>
          electron.shell.trashItem(file),
        );
        for (const job of manager.list()) {
          if (job.outputPath && files.includes(job.outputPath)) {
            manager.remove(job.id);
          }
        }
      },
      toolkits: async () => {
        for (const toolkit of toolkits.list()) {
          if (toolkit.installed?.source === 'user') {
            await toolkits.remove(toolkit.id);
          }
        }
      },
      // Says, when a folder is in use, that its copy goes too.
      history: () => history.clear(),
      'download-list': () => manager.clearFinished(),
      'tool-results': () => tools.clearFinished(),
      'unfinished-downloads': () => manager.discardUnfinished(),
      ...(options.launcher && {
        launcher: () => launcher?.reset(),
        'clipboard-history': () => launcher?.clearClipboard(),
      }),
      settings: async () => {
        // Every tweak is off again, and stops.
        await tweaks.reset();
        settings.reset();
        // Which folder the Recordings Library is, and its microphone. The
        // recordings are the person's own files, and stay.
        recordingsLibrary.forget();
        externalTools.reset();
        toolSettings.clear();
        // Home goes back to how it first was.
        homeLayout.clear();
      },
      signatures: () => signatures.erase(),
      lookups: () => manager.clearProbeCache(),
      playback: () => player.clearCache(),
      // Chromium's caches and the page's data are the app's, cleared by it.
      ...options.appStorage,
    },
  });

  /** Recordings made in the page, kept in the system's temporary folder
   *  until a tool has run on them (see tools/recordings.ts). */
  const recordings = new Recordings(path.join(temp, 'offlane-recordings'));

  /** The Recordings Library: the recordings in a folder the person chose
   *  (see recordings/library.ts). A take is kept there as an M4A made by
   *  afconvert, macOS's own, so recording needs nothing downloaded. */
  const recordingsLibrary = new RecordingsLibrary({
    file: path.join(userData, 'recordings-library.json'),
    ffmpeg: () => ffmpegTools()?.ffmpeg ?? null,
    convert: async (input, output, signal) => {
      try {
        await runAfconvert(
          afconvertArgs(
            input,
            output,
            'M4A',
            aacBitrate(LIBRARY_KBPS, await takeChannels(input)),
          ),
          signal,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        throw new Error('macOS couldn’t convert the recording.');
      }
    },
  });

  /** Where Search Recordings finds words: the library's transcripts, and
   *  files transcribed in History; a recording with none is heard only
   *  where the person asked for that (see recordings/saidSources.ts). */
  const heardDir = path.join(temp, 'offlane-search-sound');
  sweepHeard(heardDir).catch(() => {});
  const recordingWords = new RecordingSources({
    library: recordingsLibrary,
    runs: tools,
    transcribe: hearForSearch({
      ffmpeg: () => ffmpegTools()?.ffmpeg ?? null,
      // The tests' hidden mode hears nothing.
      engines:
        env.OFFLANE_HIDDEN === '1'
          ? null
          : {
              offers: () => engines.offers('speech', 'Search Recordings'),
              transcribe: (id, input, runOptions) =>
                engines.run(
                  'speech',
                  id,
                  { command: 'transcribe', input },
                  runOptions,
                ),
            },
      settings: () => {
        const chosen = launcher?.store.getSettings();
        return {
          engine: chosen?.speakToTypeEngine ?? null,
          vocabulary: chosen?.speakToTypeVocabulary ?? [],
        };
      },
      locale: () => electron.app.locale(),
      dir: heardDir,
    }),
  });

  /** Record Meeting: the microphone and the Mac's sound as one take, kept
   *  in the Recordings Library with a transcript beside it, written by the
   *  speech engines Speak to Type uses, with its engine and vocabulary
   *  (see meetings/recorder.ts). */
  const meetings = new MeetingRecorder({
    recordings,
    library: recordingsLibrary,
    saveFile: (file, info) => saveFile(file, info),
    // The tests' hidden mode hears nothing.
    engines:
      env.OFFLANE_HIDDEN === '1'
        ? null
        : {
            offers: () => engines.offers('speech', 'Record Meeting'),
            transcribe: (id, input, runOptions) =>
              engines.run(
                'speech',
                id,
                { command: 'transcribe', input },
                runOptions,
              ),
          },
    settings: () => {
      const chosen = launcher?.store.getSettings();
      return {
        engine: chosen?.speakToTypeEngine ?? null,
        vocabulary: chosen?.speakToTypeVocabulary ?? [],
      };
    },
    locale: () => electron.app.locale(),
    dir: path.join(temp, 'offlane-meetings'),
    changed: (state) => {
      // Nothing is read aloud over a recording.
      if (state.recording) launcher?.interruptReading();
      hub.emit(MEETING_TOPIC, state);
    },
    line: (line) => hub.emit(MEETING_LINE_TOPIC, line),
  });

  /** Tools' previews (see ToolQueue.preview), each deleted once the page
   *  has it, or once nobody will fetch it; anything left from before is
   *  cleared at launch. */
  const previewDir = path.join(userData, 'previews');
  rmSync(previewDir, { recursive: true, force: true });

  // PDFs open on the main window's pages, named there by id (see
  // pdf/docs.ts). The reader that opens them starts on first use. Their
  // pages' pictures are served over pdf:// (see pdf/pictures.ts), and
  // dropped with them.
  const pdfDocs: PdfDocs = new PdfDocs({
    reader: pdfReader,
    resolve: (token) => sessions.filePath(token),
    changed: (id) => {
      pdfPictures.forget(id);
      pdfLooks.forget(id);
    },
    secrets: pdfSecrets(),
  });
  const pdfPictures = new PdfPictures({
    docs: () => pdfDocs,
    reader: pdfReader,
  });
  // How making one smaller would come out, looked at in a job of its own.
  const pdfLooks = new PdfLooks({
    docs: () => pdfDocs,
    passwordOf: (owner, id) => pdfSecrets().forDoc(owner, id),
    jobs: pdfJobs,
  });
  // Pages dragged or copied out of a PDF screen, as a PDF made first in
  // the temporary folder and kept there a day.
  const pdfOut = new PdfOut({
    docs: () => pdfDocs,
    passwordOf: (owner, id) => pdfSecrets().forDoc(owner, id),
    jobs: pdfJobs,
    dir: path.join(temp, 'offlane-pages'),
  });

  // The methods: one table, which the app's pages and, later, every other
  // client reach, each limited to what it may do.

  // Downloads.
  // A video's own picture from the site it came from, fetched and inlined
  // here (the page may only show inline images), once per address.
  const thumbnails = new Map<string, Promise<string | null>>();
  const siteThumbnail = (url: string) => {
    let image = thumbnails.get(url);
    if (!image) {
      image = fetchThumbnail(url, settings.get().proxy).catch(() => null);
      thumbnails.set(url, image);
    }
    return image;
  };
  /**
   * The site's picture for a file, if it was downloaded, or made by a tool
   * (or several, one after another) from a file that was: so a muted or
   * compressed download shows the video's own thumbnail, not a frame.
   */
  const sourceThumbnail = async (
    file: string,
    depth = 0,
  ): Promise<string | null> => {
    const download = manager
      .list()
      .find((job) => job.status === 'completed' && job.outputPath === file);
    if (download?.thumbnail) return siteThumbnail(download.thumbnail);
    const input = tools.inputOf(file);
    return input && depth < 10 ? sourceThumbnail(input, depth + 1) : null;
  };
  addDownloadMethods(registry, {
    manager,
    ytdlpReady: () => void externalTools.forJob(),
    siteThumbnail,
    previewFile: preview,
  });

  // Settings, and what each tool was last run with.
  addSettingsMethods(registry, {
    settings,
    browsers: () => installedBrowsers(),
    toolSettings,
  });
  addHomeLayoutMethods(registry, { homeLayout });

  // Tools, their jobs and recordings: a page names its files by tokens or
  // as the person dropped or picked them.
  const saveFile = (
    file: string,
    info: { name: string; size: number; type: string },
  ) => sessions.addFile(file, info);
  const fileOfToken = (token: string) => sessions.filePath(token);
  const mediaFrom = {
    fileOfToken,
    queue: tools,
    download: (id: string) => manager.get(id),
  };
  const mediaOf = mediaSources(mediaFrom);
  const toolCatalog = {
    about: (toolId: string) => {
      const name = toolNames.get(toolId);
      const info = toolModules.accepts.get(toolId);
      return name
        ? {
            name,
            group: toolModules.groups.get(toolId) ?? '',
            accepts: info?.accepts ?? [],
            ...(info?.extensions && { extensions: info.extensions }),
          }
        : undefined;
    },
    macReason: (toolId: string) => macReason(toolId)?.words ?? null,
    missingToolkit: (toolId: string) => {
      const missing = (requirements.get(toolId) ?? []).find(
        (id) => !toolkits.isInstalled(id),
      );
      return missing ? toolkitNames[missing] : null;
    },
  };
  // An AI app names its files by path, inside the folders it was given,
  // and its results go in its own folder inside the save folder, whether it
  // runs a tool or a recipe. Grants are looked up as each run is asked for,
  // by which time those below are loaded.
  const grantFiles = {
    grantOf: (id: string) => grants.active(id),
    home,
    userData,
    offlaneFolder: () => offlaneFolder.now(),
    saveDir: () => settings.get().downloadDir,
    writable: canWrite,
  };
  addToolMethods(registry, {
    queue: tools,
    catalog: toolCatalog,
    fileOfToken,
    download: (id) => manager.get(id),
    secrets: pdfSecrets(),
    noteSettings: (toolId, values) => toolSettings.note(toolId, values),
    // The handler asks with the same reader, so the list and the job read
    // each photo's date the same way.
    renameInfo: (files) => renameInfo(files, { reader: offeredRawReader() }),
    // Looked up as each run is asked for, by which time the grants below
    // are loaded.
    grantOf: (id) => grants.active(id),
    grantFiles,
  });
  const jobMethods = addJobMethods(registry, {
    queue: tools,
    pageOpen: options.pageOpen,
    saveFile,
    fileOfToken,
    mediaFile: (ref) => mediaOf(ref).file,
    previewFile: preview,
    sourceThumbnail,
    previewProgress: (_owner, progress) =>
      hub.emit(IPC.toolPreviewProgress, progress),
    previewDir,
  });
  addRecordingMethods(registry, {
    recordings,
    saveFile,
    systemAudioReason: () => systemAudioReason(electron.app.systemVersion()),
  });
  addRecordingsLibraryMethods(registry, {
    library: recordingsLibrary,
    recordings,
    saveFile,
  });
  addMeetingMethods(registry, { meetings });

  // Sessions in History, and the files the page was given, named by tokens
  // from then on.
  addSessionMethods(registry, {
    sessions,
    previewFile: preview,
    changed: sessionsChanged,
    history,
  });

  // An editor's frames, waveform and audio tracks.
  addMediaMethods(registry, {
    ...mediaFrom,
    ffmpeg: () => ffmpegTools()?.ffmpeg ?? null,
    ffprobe: () => ffmpegTools()?.ffprobe ?? null,
  });
  // Where Cut Silences would cut a file, for its page.
  const silenceReads = addSilenceMethods(registry, {
    ...mediaFrom,
    ffmpeg: () => ffmpegTools()?.ffmpeg ?? null,
  });
  // The words Cut by Words cuts by: kept beside a library recording, or
  // heard as Search Recordings hears one, once the person asks.
  const cutWordsDir = path.join(temp, 'offlane-cut-words-sound');
  sweepHeard(cutWordsDir).catch(() => {});
  const fileWords = new FileWords({
    libraryFolder: () => recordingsLibrary.state().folder,
    ffmpeg: () => ffmpegTools()?.ffmpeg ?? null,
    // The tests' hidden mode hears nothing.
    engines:
      env.OFFLANE_HIDDEN === '1'
        ? null
        : {
            offers: () => engines.offers('speech', 'Cut by Words'),
            transcribe: (id, input, runOptions) =>
              engines.run(
                'speech',
                id,
                { command: 'transcribe', input },
                runOptions,
              ),
          },
    settings: () => {
      const chosen = launcher?.store.getSettings();
      return {
        engine: chosen?.speakToTypeEngine ?? null,
        vocabulary: chosen?.speakToTypeVocabulary ?? [],
      };
    },
    locale: () => electron.app.locale(),
    dir: cutWordsDir,
  });
  setFileWords(fileWords);
  addCutWordsMethods(registry, { ...mediaFrom, words: fileWords });
  // Playing a file: made playable here, served by whoever shows it. What a
  // page or connection waited for stops when it goes, unless another waits.
  const prepares = new MediaPrepares(player);
  addPlayMethods(registry, {
    ...mediaFrom,
    pageOpen: options.pageOpen,
    prepares,
  });
  // A picture an editor shows whole. Its copies go with the playback ones.
  addPictureMethods(registry, {
    ...mediaFrom,
    cacheDir: path.join(userData, 'playback', 'pictures'),
  });
  // What was noted of a screen recording, for the page that shows it.
  addNotedMethod(registry, mediaFrom);

  // A result's files, and moving them to the Trash.
  addResultMethods(registry, {
    queue: tools,
    downloadFile: (id) => {
      const job = manager.get(id);
      return job?.status === 'completed' ? job.outputPath : undefined;
    },
    recordOf: (source, id) => {
      if (source === 'tool') return tools.savedRecordOf(id);
      const job = manager.get(id);
      return job?.outputPath === undefined
        ? undefined
        : recordAmong(manager.savedRecords(), {
            file: job.outputPath,
            since: job.createdAt,
            until: job.updatedAt,
          });
    },
    saved,
    trash: (file) => electron.shell.trashItem(file),
    forget: (source, id) =>
      source === 'tool' ? tools.remove(id) : void manager.remove(id),
  });

  // Toolkits and yt-dlp: a toolkit is named by id, and a variant from its
  // offers; where it is downloaded from is the catalog's business.
  addToolkitMethods(registry, {
    toolkits,
    externalTools,
    // An install put down for a restart starts again by itself next time:
    // the person didn't cancel it, so it isn't counted as cancelled.
    usage: {
      toolkit: (id, action, outcome) => {
        if (!installsSuspended) usageEvents.toolkit(id, action, outcome);
      },
    },
  });

  // Settings › Storage.
  addStorageMethods(registry, {
    storage: inventory,
    eraseElsewhere: options.eraseElsewhere,
    eraseUsage: () => usage.erase(),
    eraseAccount: () => account.erase(),
    offlaneFolder: {
      now: () => offlaneFolder.now(),
      // History is told once the folder is let go of, so it no longer
      // says that clearing it clears the folder's copy too.
      stopUsing: async () => {
        await offlaneFolder.stopUsing();
        if (!offlaneFolder.now()) history.leave();
      },
      trash: (dir) => electron.shell.trashItem(dir),
    },
  });

  // Sharing anonymous usage data: off until the person turns it on, and
  // not there at all unless this is a packaged app that was built with
  // somewhere to send to. A run from source and the tests' hidden mode
  // never read the file, so they can never send.
  const usage = createUsageService({
    dir: usageDir(userData),
    config: async () =>
      isPackaged && env.OFFLANE_HIDDEN !== '1'
        ? readUsageConfig(electron.app.resourcesPath)
        : null,
    fetch: (url, init) => fetch(url, init),
    now: () => Date.now(),
    timers: {
      // A send that is waiting never keeps the core from ending.
      set: (run, ms) => setTimeout(run, ms).unref(),
      clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
    },
    about: () => {
      const locale = electron.app.locale();
      const osVersion = electron.app.systemVersion();
      return {
        properties: {
          app_version: electron.app.version(),
          core_version: coreVersion,
          macos: osVersion.split('.')[0],
          arch: process.arch,
          locale,
        },
        // The Region the person set for their Mac, never where they are.
        country: countryOf(locale),
        osVersion,
        language: locale,
      };
    },
    onState: (state) => hub.emit(USAGE_TOPIC, state),
  });
  addUsageMethods(registry, { usage });

  // The person's Offlane account. Sign-in is off unless this run turns it
  // on, and while it is off nothing is made: no file, timer or request.
  // The refresh token is sealed with the Keychain's key and kept in the
  // account's own folder, which only this service writes.
  const account = createAccountService({
    config: cloudConfig(isPackaged, env),
    dir: path.join(userData, ACCOUNT_DIR),
    sealer: electron.keychain,
    fetch: (url, init) => fetch(url, init),
    // What this Mac's entry in the person's devices says of it.
    device: () => ({
      os: `macOS ${electron.app.systemVersion()}`,
      arch: process.arch,
      appVersion: electron.app.version(),
      coreVersion,
    }),
    onState: (state) => hub.emit(ACCOUNT_TOPIC, state),
  });
  addAccountMethods(registry, { account });
  electron.onWake(() => account.wake());
  // What the core sees for itself: its start, each tool's run as it ends,
  // and toolkits installed or removed. Not while the core stops: what ends
  // then, the person didn't end.
  let usageQuiet = false;
  let installsSuspended = false;
  const usageEvents = createUsageEmitter({ usage, quiet: () => usageQuiet });
  tools.on('run-ended', (run) => usageEvents.toolRun(run));

  // What tools' pages are told of this Mac. A speech language from Apple,
  // through macOS's engine, only when a person presses Download for it;
  // then this Mac is asked again.
  addMacMethods(registry, {
    capabilities: macCapabilities,
    tools: macTools,
    speechLanguages: new SpeechLanguages({
      languages: () =>
        macChoices(macCapabilities.current())['speech-languages'] ?? [],
      install: (language) =>
        engines
          .run('speech', MACOS, {
            command: 'speech-language',
            input: { language, install: true },
          })
          .then((answer) => answer.status),
      ended: () => macCapabilities.refresh(),
    }),
  });

  // Diagnostics and feedback: a file of the logs with everything personal
  // taken out, saved in Downloads and shown in Finder, and an email opened
  // in the person's own email app. Nothing is sent from here.
  addDiagnosticsMethods(registry, {
    diagnostics: new Diagnostics({
      logs: electron.app.logs,
      folder: () => electron.app.downloads,
      facts: () => ({
        app: electron.app.version(),
        core: coreVersion,
        macOS: electron.app.systemVersion(),
        chip: cpus()[0]?.model ?? '',
        permissions: permissionRows(() => launcher?.settings.state()),
      }),
      names: () => personNames(electron.app.home),
      open: options.open ?? macOpen,
    }),
  });

  // The engines each tool offers, for its Engine option.
  addEngineMethods(registry, { engines, downloads: engineDownloads });

  // Saved signatures, for signing PDFs.
  addSignatureMethods(registry, { store: signatures });

  // The grants the person made for AI apps, managed from the app alone.
  const grants = new GrantStore({
    file: path.join(userData, 'core', 'grants.json'),
    knownTool: (id) => toolModules.names.has(id),
  });
  addGrantMethods(registry, { store: grants });

  // What each AI app did, a month of it, read by the app alone.
  const audit = new AuditLog({
    file: path.join(userData, 'core', 'audit.db'),
    log: (message) => console.error(`[audit] ${message}`),
  });
  addAuditMethods(registry, { log: audit });

  // Open PDFs, named by id, each its owner's.
  const pdfMethods: PdfMethods = addPdfMethods(registry, {
    docs: pdfDocs,
    secrets: pdfSecrets(),
    pictures: pdfPictures,
    looks: pdfLooks,
    out: pdfOut,
    locale: () => electron.app.locale(),
  });

  // The one system-wide input monitor: features that watch keys give it
  // their rules. Its tap starts only once one does, with macOS allowing it.
  const input = new InputMonitor({ tap: () => inputTapOf(launcherNative()) });
  // Tweaks: which are on, and running those that are. What macOS allows is
  // read as the launcher knows it, and Input Monitoring from the tap;
  // what can't be read counts as not allowed, so nothing runs on a guess.
  const launcherNeeds = ['accessibility', 'bluetooth', 'screen-recording'];
  const tweaks = new Tweaks({
    file: path.join(userData, 'tweaks.json'),
    need: (need): NeedState => {
      if (need === 'input-monitoring') {
        const status = input.status();
        if (!status.available) return 'unknown';
        return status.access.listen ? 'granted' : 'missing';
      }
      if (!launcherNeeds.includes(need)) return 'unknown';
      let state: PermissionRow['state'] | undefined;
      try {
        state = launcher?.permissions().find((row) => row.name === need)?.state;
      } catch {
        state = undefined;
      }
      if (state === 'granted') return 'granted';
      return state === 'denied' || state === 'unasked' ? 'missing' : 'unknown';
    },
    // Only as the person turns a tweak on: macOS asks the first time, and
    // after that System Settings opens where it is changed.
    ask: async (need) => {
      if (need === 'input-monitoring') input.ask('listen');
      else if (launcherNeeds.includes(need)) {
        await launcher?.settings.requestPermission(need);
      }
    },
    macos: () =>
      process.platform === 'darwin' ? macosFromDarwin(release()) : null,
    input,
    changed: () => hub.emit(TWEAKS_TOPIC, null),
  });
  // The tweaks the core runs itself, each through the one input monitor.
  tweaks.add(playKeyGuardTweak({ native: launcherNative }));
  tweaks.add(splitScrollTweak());
  tweaks.add(scrollShapingTweak());
  // Dock Click Hides hides the app in front as the launcher's app commands
  // do, through the native part.
  tweaks.add(dockClickTweak({ native: launcherNative }));
  // Button Mapper runs the launcher's commands as their links do, so only
  // one that may run from outside it runs, and none while it is off.
  tweaks.add(
    buttonMapperTweak({
      native: launcherNative,
      run: async (itemId) => {
        if (!launcher) throw new Error('The launcher isn’t running');
        await launcher.deepLink(deepLinkFor(itemId));
      },
    }),
  );
  // Combo Key, whose ✦ the launcher shows in hotkeys while it runs. In the
  // tests' hidden mode macOS's key mappings are never touched.
  const comboKey = comboKeyTweak({
    hidutil:
      env.OFFLANE_HIDDEN === '1'
        ? () => Promise.reject(new Error('Hidden mode'))
        : runHidutil,
    native: launcherNative,
  });
  tweaks.add(comboKey);
  tweaks.add(keyChatterFilterTweak());
  tweaks.add(clickChatterFilterTweak());
  // Finder Keys reads the clipboard, never writes it: a picture is saved
  // as a file, and files are moved by Finder itself.
  tweaks.add(
    finderKeysTweak({ native: launcherNative, clipboard: electron.clipboard }),
  );
  addTweaksMethods(registry, { tweaks });

  // Captures of the screen, taken by the Mac helper into a folder of their
  // own, and deleted after seven days unless saved. Offlane's own windows
  // are never in one. Screen Recording is read and asked for as the
  // launcher does.
  const captureStore = new CaptureStore(captureFolder);
  const captures = new Captures({
    store: captureStore,
    helper: runHelper,
    screenRecording: () => launcherNative()?.screenRecordingAccess?.() === true,
    askScreenRecording: async () => {
      await launcher?.settings.requestPermission('screen-recording');
    },
    leaveOut: [brand.appBundleId],
    onTaken: (capture) => {
      hub.emit(CAPTURE_TOPIC, capture);
      captureCards.taken(capture);
    },
    onGone: (ids) => captureCards.forget(ids),
    // A scrolling capture: Offlane scrolls for the person only with
    // Accessibility, which is asked for when they first want it to.
    scrolling: {
      watch: (request, listener) =>
        watchHelper(
          { program: appHelperProgram },
          'capture-scroll',
          listener,
          request,
        ),
      askAccessibility: async () => {
        await launcher?.settings.requestPermission('accessibility');
      },
    },
    onScrolling: (progress) => hub.emit(SCROLL_TOPIC, progress),
  });
  // A card for each capture, to send it on; the launcher, while it is on,
  // opens Mark Up, holds it for a tool or runs a recipe on it.
  const captureCards = new CaptureCards({
    captures,
    publish: (stack) => hub.emit(CARDS_TOPIC, stack),
    launcher: () =>
      launcher && {
        send: (how, file) => launcher!.sendCapture(how, file),
      },
    readText: pictureReader(),
    saveFolder: async () =>
      screenshotsFolder(await readCaptureLocation(), electron.app.home),
    // A run on a capture is followed where it runs, so its card learns how
    // it ended whatever the launcher forgets meanwhile.
    runs: {
      job: (id) => tools.list().find((job) => job.id === id),
      outputsOf: (id) => tools.outputsOf(id),
      recipe: (id) => launcher?.recipeRuns.get(id) ?? undefined,
      inputsOf: (id) => tools.inputsOf(id),
      recipeInputsOf: (id) => launcher?.recipeRuns.inputsOf(id) ?? [],
      stepOfRecipe: (id) => launcher?.recipeRuns.ownsJob(id) ?? false,
      tool: (toolId) => {
        const title = toolModules.names.get(toolId);
        return title === undefined
          ? undefined
          : {
              title,
              smaller: toolModules.launches.get(toolId)?.action === 'Compress',
            };
      },
    },
  });
  // A card's mistake never reaches the queue's own update.
  tools.on('job-updated', (job) => {
    try {
      captureCards.jobUpdated(job);
    } catch (error) {
      console.error('[capture] A card missed how its run went:', error);
    }
  });
  captures.start();
  addCaptureMethods(registry, { captures });
  addCaptureCardMethods(registry, { cards: captureCards, captures });
  // Recordings of the screen, by the same helper into the same folder.
  // Each, once kept, goes to What's Next? in the launcher, not to a card.
  const screenRecordings = new ScreenRecordings({
    store: captureStore,
    helper: runHelper,
    record: (request, listener) =>
      // Writing out the last part may take a few seconds on a long one.
      watchHelper(
        { program: appHelperProgram, graceMs: 30_000 },
        'record-screen',
        listener,
        request,
      ),
    screenRecording: () => launcherNative()?.screenRecordingAccess?.() === true,
    askScreenRecording: async () => {
      await launcher?.settings.requestPermission('screen-recording');
    },
    freeBytes: async (folder) => {
      const disk = await statfs(folder);
      return disk.bavail * disk.bsize;
    },
    leaveOut: [brand.appBundleId],
    captureBusy: () => captures.busy,
    publish: (state) => hub.emit(RECORDING_TOPIC, state),
    onKept: (capture) => hub.emit(CAPTURE_TOPIC, capture),
  });
  screenRecordings
    .keepLeftovers()
    .catch((error) => console.error('[recording] Left before:', error));
  addScreenRecordingMethods(registry, {
    recordings: screenRecordings,
    whatsNext: async (capture) => {
      const file = await captures.namedPathOf(capture.id);
      if (!launcher || !file) return [];
      return (await launcher.sendCapture({ to: 'tool' }, file)).effects;
    },
    events: (id) => captureStore.events(id),
  });

  // The Agenda: the person's events, read from Calendar by the Mac helper
  // only when a face asks, and never in the tests' hidden mode. Calendar
  // access is asked for only as the person asks for it.
  const agendaHelper = helperAgenda(runHelper);
  const agendaStore = new AgendaStore(path.join(userData, 'agenda.json'));
  const agenda = new Agenda({
    helper: () =>
      !isPackaged && env.OFFLANE_HIDDEN === '1' ? null : agendaHelper,
    store: agendaStore,
    locale: () => electron.app.locale(),
    log: (message) => console.error(`[agenda] ${message}`),
  });
  addAgendaMethods(registry, { agenda });
  // The notification before an event, and the menu bar line: both off
  // until the person turns them on. Join opens only a checked call link;
  // Record This Meeting opens the recorder, which waits for the person.
  const eventAlerts = new EventAlerts({
    file: path.join(userData, 'agenda-alerts.json'),
    agenda,
    make: (options) => electron.notifier.make(options),
    open: (url) => (options.open ?? macOpen)([url]),
    record: () => {
      screens
        .carryOut([{ kind: 'openWindow', window: 'meeting' }])
        .catch((error: unknown) => {
          console.error('[agenda] the recorder couldn’t be opened:', error);
        });
    },
    log: (message) => console.error(`[agenda] ${message}`),
  });
  eventAlerts.start().catch((error: unknown) => {
    console.error('[agenda] alerts couldn’t start:', error);
  });
  addAgendaScreenMethods(registry, { agenda, alerts: eventAlerts });
  // Today: a view of the day's events and reminders, which keeps nothing
  // of them. Reminders is asked for only as the person asks for it; Focus
  // on This starts a Work Session, which keeps how the time was spent.
  const todayHelper = helperToday(runHelper);
  const today = new Today({
    agenda,
    helper: () =>
      !isPackaged && env.OFFLANE_HIDDEN === '1' ? null : todayHelper,
    sessions: () => {
      const sessions = launcher?.workSessions;
      if (!sessions) return null;
      return {
        running: () => {
          const line = sessions.state().running;
          return line ? { goal: line.goal, endsAt: line.endsAt } : null;
        },
        spentSince: (since) =>
          sessions
            .history(undefined)
            .sessions.filter(({ endedAt }) => endedAt >= since)
            .map(({ goal, worked }) => ({ goal, worked })),
        begin: (goal, length) =>
          sessions.begin({ goal, length }).toast ?? 'Work session started',
      };
    },
    log: (message) => console.error(`[today] ${message}`),
  });
  addTodayMethods(registry, { today });
  // Quick Add: a typed line made into a reminder, an event or a Pad page.
  // Reminders access is asked for only as the person makes their first.
  const remindersHelper = helperReminders(runHelper);
  const quickAdd = new QuickAdd({
    helper: () =>
      !isPackaged && env.OFFLANE_HIDDEN === '1' ? null : remindersHelper,
    agenda,
    notes: () => launcher?.pad ?? null,
    locale: () => electron.app.locale(),
    log: (message) => console.error(`[quick add] ${message}`),
  });
  addQuickAddMethods(registry, { quickAdd });

  // The Notes Folder: the person's folder of Markdown notes, which Offlane
  // only ever adds lines to the end of.
  const notesFolder = new NotesFolder({
    file: path.join(userData, 'notes.json'),
    home: electron.app.home,
  });
  addNotesMethods(registry, { notes: notesFolder });

  // Make Notes: a meeting's notes, written by the model Summarize uses, on
  // this Mac. Off until the person turns it on; nothing goes to Reminders,
  // the Notes Folder or Pad until the person chooses it.
  const meetingNotes = new MeetingNotesMaker({
    file: path.join(userData, 'meeting-notes.json'),
    library: recordingsLibrary,
    engines:
      env.OFFLANE_HIDDEN === '1'
        ? null
        : {
            offers: () => engines.offers('model', 'Summarize'),
            generate: (id, input, signal) =>
              engines.run(
                'model',
                id,
                { command: 'generate', input },
                { signal },
              ),
            countTokens: (id, text, signal) =>
              engines.run(
                'model',
                id,
                { command: 'count-tokens', input: { text } },
                { signal },
              ),
          },
    quickAdd,
    folder: notesFolder,
    pad: () => launcher?.pad ?? null,
    log: (message) => console.error(message),
  });
  addMeetingNotesMethods(registry, { notes: meetingNotes });

  // Break nudges: off until the person turns them on, and held back while
  // a meeting or the screen is being recorded, or any app uses a
  // microphone, as one does in a call.
  const breaks = new BreakNudges({
    file: path.join(userData, 'breaks.json'),
    idleMs: () => electron.idleMs?.() ?? null,
    hold: async () => {
      if (meetings.state().recording) return 'recording';
      if (screenRecordings.state().state !== 'idle') return 'recording';
      if (!isPackaged && env.OFFLANE_HIDDEN === '1') return null;
      const { inUse } = await runHelper('microphone-in-use', {});
      return inUse ? 'call' : null;
    },
    make: (options) => electron.notifier.make(options),
    log: (message) => console.error(`[breaks] ${message}`),
  });
  breaks.start().catch((error: unknown) => {
    console.error('[breaks] couldn’t start:', error);
  });
  addBreakMethods(registry, { breaks });

  // The launcher's service: what it finds, keeps and decides. Its screen
  // joins it later (see CoreLauncher.attach); until then it shows nothing.
  let launcherLife: LauncherLife | null = null;
  // Whichever screen is attached: one in this process, or a connection
  // that said it is the launcher's screen. Made before the service, which
  // asks it; it reaches the service only once the service is made.
  /** Told each time a screen says whether Offlane opens at login. */
  const loginListeners = new Set<() => void>();
  const screens = new LauncherScreens({
    emit: (topic, data, owner) => hub.emit(topic, data, owner),
    joined: () => launcherLife?.screenJoined(),
    hidden: () => launcher?.hidden(),
    dropViews: () => launcher?.dropViews(),
    menu: (hotkey) => {
      const life = launcherLife;
      if (!life || !launcher) throw new Error('The launcher isn’t ready');
      return { ...life.menu(hotkey), nextTimer: launcher.nextTimer() };
    },
    settings: () => {
      if (!launcher) throw new Error('The launcher isn’t ready');
      return launcher.settings.state();
    },
    returnOnFile: () => launcher?.settings.get().returnOnFile ?? 'open',
    loginReported: () => {
      for (const listener of loginListeners) listener();
    },
    // The native launcher pastes with the core's Accessibility, so the core
    // says whether it can and reads what is selected; never in the tests'
    // hidden mode, where nothing of the person's apps is read.
    native:
      options.launcherAccess ??
      (() =>
        !isPackaged && env.OFFLANE_HIDDEN === '1' ? null : launcherNative()),
  });
  // The tools a recipe may name: only those this core runs, as their
  // manifests and handlers describe them.
  const recipeToolList = new Map<string, RecipeTool>(
    catalog.flatMap(({ manifest }): [string, RecipeTool][] => {
      const handler = toolModules.handlers.get(manifest.id);
      if (!handler) return [];
      return [
        [
          manifest.id,
          {
            id: manifest.id,
            name: manifest.name,
            accepts: manifest.accepts ?? [],
            ...(manifest.readsText && { readsText: true }),
            options: handler.options,
          },
        ],
      ];
    }),
  );
  const recipeTools: RecipeTools = (toolId) => recipeToolList.get(toolId);
  const coreLauncher = options.launcher
    ? makeLauncher({
        hidden: !isPackaged && env.OFFLANE_HIDDEN === '1',
        accounts: () => accountsSwitch(env) === 'on',
        externalTools,
        manager,
        tools,
        catalog: {
          ids: new Set(requirements.keys()),
          names: toolNames,
          accepts: toolModules.accepts,
          readiness: toolModules.readiness,
          launches: () => toolModules.launches,
        },
        recipeTools,
        getSaveFolder: () => settings.get().downloadDir,
        cleared: inCaptures,
        temporary: keptAWhile,
        offlaneFolder,
        // Its commands ask the folder's service, made just below, only once
        // they are run or the panel shows.
        folderCommands: {
          view: () => folderService.view(),
          saveNow: () => folderService.saveNow(),
        },
        appSettings: {
          get: () => ({ ...settings.get() }),
          defaults: () => ({ ...defaultSettings(electron.app.downloads) }),
          set: (name, value) => {
            settings.update({ [name]: value });
          },
        },
        savedFiles: saved,
        sessions,
        previewFile: preview,
        ffmpegTools,
        // A held PDF's pages, or that it is locked, from the PDF reader.
        readPdf: pdfFound,
        rawReader: installedRawReader(),
        sessionsChanged,
        // Only those the engine a run would use needs: none of FFmpeg's on
        // macOS's media engine. Then those only these files need (Office
        // files, to Convert to PDF), as the queue would ask for them.
        missingToolkit: (toolId, engine, names) => {
          const handler = toolModules.handlers.get(toolId);
          const missing = [
            ...toolkitsForRun(
              requirements.get(toolId) ?? [],
              engine,
              { inputs: names, attachments: {} },
              engines.offersFor(toolId),
            ),
            ...(handler ? programToolkits(handler, names) : []),
          ].find((id) => !toolkits.isInstalled(id));
          return missing ? toolkitNames[missing] : null;
        },
        // Rows of tools this Mac can't run are dimmed with why; a language
        // only it can give is the person's own, from its lists.
        mac: {
          state: () => macCapabilities.current(),
          offers: (toolId) => engines.offersFor(toolId),
          first: (toolId, area) =>
            engines.first(area, toolNames.get(toolId) ?? toolId),
          reason: macReason,
          preferred: () => electron.app.preferredLanguages(),
        },
        // Quick Add's view: the core's own, shared with its methods.
        quickAdd,
        // The Agenda's view and the Next Event row: the core's own Agenda.
        agenda,
        today,
        // Translate in the launcher runs on the engine a tool with no
        // choice of its own would: macOS's where it can, else Mozilla's
        // with the models downloaded.
        translation: {
          languages: () => {
            const offer = engines.first('translation', translateName);
            if (!offer?.ready) return [];
            return (
              offer.languages ??
              macChoices(macCapabilities.current())['translation-languages'] ??
              []
            );
          },
          downloaded: () =>
            engines.first('translation', translateName)?.kind !== 'macos',
          translate: (input, signal) => {
            const offer = engines.first('translation', translateName);
            if (!offer?.ready) {
              return Promise.reject(new Error('No engine translates now.'));
            }
            return engines.run(
              'translation',
              offer.id,
              { command: 'translate', input },
              { signal },
            );
          },
        },
        toolSettings,
        storeFile: path.join(userData, 'launcher.json'),
        systemShortcuts: systemShortcutsReader(home),
        version: electron.app.version(),
        home,
        locale: () => electron.app.locale(),
        keys: electron.keychain,
        trash: (file) => electron.shell.trashItem(file),
        pasteboard: electron.clipboard,
        native: launcherNative,
        // Sound devices, through the Mac helper.
        sound: () => appSoundHelper,
        // And the microphone, for Speak to Type, whose words are written
        // by the speech engines Transcribe has: macOS's, or a Whisper
        // downloaded.
        speech: () => appSpeakHelper,
        // And Permission Check's side in the helper.
        permissionHelper: () => appPermissionHelper,
        // Capture Area, Window and Screen; a card for each, where a face
        // draws them, in place of the note.
        captures: () => ({
          take: (target, options) => captures.take(target, options),
          carded: () => captureCards.drawn,
        }),
        // A card sent on to a tool or a recipe takes the run started on its
        // capture, to say which tool it went to, and what Undo did.
        onRun: (event) => captureCards.ran(event),
        recordingWords,
        recordings: () => ({
          start: (target, options, signal) =>
            screenRecordings.start(target, options, signal),
          toggle: () => screenRecordings.toggle(),
          stop: () => screenRecordings.stop(),
          fileOf: (id) => captures.namedPathOf(id),
        }),
        speechEngines: {
          offers: () => engines.offers('speech', 'Speak to Type'),
          transcribe: (id, input, runOptions) =>
            engines.run(
              'speech',
              id,
              { command: 'transcribe', input },
              runOptions,
            ),
        },
        appForLink: (url) => electron.app.appForLink(url),
        images: electron.images,
        notifier: electron.notifier,
        face: screens.face,
        carryOut: screens.carryOut,
        pageToApp: pageToApp(screens, options.openPageInApp),
        // The launcher's use, counted as whichever launcher is attached.
        usage: {
          ...(options.launcherUsage ?? {
            record: (name, params, from) => usage.record(name, params, from),
            panel: (shown) => usage.panel(shown),
          }),
          face: () => screens.kind(),
        },
        // A quicklink's site's icon, asked for only once the person has
        // chosen where such icons come from; never in the tests' hidden
        // mode, which doesn't touch the network.
        ...(env.OFFLANE_HIDDEN !== '1' && {
          fetchIcon: (url, init) => fetch(url, init),
          // The day's exchange rates, for the calculator: a public file,
          // asked for at most once a day.
          fetchRates: (url, init) => fetch(url, init),
          // The Mac's public address, asked of an echo that keeps no log,
          // only as the network gauge's menu opens.
          fetchAddress: (url, init) => fetch(url, init),
          // How long a journey takes, asked of Apple Maps by the Mac
          // helper only when the person opens one.
          travel: (journey, signal) =>
            runHelper('travel-time', journey, { signal }),
        }),
        // Not once the core is stopping: its waits would start again.
        onWake: (fn) =>
          electron.onWake(() => {
            if (!stopping) fn();
          }),
        onAway: (fn) =>
          electron.onAway?.(() => {
            if (!stopping) fn();
          }),
        onSleep: (fn) =>
          electron.onSleep?.(() => {
            if (!stopping) fn();
          }),
        quit: () => electron.app.quit(),
        comboKey: () => comboKey.shown(),
        // Captures Offlane keeps are in Screenshot Finder too.
        finders: withCaptures(options.launcherFinders, captures, captureFolder),
      })
    : null;
  // The Offlane folder: which one is in use, and its methods, which only
  // Offlane's own app may call. Each folder in use gets a session of its
  // own, every part that keeps things joined to it (./folder/parts.ts).
  const folderNotes = path.join(userData, 'folder');
  const folderKey = macFolderKey(folderNotes, electron.keychain, folderLog);
  const folderService = new OfflaneFolderService({
    notes: folderNotes,
    pick: {
      places: macPlaces(realOrSame(home), realOrSame(userData)),
      uid: process.getuid?.() ?? -1,
    },
    writtenBy: electron.app.version(),
    macKey: folderKey,
    inUse: offlaneFolder,
    changed: () => launcher?.offlaneFolderChanged(),
    // A save folder inside the Offlane folder moves with it, and is given
    // its old place back when the folder is stopped; the settings' own
    // store still does the writing.
    saveFolder: {
      get: () => settings.get().downloadDir,
      set: (dir) => {
        settings.update({ downloadDir: dir });
      },
      // Tool runs fix their folder as they start, so new ones wait for the
      // switch and those under way end first; downloads are pointed at the
      // new place, and one running puts its file there as it finishes.
      hold: () => tools.holdForMove(),
      follow: (from, to) => {
        manager.followFolder(from, to);
        tools.followFolder(from, to);
      },
      // Where results went before the save folder was set inside the
      // folder is noted as it changes, and given back when it is stopped.
      watch: (listener) => settings.watch(listener),
      fallback: electron.app.downloads,
    },
    tell: (view) => hub.emit(FOLDER_TOPIC, view),
    trash: (dir) => electron.shell.trashItem(dir),
    // What this Mac still needs, from each part that owns a piece of it.
    stillNeeded: () =>
      gatherStillNeeded({
        toolkits: () => toolkits.list(),
        requires: (toolId) => requirements.get(toolId) ?? [],
        toolsUsed: () => Object.keys(toolSettings.all()),
        tweaks: () => tweaks.list(),
        launcher: () => launcher?.stillNeeded() ?? null,
        // Named only while Script Commands are off, and only by the files'
        // names: the app may not read the folder's files itself.
        folderScripts: (max) => {
          const root = offlaneFolder.now()?.root;
          return root
            ? scriptNamesIn(
                scriptsFolderIn(root),
                process.getuid?.() ?? -1,
                max,
              )
            : null;
        },
        log: folderLog,
      }),
    macId: () => thisMacId(folderNotes),
    open: (root, folderId) =>
      openSession({
        root,
        folderId,
        notes: folderNotes,
        writer: existsSync(path.join(__dirname, WRITER_THREAD_FILE))
          ? threadWriter(root, path.join(__dirname, WRITER_THREAD_FILE))
          : folderOps(root),
        macId: () => thisMacId(folderNotes),
        macName: () => thisMacName(),
        macKey: folderKey,
        sealer: electron.keychain,
        writtenBy: electron.app.version(),
        parts: folderParts({
          home,
          notes: folderNotes,
          macId: () => thisMacId(folderNotes),
          history,
          signatures,
          launcher: () => launcher,
          recipeTools,
          settings: { app: settings, tools: toolSettings, tweaks },
          homeLayout,
          log: folderLog,
        }),
        log: folderLog,
      }),
    log: folderLog,
  });
  addFolderMethods(registry, { folder: folderService });
  const launcherTools = toolRows(
    catalog
      .filter(({ manifest }) => toolNames.has(manifest.id))
      .map(({ group, manifest }) => ({ ...manifest, group })),
    toolGroups,
  );
  function makeLauncher(
    deps: Parameters<typeof createLauncherService>[0],
  ): CoreLauncher {
    // The launcher's features watch keys through the core's one input
    // monitor, as the tweaks do; never in the tests' hidden mode.
    const service = createLauncherService(
      deps.hidden ? deps : { ...deps, input },
    );
    launcher = service;
    // Before the Offlane folder is let go of, scripts are copied back out
    // of it, so script commands go on working; if they can't be, it stays
    // in use.
    offlaneFolder.beforeStopping(() => service.copyScriptsBack());
    launcherLife = new LauncherLife({
      service,
      jobs: () => tools.underWay().length,
      toolkits: () => toolkits.list(),
      engineDownloads: () => engineDownloads.view().downloads,
    });
    const life = launcherLife;
    // The menu bar item's menu also says what the core does in the
    // background, whichever face shows it.
    // Every other method is looked up on the service itself when called, not
    // copied now, so the methods always answer with the service as it is.
    const served: LauncherService = Object.create(service);
    served.menu = (hotkey) => life.menu(hotkey);
    addLauncherMethods(registry, {
      service: served,
      screens,
      // The tools as the launcher lists them, for searches answered in
      // order: only those this core runs, from the catalogue's manifests.
      ordered: {
        tools: () => launcherTools,
        toolAction: (toolId) => toolModules.launches.get(toolId)?.action,
      },
      // A launcher of its own pastes and reads the selection through the
      // core, which holds Offlane's Accessibility; never in the tests'
      // hidden mode, where no key may reach the person's apps.
      access: {
        native: deps.hidden ? () => null : launcherNative,
        openUrl: (url) => (options.open ?? macOpen)([url]),
      },
    });
    // Pad's pages live in the launcher's database, which the service owns.
    addPadMethods(registry, { pad: service.pad });
    // So are recipes; an exported one is written in the save folder. Each
    // run is told as it moves on.
    addRecipeMethods(registry, {
      store: service.recipes,
      runs: service.recipeRuns,
      fileOfToken,
      saveFolder: () => settings.get().downloadDir,
      finder: service.finderActions,
    });
    // Projects are kept beside the launcher's database too.
    addProjectMethods(registry, {
      store: service.projects,
      opener: service.projectOpener,
    });
    // A connected AI app may list them and run one, as its grant allows.
    addAppRecipeMethods(registry, {
      store: service.recipes,
      runs: service.recipeRuns,
      grantOf: (id) => grants.active(id),
      optionsOf: (toolId) => tools.optionsOf(toolId),
      grantFiles,
    });
    service.recipeRuns.on('run-updated', (run) => {
      hub.emit(RECIPE_RUN_TOPIC, run);
      try {
        captureCards.recipeUpdated(run);
      } catch (error) {
        console.error('[capture] A card missed how its run went:', error);
      }
    });
    // Folder rules too, with a ping whenever one or its log changes.
    addRuleMethods(registry, { rules: service.folderRules });
    service.folderRules.on('changed', () => hub.emit(RULES_TOPIC, null));
    // Search Recordings' switches; a run transcribed, or one taken off
    // History, is looked at, so its words are kept, or go from the disk.
    addRecordingSearchMethods(registry, {
      index: service.recordingWords,
      library: recordingsLibrary,
    });
    tools.on('job-updated', (job) => {
      if (job.toolId === TRANSCRIBE_TOOL && job.status === 'done') {
        service.recordingWords.changed().catch(() => {});
      }
    });
    tools.on('job-removed', () => {
      service.recordingWords.changed().catch(() => {});
    });
    // Offlane's actions in Shortcuts run as recipe runs do, on files the
    // extension hands over into a folder of their own.
    addShortcutMethods(registry, {
      tasks: new ShortcutTasks({
        dir: path.join(userData, 'shortcuts'),
        runs: service.recipeRuns,
        recipes: service.recipes,
      }),
      recipes: service.recipes,
    });
    // Disk Tidy's parts are the service's, as it knows the apps.
    addTidyMethods(registry, { tidy: service.tidy });
    // The switches that changed the Mac before Tweaks, which the launcher
    // still keeps and runs, are listed with the rest.
    for (const tweak of launcherTweaks(service)) tweaks.add(tweak);
    // Typed Expansions watches for the snippets' keywords, which the
    // launcher keeps; Tweaks keeps whether it is on, and runs it.
    tweaks.add(typedExpansionsTweak(service.expansions));
    // Characters by name come from Character Finder, which the launcher
    // keeps, and the list shows on the launcher's screen.
    tweaks.add(
      characterNamesTweak({
        names: service.characterNames,
        native: launcherNative,
        overlay: (view, onPress) => service.overlays.show(view, onPress),
        hideOverlay: (id) => service.overlays.hide(id),
      }),
    );
    // Hold to Quit shows its HUD on the launcher's screen, and knows the
    // apps left alone by name from the launcher's list of apps.
    tweaks.add(
      holdToQuitTweak({
        native: launcherNative,
        apps: () => service.apps()?.list() ?? [],
        overlay: (view) => service.overlays.show(view),
        hideOverlay: (id) => service.overlays.hide(id),
      }),
    );
    // Window Cycler reads the windows, the order they were used in and
    // their pictures from Window List, and shows its overlay on the
    // launcher's screen.
    tweaks.add(
      windowCyclerTweak({
        native: launcherNative,
        windows: service.windows,
        overlay: (view, pressed) => service.overlays.show(view, pressed),
        hideOverlay: (id) => service.overlays.hide(id),
      }),
    );
    // Fill Screen on the Green Button fills windows through Window
    // Layouts, which remembers where each was for a second click.
    tweaks.add(fillScreenTweak({ windows: () => service.layouts }));
    // Drag to the Edge to Snap reads and moves windows through Window
    // Layouts too, and shows where one will go on the launcher's screen.
    tweaks.add(
      edgeSnapTweak({
        windows: () => service.layouts,
        overlay: (view) => service.overlays.show(view),
        hideOverlay: (id) => service.overlays.hide(id),
      }),
    );
    return {
      service,
      // Turned on, if it is, only once a screen can answer it.
      attach: (screen, carry) => screens.attach(screen, carry),
      activity: () => life.activity(),
      startAtLogin: {
        state: () => screens.face.openAtLogin(),
        turnOn: () => screens.face.setOpenAtLogin(true),
        onReported: (listener) => void loginListeners.add(listener),
      },
    };
  }

  let started = false;
  let stopping: Promise<void> | null = null;

  return {
    registry,
    hub,
    grants,
    audit,
    launcher: coreLauncher,
    local: {
      manager,
      tools,
      settings,
      player,
      storage: inventory,
      pdfPictures,
      pdfLooks,
      macCapabilities,
      mediaOf,
    },

    start() {
      if (started) return;
      started = true;
      // Asked once now, and again on coming back to the app after a
      // while, as its settings may have changed meanwhile.
      macCapabilities.refresh();
      // Installs and engine downloads the core stopped in the middle of
      // carry on from where they were.
      toolkits
        .resumeInterrupted()
        .catch((error) => console.error('[toolkits] resuming failed:', error));
      installedEngines
        .resumeInterrupted()
        .catch((error) => console.error('[engines] resuming failed:', error));
      externalTools
        .scan()
        .catch((error) => console.error('[external] scan failed:', error));
      llama
        .clearLeftovers()
        .catch((error) =>
          console.error('[engines] clearing old prompts failed:', error),
        );
      sweepOldBuilds();
      pdfOut.sweep().catch(() => {});
      player
        .clearCache()
        .catch((error) => console.error('[player] clearing failed:', error));
      manager.start();
      // The person's answer on sharing usage is read, and what waited to
      // be sent goes. Nothing here fails the start.
      usage.start().catch(() => {});
      // Whoever was signed in is read from what was kept, and told.
      account.start().catch(() => {});
      // Results half made by runs under way when an earlier core was killed
      // are deleted, now that this is the one core.
      tools.clearLeftovers();
      // And what recipes running then had made along the way.
      launcher?.recipeRuns
        .clearLeftovers()
        .catch((error) =>
          console.error('[recipes] clearing old runs failed:', error),
        );
      // With no screen in this process, the launcher's service starts now:
      // what it does by itself runs whether or not a face is connected.
      if (options.launcherAlone) launcherLife?.start();
      recordings.sweep();
      // Before any page can ask for a recording left unfinished.
      recordings.recover();
      // Recordings half made by an edit an earlier core was killed in.
      recordingsLibrary.sweep().catch(() => {});
      // And a meeting's pieces, and transcripts handed back long ago.
      meetings
        .sweep()
        .catch((error) => console.error('[meeting] sweep failed:', error));
      // Older sessions' History pictures, made again once at the larger
      // size.
      refreshThumbnails({
        sessions,
        preview: async (token) => {
          const file = sessions.previewPath(token);
          if (!file) return null;
          const made = await preview(file);
          sessions.setPreview(token, made);
          return made;
        },
        fit: async (dataUrl) => {
          const found = ffmpegTools();
          return found ? fitPicture(found.ffmpeg, dataUrl) : null;
        },
        changed: sessionsChanged,
      }).catch((error) => console.error('[thumbnails] refresh failed:', error));
      // Newer toolkit builds, when there is a signed feed of them.
      toolkits
        .checkForUpdates()
        .catch((error) =>
          console.error('[toolkits] update check failed:', error),
        );
      // Last, once everything else is up: the tweaks that are on start.
      tweaks
        .start()
        .catch((error) => console.error('[tweaks] starting failed:', error));
      // The Offlane folder in use, never waited for: it may be on a slow or
      // sleeping disk, and this Mac's copy is enough to start.
      folderService.start().catch(() => folderLog('It couldn’t be started.'));
    },

    forgetConnection(connection) {
      // The launcher's screen, if it was this connection's, goes with it.
      screens.forgetConnection(connection);
      // So does an Activity Board it had open.
      launcher?.forgetActivity(connection);
      tools.releaseConnection(connection);
      jobMethods.forgetConnection(connection);
      recordings.forgetConnection(connection);
      // A meeting it was recording ends, and is kept.
      meetings.forgetConnection(connection);
      pdfMethods.forgetConnection(connection);
      prepares.forgetConnection(connection);
      usage.forgetConnection(connection);
    },

    forgetOwner(owner) {
      jobMethods.dropOwner(owner);
      pdfMethods.dropOwner(owner);
      prepares.forgetOwner(owner);
    },

    shutdown() {
      stopping ??= stopAll();
      return stopping;
    },

    checkForUpdates: () => toolkits.checkForUpdates(),

    usage: usageEvents,

    work: {
      underWay: () => ({
        runs: tools.underWay().length,
        resumable:
          downloadsUnderWay(manager.list()) +
          toolkits
            .list()
            .filter(
              (kit) =>
                kit.install.state !== 'idle' && kit.install.state !== 'error',
            ).length +
          installedEngines.installing(),
      }),
      async suspendResumable() {
        installsSuspended = true;
        toolkits.suspendAll();
        installedEngines.suspendAll();
        // Downloads stop keeping their .part files, and resume next time.
        await manager.shutdown();
      },
      live: () =>
        (launcher?.listening() ?? false) ||
        screenRecordings.state().state !== 'idle' ||
        meetings.state().id !== null ||
        recordings.recording(),
    },
  };

  /**
   * The core's own shutdown: calls are refused, the launcher's service
   * writes what it learnt and stops its scripts, installs and engine
   * downloads are suspended to resume next time, tool jobs stop (their
   * unfinished outputs deleted), engines in workers stop, downloads stop
   * keeping their .part files, and what is kept is written and closed. A
   * step that fails is logged, and the rest carry on.
   */
  async function stopAll(): Promise<void> {
    const step = (name: string, run: () => void) => {
      try {
        run();
      } catch (error) {
        console.error(`[quit] ${name} failed:`, error);
      }
    };
    const writeSettings = () => {
      step('settings', () => settings.flush());
      step('tool settings', () => toolSettings.flush());
      step('Home layout', () => homeLayout.flush());
    };
    step('calls', () => registry.close());
    // Tweaks stop first, the last started first, so nothing they changed
    // is left changed by a core that won't be there to put it back; then
    // the input monitor, with nothing left watching.
    let tweaksLate: NodeJS.Timeout | undefined;
    await Promise.race([
      tweaks
        .stop()
        .catch((error) => console.error('[quit] tweaks failed:', error)),
      new Promise<void>((resolve) => {
        tweaksLate = setTimeout(resolve, TWEAKS_STOP_MS);
      }),
    ]);
    clearTimeout(tweaksLate);
    step('input', () => input.stop());
    // Runs and installs stopped from here on aren't counted as cancelled.
    usageQuiet = true;
    // Scripts the launcher ran, and what they started, are stopped, and so
    // is what it runs on its own: the clipboard watcher, its database and
    // waits. Then what it learnt this session is written rather than lost.
    // The launcher's screen first: nothing waits on it any more, and none
    // attaches while the service stops.
    // What waits for the Offlane folder is saved, for two seconds at most,
    // while the launcher's database is still open to be read.
    await folderService
      .quit()
      .catch((error) => console.error('[quit] folder failed:', error));
    step('launcher screen', () => screens.close());
    step('launcher', () => launcherLife?.stop());
    // A capture being taken ends, and leaves nothing behind.
    step('captures', () => captures.stop());
    step('capture cards', () => captureCards.stop());
    // A recording under way ends, its last part written out; the next
    // start keeps it.
    step('screen recordings', () => screenRecordings.close());
    step('break nudges', () => breaks.close());
    step('event alerts', () => eventAlerts.close());
    // Toolkit installs stop, and start again next time.
    step('toolkits', () => toolkits.suspendAll());
    // So do engine downloads, keeping what they had.
    step('engines', () => installedEngines.suspendAll());
    // Tool jobs are cancelled outright; their unfinished outputs deleted.
    let toolsStopped: Promise<void> = Promise.resolve();
    const toolsBy = Date.now() + TOOLS_STOP_MS;
    step('tools', () => {
      toolsStopped = tools.stopAll();
    });
    // So are previews, and those nobody fetched are deleted.
    step('previews', () => jobMethods.stopAll());
    // A file being made playable is no use once no one can play it.
    step('playing', () => prepares.stopAll());
    step('pauses', () => silenceReads.stopAll());
    step('words', () => fileWords.stopAll());
    // A meeting's transcript stops being written, and its pieces go.
    const meetingStopped = meetings
      .stop()
      .catch((error: unknown) =>
        console.error('[quit] meeting failed:', error),
      );
    // Notes being made stop before the model they ask is ended.
    step('meeting notes', () => meetingNotes.stop());
    // A model still writing is ended outright: it would hold 4 GB.
    step('llama', () => llama.stop());
    // A translation under way stops with its worker.
    step('translation', () => mozillaTranslation.stop());
    // So does a document being converted.
    step('documents', () => pandocConverter.stop());
    // So do the PDF and image workers and the Mac helper, and what they
    // were doing.
    processesStopped = true;
    for (const stop of startedProcesses.splice(0)) step('workers', stop);
    // Any worker left, whoever started it, ends with the core, and none
    // starts after.
    step('workers', () => workers.stopAll());
    // A shell still being read for the person's PATH ends too, waited for
    // below: the process may end without its exit handlers (an app's own
    // exit skips them).
    const shellsStopped = stopShellReads().catch((error: unknown) =>
      console.error('[quit] shells failed:', error),
    );
    // What the person set is written now, and again at the end for what
    // changes meanwhile: the waits below may together outlast SHUTDOWN_MS,
    // when the process ends whatever is left to do.
    writeSettings();
    // Downloads stop before the process does: yt-dlp and ffmpeg run in
    // their own process group, so they would otherwise keep writing after
    // it's gone. Their .part files stay, and the jobs resume next time.
    await manager
      .shutdown()
      .catch((error) => console.error('[quit] downloads failed:', error));
    // Each cancelled run deletes what it had half made once its program has
    // stopped, which the workers stopping above hastens: waited for, so the
    // process doesn't end with half a file left in the person's folder, but
    // never longer than TOOLS_STOP_MS from when they were cancelled, while
    // the downloads stopped too.
    let late: NodeJS.Timeout | undefined;
    await Promise.race([
      toolsStopped,
      new Promise<void>((resolve) => {
        late = setTimeout(resolve, Math.max(0, toolsBy - Date.now()));
      }),
    ]);
    clearTimeout(late);
    await shellsStopped;
    await meetingStopped;
    // Files written beside their place and then moved into it are finished,
    // or the process could end in between and lose the last change. After the
    // tools, as what they ended is among it; never for long, whatever hangs.
    const unwritten = await finishWrites(
      {
        ...launcherLife?.lastWrites(),
        captures: () => captureStore.written(),
        signatures: () => signatures.written(),
        'the agenda': () => agendaStore.written(),
        'event alerts': () => eventAlerts.written(),
        'break nudges': () => breaks.written(),
        'meeting notes': () => meetingNotes.written(),
        'the notes folder': () => notesFolder.written(),
        'the account': () => account.written(),
      },
      WRITES_STOP_MS,
    );
    if (unwritten.length > 0) {
      console.error(`[quit] Not written in time: ${unwritten.join(', ')}.`);
    }
    // Usage events still waiting are sent, for two seconds at most; what
    // doesn't go stays in its file for the next start.
    await usage.shutdown().catch(() => {});
    // The account's waits end; the session stays kept for the next start.
    step('account', () => account.stop());
    step('launcher store', () => launcherLife?.flush());
    writeSettings();
    step('recordings library', () => recordingsLibrary.flush());
    step('sessions', () => sessions.close());
    // Grants are written as they change; only the wait for ones that run
    // out is left to stop.
    step('grants', () => grants.close());
    step('audit', () => audit.close());
  }
}
