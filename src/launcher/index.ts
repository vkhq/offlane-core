// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's service: everything that finds, ranks, keeps and decides,
// with no screen of its own. It never shows a window or touches the
// clipboard, Finder or the main window itself: what it decides the screen
// must do comes back as effects, and what only the screen can know (what
// shows, what is selected in the app in front) it asks through `face`.
// No Electron import: what it needs of Electron is passed in.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, statfsSync, statSync } from 'node:fs';
import {
  chmod,
  lstat,
  lutimes,
  mkdir,
  readdir,
  rm,
  stat,
  statfs,
} from 'node:fs/promises';
import {
  cpus,
  homedir,
  networkInterfaces,
  release,
  tmpdir,
  totalmem,
  uptime as upSeconds,
  userInfo,
} from 'node:os';
import path from 'node:path';

import { brand } from '../../shared/brand';
import type { LauncherChoice } from '../../shared/core/launcherApi';
import { Throttle } from '../../shared/throttle';
import { sameAlias } from '../../shared/launcher/bindings';
import {
  CLIP_IMAGE_TOOLS,
  isBundleId,
  isClipPersist,
  isRetention,
  MAX_EXCLUDED,
  readExcluded,
  readsPictureText,
} from '../../shared/launcher/clipboard';
import {
  isDecimalSetting,
  numberStyle,
} from '../../shared/launcher/calc/numbers';
import { isExpiryMinutes } from '../../shared/launcher/clipboard/expiry';
import { quicklinkItem } from '../../shared/launcher/quicklinks';
import { scriptIdOf } from '../../shared/launcher/scripts';
import { snippetIdOf } from '../../shared/launcher/snippets';
import type { UndoNext } from '../../shared/launcher/undo';
import { padIdOf, padItemId } from '../../shared/launcher/pad';
import { hostOf } from '../../shared/launcher/urls';
import { handBackName } from '../../shared/launcher/window';
import {
  checkRelease,
  type HeldSaveInput,
  type HeldShown,
  type HeldState,
  heldItem,
  kindOf,
  MAX_HELD,
} from '../../shared/launcher/held';
import {
  checkTypedRequest,
  readSettings,
  type TypedAnswer,
} from '../../shared/launcher/params';
import {
  type CantRun,
  cantRun,
  launchEngine,
} from '../../shared/launcher/cantRun';
import {
  type Launch,
  type LaunchMac,
  type Values,
  withLanguages,
} from '../../shared/launcher/launch';
import { checkMoveKeys } from '../../shared/launcher/moveKeys';
import {
  checkNoMatchRows,
  fallbackItems,
  noMatchChoices,
} from '../../shared/launcher/fallbacks';
import { isFaviconSource } from '../../shared/launcher/favicons';
import {
  checkFileAccessChoice,
  type FileAccessAnswer,
} from '../../shared/launcher/fileAccess';
import { searchedFolderInUse } from '../../shared/folder/fileSearch';
import { targetPath } from '../../shared/folder/launcherItems';
import { addIndexFolder } from '../../shared/launcher/fileIndex';
import { FRECENCY_HALF_LIFE, valueAt } from '../../shared/launcher/frecency';
import { isInputSourceId } from '../../shared/launcher/inputSource';
import type { KeysChanged, KeysPage } from '../../shared/launcher/keysPage';
import {
  isEscapeKey,
  isInterfaceSize,
  isReturnAfter,
  isShowOn,
} from '../../shared/launcher/panel';
import { isStrictness, warmMatcher } from '../../shared/launcher/rank';
import type { EngineArea, EngineOffer } from '../../shared/engines';
import {
  macChoices,
  type MacState,
  type Reason,
} from '../../shared/helper/reasons';
import { confirmTime, setConfirmTime } from '../../shared/launcher/confirm';
import {
  DOUBLE_TAP_REFUSED,
  doubleTapOf,
  formatAccelerator,
  isValidAccelerator,
} from '../../shared/launcher/hotkey';
import type { ComboShown } from '../../shared/tweaks/comboKey';
import { parseScope } from '../../shared/launcher/query';
import { readTravel } from '../../shared/launcher/travel';
import { byScore } from '../../shared/launcher/rank';
import {
  COMMON_FOLDERS,
  searchCommonFolders,
  withoutSameFolders,
} from '../../shared/launcher/commonFolders';
import { foldName } from '../../shared/launcher/fileRank';
import { addSearch } from '../../shared/launcher/pastSearches';
import { pillView, type PillView } from '../../shared/launcher/pill';
import type { Acted, Effect } from '../../shared/launcher/effects';
import type { CharacterMatch } from '../../shared/launcher/characters/search';
import type { OverlayView } from '../../shared/launcher/overlay';
import {
  type ActionDescriptor,
  LAUNCHER_IPC,
  type LauncherContext,
  type LauncherSettings,
  type LauncherSettingsPatch,
  type LauncherSettingsState,
  type LauncherState,
  type OpenAtLogin,
  type OpenRequest,
  type PasteAnswer,
  type ResultsChunk,
  type RunResult,
  type ScoredItem,
  type SearchRequest,
  type SearchResponse,
} from '../../shared/launcher/types';
import type { WalkStep, Walkthrough } from '../../shared/launcher/walkthrough';
import type { WindowActions } from '../../shared/launcher/window';
import type { FileKind } from '../../shared/fileKinds';
import type { FilePreview } from '../../shared/types';
import type { DownloadManager } from '../downloads/manager';
import type { ExternalTools } from '../engine/external';
import type { OfflaneFolderInUse } from '../folder/inUse';
import type { LastWrites } from '../storage/lastWrites';
import type { SavedFiles } from '../storage/savedFiles';
import type { SessionStore } from '../storage/sessions';
import type { ToolSettings } from '../storage/tool-settings';
import type { ToolQueue } from '../tools/queue';
import type { RecipeTools } from '../../shared/recipes/check';
import { recipeItemId } from '../../shared/recipes/launcher';
import type { SaveTargets } from '../../shared/saveTargets';
import { RecipeRunner } from '../recipes/runner';
import { RecipeStore } from '../recipes/store';
import { RulesFile } from '../rules/file';
import { FolderRules } from '../rules/watcher';
import { FinderActions } from '../recipes/finderActions';
import { RecipeRows } from './features/recipes';
import { resolveOutputs } from '../tools/outputs';
import { PastedImages } from '../pageFiles';
import type { LauncherNative } from '../native/launcher';
import type { TrayState } from './menu';
import {
  type ActionDeps,
  enabledExternal,
  filesToDrag,
  holdItems,
  listActions,
  listedFile,
  nameOfItem,
  openFilesInTool,
  openInMainWindow,
  otherPlace,
  readyTools,
  deepLinkItem,
  runDeepLink,
  runHotkey,
  runItem,
  runJobAction,
  type ToolCatalog,
  toolsForFiles,
  usedFor,
} from './actions';
import type { RawReader } from '../engines/libraw';
import { ActionHotkeys } from './actionHotkey';
import { CopiedLink } from './copiedLink';
import { LauncherDatabase } from './database';
import type { KeySealer } from './db';
import { type CarryOut, Effects } from './effects';
import {
  describeHeld,
  Facts,
  LOOKED_AT,
  lookedKinds,
  type ReadPdf,
} from './facts';
import { AppControl } from './features/appControl';
import { AppRemover } from './features/appRemover';
import { runAppleScript, runOsascript } from './applescript';
import { parseLoginItems } from '../../shared/tidy/apps';
import { AppTidy, findAppsWithIds } from '../tidy/apps';
import { DuplicateFinder } from '../tidy/duplicates';
import { DiskTidy } from '../tidy/scan';
import { ItemBindings, ItemHotkeys } from './features/bindings';
import { DoubleTapHotkeys } from './features/doubleTaps';
import { type KeysChange, KeysAndNames } from './features/keys';
import {
  removeOldImageFiles,
  writeImageFile,
} from './features/clipboard/exports';
import { ClipboardExpiry } from './features/clipboard/expiry';
import { ClipboardFeature, SWEEP_JOB } from './features/clipboard/feature';
import { ClipHistory } from './features/clipboard/history';
import { ClipPictures } from './features/clipboard/pictureText';
import { pastePlain } from './features/clipboard/plain';
import { PasteInOrder } from './features/clipboard/inOrder';
import { ReshapeText } from './features/clipboard/reshape';
import { PASTE_NEXT_ID } from '../../shared/launcher/clipboard/inOrder';
import { ClipboardView } from './features/clipboard/view';
import { ClipboardWatcher } from './features/clipboard/watcher';
import { Hints } from './features/hints';
import { WalkthroughFeature } from './features/walkthrough';
import { WindowLayouts } from './features/windowLayouts';
import { ColourSampler } from './features/colourSampler';
import {
  appCaptureArea,
  appReadCodes,
  ScreenText,
} from './features/screenText';
import { CaptureCommands, type CaptureTaker } from '../capture/launcher';
import { RecordCommands, type Recorder } from '../capture/recordLauncher';
import { SaidIndex, type SaidSources } from '../recordings/saidIndex';
import { SearchRecordings } from './features/searchRecordings';
import type { SaidMoment } from '../../shared/recordings/said';
import type { CardSend } from '../capture/card';
import { MARK_UP_TOOL } from '../../shared/capture/card';
import { ReadAloud, appSpeaking, appVoices } from './features/readAloud';
import { appDrawQr, QrCodes } from './features/qrCode';
import { WipeDownLock } from './features/wipeLock';
import {
  PermissionCheck,
  type PermissionHelper,
} from './features/permissionCheck';
import { version as coreVersion } from '../../package.json';
import { isGap } from '../../shared/windows/layout';
import { type GridInput, isGridSide } from '../../shared/windows/grid';
import { Schemes } from './features/schemes';
import { Pins } from './features/pins';
import { recordQuickRun } from './features/quickHistory';
import { QuickRuns, type QuickRunEvent } from './features/quickrun';
import { FOLDER_BUTTON, Quicklinks } from './features/quicklinks';
import { ScriptCommands } from './features/scripts';
import { FolderScripts } from '../folder/scripts';
import type { ListedScripts } from '../folder/inStep';
import { Snippets } from './features/snippets';
import { TypedExpansions } from './features/expansions';
import { Pad } from '../pad/pages';
import { PadRows } from '../pad/rows';
import { type AppSettings, BACKUP_JOB, Backups } from './features/backup';
import { Translate, type TranslationEngine } from './features/translate';
import { QuickAddView } from './features/quickAdd';
import { AgendaRows } from './features/agenda';
import { agendaAndToday, TodayRows } from './features/today';
import type { Agenda } from '../agenda/agenda';
import type { Today } from '../agenda/today';
import type { QuickAdd } from '../agenda/quickAdd';
import { browserFor } from '../../shared/launcher/browserTab';
import { Characters } from './features/characters';
import { ScreenshotFinder } from './features/screenshotFinder';
import { DisplayKeeper } from './features/displayKeeper';
import { IdleCloser } from './features/idleCloser';
import { WorkSessions } from './features/workSessions';
import { ShelfFeature } from './features/shelf';
import {
  openProjectFirst,
  type ProjectMenuLine,
} from '../../shared/projects/launcher';
import { ProjectOpener } from '../projects/opener';
import { ProjectSaver } from '../projects/saver';
import { ProjectStore } from '../projects/store';
import { FileFinder } from './fileFinder';
import { ProjectRows } from './features/projects';
import { ShelfFile } from './shelfFile';
import { EdgeTray } from './features/edgeTray';
import { EdgeTrayFile } from './edgeTrayFile';
import type { WorkSessionLine } from '../../shared/launcher/workSessions';
import { Sound, type SoundHelper } from './features/sound';
import {
  type Microphone,
  type SpeakHelper,
  SpeakToType,
} from './features/speakToType';
import { InputMonitor, inputTapOf } from '../input/monitor';
import { isMicrophoneUid, isSpeakKey } from '../../shared/launcher/speakToType';
import {
  isSpeakEngineId,
  isVocabulary,
  vocabularyWords,
} from '../../shared/launcher/speakText';
import {
  SPEAK_KEEP_BYTES,
  type SpeakEngines,
  type SpeakTyped,
  SpeakTypist,
} from './features/speakTyping';
import { SpeakHistory } from './features/speakHistory';
import { readCharacterNames } from './features/characterNames';
import { MenuSearch } from './features/menuSearch';
import { WindowList } from './features/windowList';
import { type AskTravel, TravelTime } from './features/travel';
import { LastWindowQuits } from './features/lastWindow';
import { DismissNotifications } from './features/dismissNotifications';
import { DisplayBrightness } from './features/brightness';
import type { BrightnessLine } from '../../shared/launcher/brightness';
import type { ReadingLine } from '../../shared/launcher/readAloud';
import { SystemCommands } from './features/system';
import { CARDS } from './system/cards';
import { PhraseRows } from './system/phrases';
import { dontSleepFeature } from './system/dontSleep';
import { topFeature } from './system/top';
import { Ending, quitAppWith } from './system/ending';
import { ProcessLists } from './system/processLists';
import { PortsList } from './features/ports';
import { UntilFinished } from './features/untilFinished';
import { SleepHolders } from './features/sleepHolders';
import { KillByName } from './features/killByName';
import { killFeature } from './system/kill';
import { batteryFeature } from './system/battery';
import { diskSpaceFeature } from './system/diskSpace';
import { myIpFeature } from './system/myIp';
import { uptimeFeature } from './system/uptime';
import { uuidFeature } from './system/uuid';
import { SleepLater } from './features/sleepLater';
import { sleepLaterFeature } from './system/sleepLater';
import { lookUpFeature } from './system/lookUp';
import { isDownFeature } from './system/isDown';
import { ReadList } from './system/readList';
import { cameFromFeature } from './system/cameFrom';
import { wakesFeature } from './system/wakes';
import { crashesFeature } from './system/crashes';
import { intelAppsFeature } from './system/intelApps';
import { nearbyFeature } from './system/nearby';
import { printingFeature } from './system/printing';
import { serversFeature } from './system/servers';
import { resetPermissionFeature } from './system/resetPermission';
import { sameFilesFeature } from './system/sameFiles';
import { fileSwitchesFeature } from './system/fileSwitches';
import { reshapeFeature } from './system/reshape';
import { readAloudFeature } from './system/readAloud';
import { timedScreenshotFeature } from './system/timedScreenshot';
import { terminalHereFeature } from './system/terminalHere';
import { secureInputFeature } from './system/secureInput';
import { certificateFeature } from './system/certificate';
import { extensionsFeature } from './system/extensions';
import { sharingFeature } from './system/sharing';
import { fileDateFeature } from './system/fileDate';
import { FileDates } from './features/fileDates';
import { SplitJoin } from './features/splitJoin';
import { splitJoinFeature } from './system/splitJoin';
import { joinFiles, splitFile } from '../system/splitFiles';
import {
  connectedTo,
  fileSharingOn,
  readSharePoints,
  SHARING_ARGS,
  SHARING_FILE,
  SHARING_LIMIT_MS,
  SHARING_MAX_BYTES,
  SHARING_NETSTAT_ARGS,
  SHARING_NETSTAT_FILE,
} from '../../shared/system/sharing';
import {
  EXTENSIONS_ARGS,
  EXTENSIONS_FILE,
  EXTENSIONS_LIMIT_MS,
  EXTENSIONS_MAX_BYTES,
  readExtensions,
} from '../../shared/system/extensions';
import { readCertificate } from '../system/certificate';
import {
  IOREG_ARGS,
  IOREG_FILE,
  SECURE_INPUT_LIMIT_MS,
  SECURE_INPUT_MAX_BYTES,
} from '../../shared/system/secureInput';
import {
  foldersNamed,
  readFinderFolder,
  TERMINAL_LIMIT_MS,
  TERMINAL_MAX_BYTES,
  terminalProgram,
} from '../../shared/system/terminalHere';
import {
  screencaptureArgs,
  screenshotName,
} from '../../shared/system/timedScreenshot';
import {
  CHFLAGS_FILE,
  chflagsArgs,
  FLAGS_LIMIT_MS,
  FLAGS_MAX_BYTES,
  flagsArgs,
  readFlags,
  runnableMode,
  STAT_FILE,
} from '../../shared/system/fileSwitches';
import { sameBytes, smallBytes } from '../system/sameFiles';
import {
  RESET_LIMIT_MS,
  RESET_MAX_BYTES,
  TCCUTIL_FILE,
} from '../../shared/system/resetPermission';
import { sshKeyFeature } from './system/sshKey';
import { readPublicKeys, readSshConfig } from '../system/ssh';
import { readSshHosts, SSH_FOLDER } from '../../shared/system/ssh';
import {
  CANCEL_FILE,
  JOBS_ARGS,
  LPSTAT_FILE,
  PRINT_LIMIT_MS,
  PRINT_MAX_BYTES,
  PRINTERS_ARGS,
  readJobs,
  readPausedPrinters,
} from '../../shared/system/printing';
import {
  ARP_ARGS,
  ARP_FILE,
  NEARBY_LIMIT_MS,
  NEARBY_MAX_BYTES,
  readNearby,
} from '../../shared/system/nearby';
import { HEADER_BYTES } from '../../shared/system/intelApps';
import { readStart } from '../system/fileStart';
import { REPORTS_FOLDER } from '../../shared/system/crashes';
import {
  PMSET_LOG_ARGS,
  WAKES_LIMIT_MS,
  WAKES_MAX_BYTES,
} from '../../shared/system/wakes';
import {
  CAME_FROM_LIMIT_MS,
  CAME_FROM_MAX_BYTES,
  cameFromArgs,
  MDLS_FILE,
  readWhereFroms,
} from '../../shared/system/cameFrom';
import { NetworkUseList } from './features/networkUse';
import { networkUseFeature } from './system/networkUse';
import { checksumFeature } from './system/checksum';
import { sha256File } from '../system/checksum';
import { macDetailsFeature } from './system/macDetails';
import {
  readSystemVersion,
  SYSTEM_VERSION_FILE,
  type SystemVersion,
} from '../../shared/system/macDetails';
import {
  POWER_ARGS,
  POWER_FILE,
  POWER_LIMIT_MS,
  readBatteryHealth,
} from '../../shared/system/answers';
import { localAddresses } from '../../shared/system/network';
import {
  slowArgs,
  TASKPOLICY_FILE,
  TASKPOLICY_LIMIT_MS,
  TASKPOLICY_MAX_BYTES,
} from '../../shared/system/holds';
import { awakeWhyFeature } from './system/awakeWhy';
import { TopList } from './features/top';
import { Holds, sendHoldSignal } from './system/holds';
import { FixSomething } from './features/fixSomething';
import { fixFeature } from './system/fix';
import { HiddenSwitches } from './features/hiddenSwitches';
import { switchesFeature } from './system/switches';
import { readDefault, runDefaults } from '../system/defaults';
import { BackgroundServices } from './features/backgroundServices';
import { servicesFeature } from './system/services';
import { readLaunchAgents } from '../system/launchAgents';
import { VpnList } from './features/vpn';
import { BigFolders } from './features/bigFolders';
import { bigFoldersFeature } from './system/bigFolders';
import { readFolderEntries } from '../system/folderEntries';
import { WhatsUsing } from './features/whatsUsing';
import { whatsUsingFeature } from './system/whatsUsing';
import { readDisks } from '../system/disks';
import { BackUpNow } from './features/backUpNow';
import {
  type FolderCommandsDeps,
  OfflaneFolderCommands,
} from './features/offlaneFolder';
import { backUpNowFeature } from './system/backUpNow';
import { SecurityCheckList } from './features/securityCheck';
import { securityCheckFeature } from './system/securityCheck';
import { SoftwareUpdates } from './features/softwareUpdates';
import { softwareUpdatesFeature } from './system/softwareUpdates';
import {
  SECURITY_LIMIT_MS,
  SECURITY_MAX_BYTES,
} from '../../shared/system/security';
import {
  readBackupStatus,
  readDestinations,
  TM_DESTINATIONS_ARGS,
  TM_LIMIT_MS,
  TM_MAX_BYTES,
  TM_STATUS_ARGS,
  TMUTIL_FILE,
} from '../../shared/system/timeMachine';
import { vpnFeature } from './system/vpn';
import {
  readVpnList,
  SCUTIL_FILE,
  VPN_LIMIT_MS,
  VPN_LIST_ARGS,
  VPN_MAX_BYTES,
} from '../../shared/system/vpn';
import {
  LAUNCHCTL_FILE,
  LAUNCHCTL_LIMIT_MS,
  LAUNCHCTL_LIST_ARGS,
  LAUNCHCTL_MAX_BYTES,
  readLaunchctlList,
} from '../../shared/system/services';
import { MacSlow, readBoardOnce } from './features/macSlow';
import { slowFeature } from './system/slow';
import { slowReadingOf } from '../../shared/system/slow';
import {
  type ReadSystemShortcuts,
  SystemHotkeys,
} from './features/systemHotkeys';
import { Timers } from './features/timers';
import { BrowserTabs } from './browserTab';
import { FOLDER_LEVELS, FOLDER_MS, scanFolder } from './folders';
import { Held } from './held';
import { heldSaveTargets, listedSaveTargets, valuesOf } from './heldRun';
import { Intake } from './intake';
import { type NoteWindow, RunNotes } from './notify';
import { CopiedFiles, CopyClock, waitsForFinder } from './copiedFiles';
import { CopiedThings, type PasteClipboard, readPasted } from './pasted';
import type { PermissionRow } from '../../shared/launcher/permissions';
import { Permissions } from './permissions';
import {
  type AppEntry,
  AppIndex,
  appVersion,
  DEFAULT_EXTRA_APPS,
  defaultRoots,
  readPlistWithPlutil,
  scanApps,
} from './providers/apps';
import { accountRows } from './features/account';
import { type FetchIcon, Favicons } from './features/favicons';
import { ExchangeRates, type FetchRates } from './features/rates';
import { BluetoothSleep } from './features/bluetoothSleep';
import { DiskImageInstaller, macDiskImageSystem } from './features/diskImages';
import { SystemAlerts } from '../system/alerts';
import { type FetchAddress, runCommand, SystemGauges } from '../system/gauges';
import { Sampler } from '../system/sample';
import { ActivityBoard } from '../system/activity';
import { isAlive, ProcessEnder, sendSignal } from '../system/endProcess';
import { Ports } from '../system/ports';
import {
  Processes,
  READ_LIMIT_MS,
  READ_MAX_BYTES,
  type RunProgram,
  runProgram,
} from '../system/processes';
import { PS_FILE, PS_USAGE_ARGS, readPsUsage } from '../../shared/system/top';
import {
  FIX_STEP_LIMIT_MS,
  FIX_STEP_MAX_BYTES,
  KILLALL_FILE,
} from '../../shared/system/fixes';
import {
  PMSET_ASSERTION_ARGS,
  PMSET_FILE,
  readSleepHolders,
} from '../../shared/system/sleepHolders';
import {
  type ActivityHistoryPage,
  type ActivityLive,
  appPathOf,
} from '../../shared/system/activity';
import {
  GAUGE_NAMES,
  GAUGES,
  type GaugeLine,
  type GaugeMenu,
  gaugesOf,
  isGaugeId,
} from '../../shared/system/gauges';
import { ALERTS, type AlertSettings } from '../../shared/system/alerts';
import { InputSourceSwitch } from './features/inputSource';
import { Place } from './features/place';
import { FileContents } from './providers/fileContents';
import {
  forkIndexProcess,
  IndexProcess,
  type IndexProcessHandle,
} from './fileIndex/client';
import { FileIndexHost, type FileIndexHostDeps } from './fileIndex/host';
import { FileAccess } from './fileAccess';
import { hasFullDiskAccess } from './fileIndex/access';
import { FileSearch, type FileSearchOptions } from './providers/files';
import { IgnoreFile } from './providers/ignore';
import {
  askForFinder,
  FinderSelection,
  finderFolder,
  finderSelection,
  FinderWarmUp,
  selectFinder,
} from './providers/finder';
import {
  ICON_PX,
  IconCache,
  iconKey,
  makeAppIcon,
  MAX_ICON_KEYS,
} from './providers/icons';
import { Outputs } from './providers/outputs';
import { RecentFiles, screenshotsFolder } from './providers/recent';
import { createSettingsOptions } from './providers/settingsOptions';
import { drawWithScript, SystemIcons } from './providers/systemIcons';
import { AppUsage, type AppUses } from './providers/usage';
import { AppSearch, checkSearch } from './search';
import { type LauncherTracer, launcherTracer, type SearchTrace } from './trace';
import { type Clock, Scheduler } from './scheduler';
import { type IndexerDeps, ScreenshotIndexer } from './screenshots/indexer';
import { watchFolder } from './screenshots/watch';
import { type ReadPicture, ReadQueue } from './screenshots/queue';
import { pictureReader } from './screenshots/read';
import { showItemEffects } from './showItem';
import { type LauncherStillNeeded, launcherStillNeeded } from './stillNeeded';
import { type FolderGuard, type LauncherShown, LauncherStore } from './store';
import { runInTurns, runThrough, type Steps, timedSteps } from './turns';
import { createLauncherUsage, type LauncherUsageDeps } from './usage';
import { launcherUndoSteps, undoFirst, undoNext, UndoWatch } from './undoOrder';
import { Views } from './views';
import { actionsFor, LEARN_MS, launcherPaths } from './windowActions';

/** What the launcher is told of this Mac, by main, which keeps it. */
export interface LauncherMac {
  state(): MacState;
  /** The engines a tool's Engine option offers here; none without one. */
  offers(toolId: string): EngineOffer[];
  /** The engine `area`'s work runs on for a tool whose Engine option is
   *  for other work (what hears Burn In Subtitles' speech). */
  first?(toolId: string, area: EngineArea): EngineOffer | null;
  /** Why macOS can't run a tool that has no Engine option, if it can't. */
  reason(toolId: string): Reason | null;
  /** The languages the person reads, in the system's order. */
  preferred(): readonly string[];
}

/** The clipboard, as the service reads it: it never writes it (that is
 *  the screen's, as an effect). */
export interface LauncherPasteboard extends PasteClipboard {
  /** The picture on it as PNG; one over `max` bytes isn't read. */
  readImage(max: number): Promise<Buffer | 'too-big' | null>;
}

/** Pictures the service makes: macOS draws them. */
export interface LauncherImages {
  /** A file's thumbnail, `px` high, as a data URL. */
  thumbnail(file: string, px: number): Promise<string>;
  /** An app's icon as Quick Look draws it, `px` a side, as PNG. */
  appIcon(appPath: string, px: number): Promise<Buffer>;
  /** A copied picture's size, and its thumbnail as PNG. */
  clipThumbnail(
    png: Buffer,
  ): Promise<{ width: number; height: number; thumbnail: Buffer }>;
  /** Width over height of a picture given as a data URL, or null. */
  aspectOf(picture: string): number | null;
}

/** Notifications, which only the service posts. */
export interface LauncherNotifier {
  /** Shows one; clicked, shows `file` in Finder. `refused` is called if
   *  macOS won't show it. */
  show(
    note: { title: string; body: string; file?: string },
    refused: () => void,
  ): void;
  /** One for a run that ended, with buttons (notify.ts). */
  make(options: {
    title: string;
    body: string;
    buttons: readonly string[];
  }): NoteWindow;
}

/** What the person is asked to choose in a dialog. */
export type Choice = LauncherChoice;

/**
 * What only the launcher's screen knows or does, asked by the service. A
 * face answers for itself: what shows, its hotkey, the dialogs it puts up.
 */
export interface LauncherFace {
  /** Tells the launcher page something, by its channel. Nothing if there
   *  is no page. */
  publish(channel: string, data: unknown): void;
  /** Whether the panel shows now. */
  visible(): boolean;
  /** The launcher has been turned on or off: its panel, hotkey and pill
   *  are made, or let go of. */
  turnOn(): void;
  turnOff(): void;
  /** Takes `accelerator` as the panel's hotkey; whether macOS gave it. A
   *  screen in another process answers once it has asked. */
  holdHotkey(accelerator: string): boolean | Promise<boolean>;
  /** The panel's hotkey now, and whether macOS gave it. */
  hotkey(): { accelerator: string; ok: boolean } | null;
  /** Registers an item's hotkey, or lets go of one. A screen in another
   *  process can't say at once whether macOS gave it: `settled` says so
   *  once it knows, and `ok` is its guess meanwhile. */
  registerHotkey(
    accelerator: string,
    onPress: () => void,
  ): { ok: boolean; settled?: Promise<boolean> };
  unregisterHotkey(accelerator: string): void;
  /** The menu bar icon is to be put in, taken out or redrawn. */
  syncMenuBar(): void;
  /** Whether the menu bar icon shows (a timer there needs no panel). */
  menuBarShown(): boolean;
  /** Has the person choose; nothing if they don't. */
  choose(choice: Choice): Promise<string[]>;
  /** Whether pasting can be done on this Mac, and now. */
  canPaste(): boolean;
  pasteReady(): boolean;
  /** What is selected in the app in front, once the panel is out of the
   *  way; null for nothing. */
  selectedText(): Promise<string | null>;
  /** Whether Offlane has Accessibility; macOS asks, if `ask`. */
  trusted(ask: boolean): boolean;
  /** Whether Offlane opens at login, and turns that on or off. */
  openAtLogin(): OpenAtLogin | null;
  setOpenAtLogin(on: boolean): void;
  /** Runs `fn` once the main window's page has drawn its first frame. */
  afterFirstPaint(fn: () => void): void;
  /** A hotkey's run, followed near the pointer while there is no panel. */
  followRun(runId: string): void;
  /** How the run followed there goes. */
  runsChanged(): void;
  /** Shows an overlay away from the panel, in place of any with its id;
   *  whether it was asked for. A press on one whose clicks don't go
   *  through calls `onPress`, with the id of the row pressed or null; a
   *  key or a drag on a grid calls `onInput`. Missing from a screen that
   *  shows none: then nothing is shown. */
  showOverlay?(
    view: OverlayView,
    onPress?: (itemId: string | null) => void,
    onInput?: (input: GridInput) => void,
  ): boolean;
  /** The overlay with that id goes, if it shows. */
  hideOverlay?(id: string): void;
}

/** What the launcher's service needs from the rest of main. */
export interface LauncherServiceDeps {
  /** The tests' hidden mode: it never shows, but Settings still works. */
  hidden: boolean;
  /** Programs the person installed: Download Video is listed only when
   *  yt-dlp is turned on. */
  externalTools: ExternalTools;
  /** Whether sign-in is on in this run: the Offlane Account command is
   *  listed, and runs, only while it is. */
  accounts?: () => boolean;
  /** The app's own settings, which a backup carries with the launcher's. */
  appSettings?: AppSettings;
  /** Downloads, for the Pause and Resume All Downloads commands. */
  manager: DownloadManager;
  /** The tools' jobs, for quick conversions. */
  tools: ToolQueue;
  /** The tools there are, from their folders. */
  catalog: ToolCatalog;
  /** The tools a recipe may name, as it is checked against them. */
  recipeTools?: RecipeTools;
  /** Where downloads and tools save, for Show Download Folder. */
  getSaveFolder: () => string;
  /** Whether a folder is one Offlane deletes files from by itself (its
   *  captures): a recipe's results are never saved beside them. */
  cleared?: (dir: string) => boolean;
  /** Whether a folder is where Offlane keeps what is pasted or recorded
   *  for a while: a recipe's results are never saved beside them. */
  temporary?: (dir: string) => boolean;
  /** The Offlane folder in use, which recipes, folder rules and Disk Tidy
   *  keep out of. File search lists its results, and leaves out what
   *  Offlane writes in it. */
  offlaneFolder?: Pick<OfflaneFolderInUse, 'now' | 'inSupport' | 'leftAlone'>;
  /** The Offlane folder's service, for its commands and the line said
   *  when it needs something. */
  folderCommands?: FolderCommandsDeps;
  /** The files downloads, tools and recipes made that are still there, and
   *  which file is one of them. */
  savedFiles: Pick<SavedFiles, 'there' | 'known' | 'moveOne'>;
  /** Keeps a file's path by a token, for opening it in a tool. */
  sessions: SessionStore;
  /** A file's picture and length, for History. */
  previewFile: (file: string) => Promise<FilePreview>;
  /** The toolkit's ffmpeg and ffprobe, or null while it isn't installed:
   *  what is held is looked at with them. Without, only sizes are known. */
  ffmpegTools?: () => { ffmpeg: string; ffprobe: string } | null;
  /** Opens a held PDF to say its pages, or that it is locked. Without, only
   *  a PDF's size is known. */
  readPdf?: ReadPdf;
  /** The camera RAW reader: a held RAW file's camera, exposure and date,
   *  and its picture from the camera's preview, while it is installed. */
  rawReader?: RawReader;
  /** History has changed. */
  sessionsChanged: () => void;
  /** The toolkit a tool needs that isn't installed, by name ("Media"), or
   *  null: its rows say so, and open the tool, where it is installed. For
   *  a run on `engine` (null for a tool with no Engine option) and the
   *  files called `names`, as macOS's engine may need none. */
  missingToolkit?: (
    toolId: string,
    engine: EngineOffer | null,
    names: readonly string[],
  ) => string | null;
  /** What this Mac can do, for the tools that use macOS itself: their rows
   *  are dimmed with why one can't run, and a language only the Mac can
   *  give is chosen from its lists. */
  mac?: LauncherMac;
  /** The settings each tool was last run with, to run with again. */
  toolSettings?: Pick<ToolSettings, 'get' | 'note'>;
  /** Where the launcher keeps what it remembers: userData/launcher.json.
   *  Its caches go beside it, in userData/launcher/. */
  storeFile: string;
  /** Reads the shortcuts macOS has for itself, to say which hotkeys it
   *  would take first; with none, nothing is known of them. */
  systemShortcuts?: ReadSystemShortcuts;
  /** The app's version, the person's home folder and the system's locale. */
  version: string;
  home: string;
  locale: () => string;
  /** Whether a folder is there, for the folders everyone has; a fake in
   *  tests. Asked only as one is searched for or run, never at start. */
  folderExists?: (where: string) => boolean;
  /** How hotkeys made of Combo Key's modifiers are shown, while it runs;
   *  left out, or null, while it doesn't. */
  comboKey?: () => ComboShown | null;
  /** Wraps the database's keys with one macOS keeps in the Keychain. */
  keys: KeySealer;
  /** Moves a file to the Trash. */
  trash: (file: string) => Promise<void>;
  /** Reads the clipboard. */
  pasteboard: LauncherPasteboard;
  /** The engine translations run on here, for Translate in the launcher.
   *  Without it nothing is translated there. */
  translation?: TranslationEngine;
  /** The core's Quick Add, for its view in the launcher. Without it
   *  nothing is added there. */
  quickAdd?: Pick<QuickAdd, 'preview' | 'add' | 'undo' | 'latest' | 'watch'>;
  /** The core's Agenda, for its view and the Next Event row. Without it
   *  no event is listed. */
  agenda?: Pick<Agenda, 'week' | 'allow'>;
  /** The core's Today, for its view. Without it, or the Agenda, no day is
   *  shown. */
  today?: Pick<
    Today,
    'day' | 'allowReminders' | 'tick' | 'moveToTomorrow' | 'focus'
  >;
  /** The launcher's native module: the app in front, Automation. */
  native: () => LauncherNative | null;
  /** The core's one input monitor, which the launcher's features share
   *  with the tweaks: there is one tap, so there must be one owner of its
   *  rules. Without it, the launcher makes its own. */
  input?: InputMonitor;
  /** The app that opens a link, by its scheme. */
  appForLink: (
    url: string,
  ) => Promise<{ name: string; path: string; icon: () => string }>;
  images: LauncherImages;
  notifier: LauncherNotifier;
  face: LauncherFace;
  /** Carries out effects in order (the screen's executor). */
  carryOut: CarryOut;
  /** Passes a page of the main window to the app itself, where the screen
   *  this call's effects go to isn't the app's own (see ActionDeps). */
  pageToApp?: (request: OpenRequest) => boolean;
  /** Where the launcher's use is counted, for a person who shares
   *  anonymous usage data. Without it nothing is counted. */
  usage?: LauncherUsageDeps;
  /** Asks a site for its icon, once the person has chosen that quicklinks
   *  show them. Without it none is asked. */
  fetchIcon?: FetchIcon;
  /** Asks the European Central Bank for the day's exchange rates, which
   *  the calculator converts money with. Without it none are asked for,
   *  and those kept on disk, if any, are used. */
  fetchRates?: FetchRates;
  /** Asks Apple Maps how long a journey takes, for travel time in the
   *  launcher. Without it no journey is offered. */
  travel?: AskTravel;
  /** Reads the text in a picture, in place of this Mac's engines; for
   *  tests. */
  readPicture?: ReadPicture;
  /** Asks an echo for the Mac's public address, as the network gauge's
   *  menu opens. Without it the address is never asked for. */
  fetchAddress?: FetchAddress;
  /** Calls `fn` each time the Mac wakes. */
  onWake: (fn: () => void) => void;
  /** Calls `fn` each time the Mac is about to sleep or its screen locks. */
  onAway?: (fn: () => void) => void;
  /** Calls `fn` each time the Mac is about to sleep, and only then. */
  onSleep?: (fn: () => void) => void;
  /** Quits Offlane (Restart, Shut Down and Log Out ask it first). */
  quit: () => void;
  /** Where apps and files are found, in place of this Mac's own; none
   *  outside a test server. */
  finders?: LauncherFinders;
  /** The Mac helper's sound devices, for Next Output and Mute All
   *  Microphones. Without it none is changed. */
  sound?: () => SoundHelper | null;
  /** The Mac helper's microphone, for Speak to Type. Without it nothing
   *  is heard. */
  speech?: () => SpeakHelper | null;
  /** The Mac helper's side of Permission Check. Without it the check asks
   *  only in the core. */
  permissionHelper?: () => PermissionHelper | null;
  /** Captures of the screen, which the core keeps. Without them none is
   *  taken here. */
  captures?: () => CaptureTaker | null;
  /** Told of each run started here on files as it starts and as it ends,
   *  whether or not the launcher shows it: a capture's card follows the
   *  run on its capture by this. */
  onRun?: (event: QuickRunEvent) => void;
  /** Recordings of the screen, which the core keeps. Without them none is
   *  made here. */
  recordings?: () => Recorder | null;
  /** Where Search Recordings finds words, and where a passage found is
   *  opened. Without them nothing is searched. */
  recordingWords?: SaidSources & {
    momentOf(key: string, at: number | null): Promise<SaidMoment | null>;
    /** The Recordings Library's folder, watched while it is searched. */
    folder(): string | null;
  };
  /** The speech engines that write what Speak to Type hears. Without them
   *  nothing is typed. */
  speechEngines?: SpeakEngines;
  /** Told of what Speak to Type typed, and where. */
  spoken?: (said: SpeakTyped) => void;
  /** Times each search part by part, in place of the one the environment
   *  turns on; for tests. */
  tracer?: LauncherTracer;
}

/**
 * Apps, how much each is used and files, found some other way than by
 * looking at this Mac's app folders and asking Spotlight: a test server's
 * fixtures, so what a client sees is the same on any machine.
 */
export interface LauncherFinders {
  /** Every installed app, in place of a scan of the app folders. */
  apps?: () => Promise<AppEntry[]>;
  /** How much each app is used, by bundle id. */
  appUses?: () => Promise<AppUses>;
  /** How files are found: `index` stands in for Offlane's file index,
   *  and `spawn` for mdfind in a search of what is inside them. */
  files?: FileSearchOptions;
  /** How the file index is kept: what stands in for the clock, the check
   *  for Full Disk Access, and the index's own process. */
  fileIndex?: Partial<Pick<FileIndexHostDeps, 'checkAccess' | 'clock'>> & {
    /** Starts the process that keeps the index. */
    fork?: () => IndexProcessHandle;
    /** The clock of the wait for Full Disk Access, while it is asked for. */
    accessClock?: Clock;
  };
  /** How screenshots and screen recordings are found, looked at and
   *  watched for, in place of Spotlight and the folder macOS saves them
   *  in. */
  captures?: Pick<IndexerDeps, 'find' | 'stat' | 'folder' | 'watch'>;
}

/** Disk Tidy's parts, each with its own last scan. */
export interface LauncherTidy {
  disk: DiskTidy;
  duplicates: DuplicateFinder;
  apps: AppTidy;
}

/** Finder empties the Trash, as its own command does; it may take
 *  minutes, and shows its own progress. */
const EMPTY_TRASH = `with timeout of 600 seconds
  tell application "Finder" to empty trash
end timeout`;

/** The login items System Events keeps, a line for each: its name and the
 *  path it opens, apart by a tab. */
const LOGIN_ITEMS = `set out to ""
tell application "System Events"
  repeat with one in login items
    set out to out & (name of one) & tab & (path of one) & linefeed
  end repeat
end tell
return out`;

/** The launcher's service, as its screen and main use it. */
export interface LauncherService {
  /** Turns it on, if it is, once its screen can answer what it asks. */
  start(): void;
  /** A screen has joined, in place of any before: while it is on, it is
   *  told to turn on, given the hotkeys and has its menu bar icon drawn,
   *  as the first screen was when it started. */
  screenJoined(): void;
  /** What it remembers of use (frecency) and its settings; flushed on quit. */
  store: LauncherStore;
  /** The installed apps, while the launcher is on. */
  apps(): AppIndex | null;
  /** Whether it is turned on. */
  isOn(): boolean;
  /** Pad's pages, kept in the launcher's database: for Pad's methods. */
  pad: Pad;
  /** Recipes, kept in the launcher's database: for their methods. */
  recipes: RecipeStore;
  /** Lists quicklinks, colour schemes, window layouts and work lists from
   *  `shown` from now, or from the store again with null: the Offlane
   *  folder's part holds back what it takes in until it is all in. With
   *  `guard`, a quicklink taken in from the folder is refused as it opens
   *  if it leads into the folder. */
  listFrom(shown: LauncherShown | null, guard?: FolderGuard | null): void;
  /** Runs recipes, and the two steps "Do the same again" runs. */
  recipeRuns: RecipeRunner;
  /** Projects, kept beside the launcher's database, and what opens and
   *  closes them: for their methods. */
  projects: ProjectStore;
  projectOpener: ProjectOpener;
  /** Folder rules, which run recipes on files arriving in folders. */
  folderRules: FolderRules;
  /** Search Recordings' index of what was said, for its methods. */
  recordingWords: SaidIndex;
  /** Recipes in Finder's right-click menu; none in the tests' hidden
   *  mode, which never writes outside its own folders. */
  finderActions: FinderActions | null;
  /** Typed Expansions, for its tweak: the keywords, and what is done when
   *  one is typed. */
  expansions: TypedExpansions;
  /** The Offlane folder was chosen, moved or is no longer used. File
   *  search looks only at the old place and the new one; the scripts in
   *  Offlane's own folder are moved into it, and the scripts folder is
   *  read again. */
  offlaneFolderChanged(): void;
  /** Disk Tidy's three parts, for its methods: what can go from the home
   *  folder's caches and the like, copies and similar pictures, and apps,
   *  what removed ones left and login items. */
  tidy: LauncherTidy;
  /** Saving and forgetting the displays' arrangement, for its tweak. */
  displays: Pick<DisplayKeeper, 'save' | 'forget'>;
  /** Window Layouts' green button and snapping, for their tweaks: they
   *  move a window, and remember where it was, as the layout commands do. */
  layouts: Pick<
    WindowLayouts,
    | 'canFillAt'
    | 'greenButton'
    | 'canSnap'
    | 'windowUnder'
    | 'displays'
    | 'snapPreview'
    | 'snap'
  >;
  /** Overlays on its screen, for tweaks that show a HUD or a list: shown
   *  in place of any with the same id, and whether it was asked for. A
   *  press on one comes to `onPress`, with the row's id or null. */
  overlays: {
    show(view: OverlayView, onPress?: (itemId: string | null) => void): boolean;
    hide(id: string): void;
  };
  /** Window List's windows, for Window Cycler's tweak: by last use, in the
   *  order Window List alone keeps, brought forward, and their pictures. */
  windows: Pick<
    WindowList,
    'byUse' | 'bringForward' | 'cyclerImage' | 'cyclerClosed'
  >;
  /** Character Finder's characters, for finding one by name while typing
   *  in another app: what a name finds, remembering one as used, and
   *  putting one in place of what was typed (an `expand` effect). */
  characterNames: {
    find(name: string, limit: number): CharacterMatch[];
    used(character: string): void;
    /** Whether keys can be pressed and pasted in the app in front now. */
    pasteReady(): boolean;
    /** Whether a password field, say, has the keyboard to itself now. */
    secureInput(): boolean;
    carryOut(effect: Extract<Effect, { kind: 'expand' }>): Promise<boolean>;
  };
  /** What macOS lets the launcher do, read without asking. */
  permissions(): PermissionRow[];
  /** Gets it ready to answer at once, while it is on: the list of apps
   *  scanned again, and the database open for what keeps things in it. */
  warm(): Promise<void>;
  /** What the page asks on every show. */
  state(): LauncherState;
  /** The panel is about to show: whether it shows what it had as it hid
   *  (what was typed, the view it was in), which Settings › Launcher keeps
   *  for a while, or main search with nothing typed. */
  shown(): boolean;
  /** The panel has hidden. Unless its place is kept, its page has cleared
   *  itself, and what was found for that show is forgotten. */
  hidden(): void;
  /** Whether the panel shows now, as its screen last said. */
  visible(): boolean;
  /** Calls `listener` each time the panel has hidden; the function given
   *  back stops that. */
  onHidden(listener: () => void): () => void;
  /** Whether Speak to Type is listening now. */
  listening(): boolean;
  run(request: unknown): Promise<Acted<RunResult>>;
  actions(request: unknown): ActionDescriptor[];
  /** Searches; `trace`, if given, is the search's trace, which the caller
   *  ends. Without it the search makes its own, ended as it answers. */
  search(request: unknown, trace?: SearchTrace): SearchResponse;
  /**
   * Searches as `search` does, then gives what it found to `answer`, but
   * gives way: the process reads what comes in between the search's
   * sources, and once a later `searchLatest` or `cancelSearch` of the same
   * connection has begun, or `signal` aborts, it stops there and resolves to null, with nothing
   * more done. For the last search, the answer is the one `search` gives.
   */
  searchLatest<T>(
    request: unknown,
    answer: (found: SearchResponse) => T,
    options?: {
      trace?: SearchTrace;
      signal?: AbortSignal;
      /** Whose search this is: only that connection's next search, or
       *  its cancel, takes its place. */
      connection?: string;
    },
  ): Promise<T | null>;
  /** A trace for a search of `query`, beginning now (see trace.ts): one
   *  that times nothing unless the trace is turned on. */
  traceSearch(query: string, traceId?: string): SearchTrace;
  /** Stops the search under way of `connection`, main search and files;
   *  without one named, every search. */
  cancelSearch(connection?: string): void;
  /** Forgets the views open and stops the search under way, for a client
   *  that used them and went; nothing else it keeps is touched. */
  dropViews(): void;
  searched(text: unknown): void;
  holdItems(request: unknown): Promise<HeldState | null>;
  release(request: unknown): void;
  /** Holds files or a link given by the screen (dropped, the Dock's, the
   *  main window's); `paths` and `url` are untrusted. With `show`, the panel
   *  is shown first, and the files are held only if a screen showed it. */
  holdFiles(
    paths: unknown,
    add: boolean,
    via: 'drop' | 'dock' | 'app',
    show?: boolean,
  ): Promise<HeldState | HeldShown | null>;
  holdLink(url: unknown): void;
  paste(): Promise<PasteAnswer>;
  chooseFiles(): Promise<void>;
  dragOut(id: unknown): Acted<void>;
  /** Where a held row's run would save, for each file it would be given:
   *  as ↵ runs it, or (`elsewhere`) as ⌘K's saving the other way once
   *  does. Nothing is run or changed (see heldRun.ts). */
  heldSaveTargets(
    row: string,
    elsewhere: boolean,
  ): Promise<SaveTargets<HeldSaveInput>>;
  /** Where ↵ on a file listed for a tool picked first would save, by the
   *  tool's id and the listed row's: the same answer, before the file is
   *  held. Nothing is held, run or changed (see heldRun.ts). */
  listedSaveTargets(
    tool: string,
    file: string,
    elsewhere: boolean,
  ): Promise<SaveTargets<HeldSaveInput>>;
  viewSearch(viewId: unknown, query: unknown, filter: unknown): unknown;
  gridSearch(viewId: unknown, query: unknown, filter: unknown): unknown;
  formSubmit(viewId: unknown, values: unknown): unknown;
  formResolve(viewId: unknown, text: unknown): unknown;
  formTool(viewId: unknown, tool: unknown): unknown;
  typed(request: unknown): TypedAnswer;
  undo(): Promise<string>;
  /** What undo would take back now, and until when, without doing it. */
  undoNext(): UndoNext;
  /** Runs the item a link names; the link is untrusted. */
  deepLink(link: unknown): Promise<void>;
  jobAction(
    id: unknown,
    action: unknown,
  ): Promise<Acted<{ ask?: string; job?: string }>>;
  icons(keys: unknown): Promise<Record<string, string>>;
  /** A run being followed by the pill, as it shows it. */
  pillOf(runId: string): PillView | null;
  /** The files given to the main window, and the rows for them. */
  windowActions(given: unknown): Promise<WindowActions>;
  /** The files the main window's ⌘⇧K hands the launcher. */
  launcherPaths(request: unknown): Promise<string[]>;
  /** The menu bar's menu as it is now, given the panel's hotkey. */
  menu(hotkey: string | null): TrayState;
  /** The time the next timer ends, for the menu bar. */
  nextTimer(): number | null;
  /** The menu bar's gauges as they are drawn now. */
  gauges(): GaugeLine[];
  /** A gauge's menu, as it opens; `id` is untrusted. */
  gaugeMenu(id: unknown): Promise<GaugeMenu>;
  /** Starts Test Connection, unless one is under way. */
  testConnection(): void;
  /** An Activity Board opens or closes on `connection`; the latest reading
   *  while one is open, if there is one yet. */
  activityWatch(connection: string, on: boolean): ActivityLive | null;
  /** One page of the Activity Board's history, the oldest first. */
  activityHistory(after?: number, limit?: number): ActivityHistoryPage;
  /** A connection closed: a board it had open closes with it. */
  forgetActivity(connection: string): void;
  /** External Display Brightness's lines for the menu bar's menu. */
  brightness(): Promise<BrightnessLine[]>;
  /** A display's brightness or contrast slider moved, in percent. */
  setBrightness(
    id: string,
    change: { brightness?: number; contrast?: number },
  ): Promise<void>;
  /** The microphones Speak to Type can hear, to choose from. */
  microphones(): Promise<Microphone[]>;
  cancelTimer(id: string): void;
  /** Reads a text result aloud; the note is for the person, or null. */
  readAloud(text: string): Promise<{ note: string | null }>;
  /** Whether clipboard history is recording, paused, or neither. */
  clipboardState(): 'off' | 'on' | 'paused';
  pauseClipboard(): void;
  resumeClipboard(): void;
  /** Opens a route of the main window's page. */
  openPage(route: string): Promise<Acted<void>>;
  /** Shows the panel at one item, by its id, on the launcher's screen:
   *  its row alone, or a quicklink's form with its folder button pressed.
   *  Nothing is run by it. Throws, with what to say, for one that isn't
   *  there or can't be shown, and while the launcher is off; `shown` is
   *  false where no screen showed it. `itemId` is untrusted. */
  showItem(itemId: string, chooseFolder: boolean): Promise<{ shown: boolean }>;
  /** Watches the clipboard while it is turned on and the launcher is. */
  holdHistory(on: boolean): void;
  /** The button of the first-run walkthrough's step `from` was pressed:
   *  the step to show next, or null after the last. */
  walkthroughNext(from: WalkStep): Walkthrough | null;
  /** The first-run walkthrough was skipped: it isn't shown again. */
  walkthroughSkip(): void;
  /** Colour Schemes: the list, and each change to it. A change answers
   *  with the list as it then stands, and is told to the screen. */
  schemes: Pick<
    Schemes,
    'view' | 'save' | 'remove' | 'importFrom' | 'switchTo'
  >;
  /** Speak to Type's history and statistics, for Settings. Each argument
   *  is untrusted. */
  speakHistory: Pick<
    SpeakHistory,
    'page' | 'remove' | 'clear' | 'stats' | 'clearStats'
  >;
  /** Work Sessions, for a face's own pages: the state, the lists saved and
   *  the history; and starting one, for Today's Focus on This. Each
   *  argument is untrusted. */
  workSessions: Pick<
    WorkSessions,
    'state' | 'saveList' | 'deleteList' | 'history' | 'forgetHistory' | 'begin'
  >;
  /** The Top-Edge Tray, for the face that draws it: what it holds, adding
   *  and taking out files, what can be done with them, and where it opens
   *  on each display. Each argument is untrusted. */
  edgeTray: Pick<
    EdgeTray,
    'state' | 'add' | 'remove' | 'clear' | 'act' | 'zones'
  >;
  settings: LauncherSettingsService;
  /** Forgets everything it keeps, settings too, and starts afresh. */
  reset(): Promise<void>;
  /** Stops reading aloud at once, as a recording starts. */
  interruptReading(): void;
  /** Deletes clipboard history, and starts it afresh if it is on. */
  clearClipboard(): Promise<void>;
  /** Stops every script running, and what each started: on quit. */
  stopScripts(): void;
  /** The Offlane folder is about to stop being used: its scripts are
   *  copied back into Offlane's own folder, which is used from then on if
   *  the Offlane folder's was. Throws, with what to say, if they couldn't
   *  be. */
  copyScriptsBack(): Promise<void>;
  /** Scripts as they join the Offlane folder's keeping in step: read
   *  again from `support/scripts` at each comparison. */
  scriptsInFolder: ListedScripts;
  /** What its parts say this Mac still lacks of what they keep, for the
   *  Offlane folder's list of it. Only read. */
  stillNeeded(): Promise<LauncherStillNeeded>;
  /** Snippets, and a launcher setting taken in as Settings changes it,
   *  for the parts that join the Offlane folder. */
  folderParts: {
    snippets: Snippets;
    setLauncherSetting(name: string, value: unknown): Promise<void>;
  };
  /** Stops what it runs on its own, as the core shuts down: scheduled
   *  waits, the clipboard watcher and the database it writes to, the app
   *  index's watchers, and scripts. What it keeps stays as it is. */
  stop(): void;
  /** What it may still be writing once stopped, for the core's shutdown to
   *  wait for before the process ends. */
  lastWrites(): LastWrites;
  /** What this Mac can do, or what is downloaded, has changed. */
  macChanged(): void;
  /** A note for the page, now or when it next shows. */
  say(note: string): void;
  /** One of the buttons of the view that asks for access to files;
   *  `choice` is untrusted. */
  fileAccess(choice: unknown): Promise<Acted<FileAccessAnswer>>;
  /** A capture sent on from its card: opened in Mark Up Image, held for
   *  its tools, or run through a recipe. `file` is the core's own. */
  sendCapture(how: CardSend, file: string): Promise<Acted<RunResult | void>>;
}

/** What Settings › Launcher can do. Every argument is untrusted. */
export interface LauncherSettingsService {
  get(): LauncherSettings;
  state(): LauncherSettingsState;
  set(patch: unknown): Promise<LauncherSettingsState>;
  resetLearning(): void;
  removeBinding(itemId: unknown): LauncherSettingsState;
  /** Settings › Keys and Names: one part of its rows, from row `from`. */
  keys(from?: number): Promise<KeysPage>;
  /** Changes a row's short name, its hotkey or both. */
  setKeys(change: KeysChange): Promise<KeysChanged>;
  removePin(id: unknown): LauncherSettingsState;
  addExcludedApp(): Promise<LauncherSettingsState>;
  removeExcludedApp(bundleId: unknown): LauncherSettingsState;
  /** Has the person choose an app that stays open as its last window
   *  closes. */
  addLastWindowApp(): Promise<LauncherSettingsState>;
  removeLastWindowApp(bundleId: unknown): LauncherSettingsState;
  requestPermission(name: unknown): Promise<Acted<void>>;
  openScriptsFolder(): Promise<Acted<LauncherSettingsState>>;
  chooseScriptsFolder(): Promise<LauncherSettingsState>;
  turnOffScripts(): Promise<LauncherSettingsState>;
  /** Moves the scripts of the folder the person chose into the Offlane
   *  folder's, as offered, and uses that from then on. */
  moveScriptsToFolder(): Promise<LauncherSettingsState>;
  /** Has the person choose a folder for the file index to look in. */
  addIndexFolder(): Promise<LauncherSettingsState>;
  /** Takes a folder off the file index's list. */
  removeIndexFolder(folder: unknown): LauncherSettingsState;
  /** Has the file index look through every folder again. */
  lookAgainForFiles(): Promise<LauncherSettingsState>;
  /** Deletes the file index, every file of it. */
  deleteFileIndex(): Promise<LauncherSettingsState>;
  resetDatabase(): Promise<LauncherSettingsState>;
}

/** The least time between two updates of the runs shown in the panel. */
const JOBS_MS = 250;

/** The most files read directly inside a folder given, of every kind
 *  together: past that only the first of each kind are offered. */
const TOP_FILES = 10_000;

/** The core's next turn, after what is waiting to be answered. */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** How long what was seen of the folders everyone has is trusted while
 *  typing: one made or removed since shows on the next search after it. */
const FOLDERS_SEEN_MS = 30_000;

/** What to do about something macOS won't let Offlane do. */
const OPEN_SETTINGS_HINT =
  'System Settings › Privacy & Security › Automation lists what Offlane may control.';

/** Where a copied picture is written for a tool to open: the system's
 *  temporary folder, which on macOS is the person's own. */
const clipboardImages = path.join(tmpdir(), 'offlane-clipboard');

/** Where a copied picture is written while its text is read, and no
 *  longer: beside those, so the two are never taken for one another. */
const clipboardReading = path.join(tmpdir(), 'offlane-clipboard-reading');

/**
 * Starts the launcher's service: what it remembers and its settings, and,
 * while it is turned on, the apps, clipboard history, snippets and scripts.
 * The screen is told to turn on through `face`.
 */
export function createLauncherService(
  deps: LauncherServiceDeps,
): LauncherService {
  const { face } = deps;
  const fx = new Effects(deps.carryOut);
  const tracer = deps.tracer ?? launcherTracer();
  const store = new LauncherStore(deps.storeFile);
  /** What lists quicklinks, schemes, layouts and work lists, where that
   *  isn't the store itself. */
  let shown: LauncherShown | null = null;
  /** The Offlane folder's guard, while a folder is in use. */
  let folderGuard: FolderGuard | null = null;
  // The second ↵ takes as long as the person chose.
  setConfirmTime(store.getSettings().confirmSeconds * 1000);

  /** Whether the launcher is on: its panel and hotkey are the screen's. */
  let on = false;
  /** What a notification couldn't say. */
  let unsaid: string | null = null;
  const folderCommands =
    deps.folderCommands && new OfflaneFolderCommands(deps.folderCommands);
  /** The installed apps, while the launcher is on. */
  let apps: AppIndex | null = null;
  /** Where its caches and its database are. */
  const launcherDir = path.join(path.dirname(deps.storeFile), 'launcher');
  const appsFile = path.join(launcherDir, 'apps-index.json');
  const roots = defaultRoots();
  // How much macOS says each app is used, to order those suggested.
  const usage = new AppUsage(deps.finders?.appUses);
  // The launcher's own use, counted for a person who shares usage data.
  const counts = createLauncherUsage(deps.usage);
  // The apps found for the page this show: forgotten each time it hides.
  const appSearch: AppSearch = new AppSearch(
    () => apps?.list() ?? [],
    () => ({ ...store.learnt(), aliases: bindings.aliases() }),
    Date.now,
    () => usage.current(),
    () => pins.state(),
  );
  // The options inside System Settings' panes, read from the Mac's own
  // files on a background turn once the launcher is on, and searched from
  // memory.
  const settingsOptions = createSettingsOptions({
    file: path.join(launcherDir, 'settings-index.json'),
    language: deps.locale,
  });
  const publish = (channel: string, data: unknown) => {
    if (on) face.publish(channel, data);
  };
  // The person's ignore file: what it names is left out of every list of
  // files found.
  // The Offlane folder's parts, for file search; none while whoever keeps
  // the folder can't say where it is.
  const offlaneParts = () => {
    try {
      return searchedFolderInUse(deps.offlaneFolder?.now() ?? null);
    } catch {
      return null;
    }
  };
  const ignoreFile = new IgnoreFile(deps.home, null, {
    folderFile: () => offlaneParts()?.ignore ?? null,
  });
  // Offlane's own index of files, the only place the files view looks for
  // them by name. Nothing of it is made or read until the person asks for
  // it. It leaves out what the ignore file names too. The service only
  // reads it; what walks the folders and writes it is a process of its
  // own, started only once the index is, so that it never slows the core.
  const {
    fork: forkFileIndex,
    accessClock,
    ...fileIndexFinders
  } = deps.finders?.fileIndex ?? {};
  const fileIndex = new FileIndexHost({
    dir: launcherDir,
    home: deps.home,
    folders: () => store.getSettings().fileIndexFolders,
    asked: () => store.getSettings().fileIndex,
    hadFullDisk: () => store.getSettings().fileIndexFullDisk,
    sawFullDisk: () => {
      if (!store.getSettings().fileIndexFullDisk) {
        store.setSettings({ fileIndexFullDisk: true });
      }
    },
    makeWorker: (report) =>
      new IndexProcess({
        fork: forkFileIndex ?? forkIndexProcess,
        dir: launcherDir,
        home: deps.home,
        folders: () => store.getSettings().fileIndexFolders,
        offlane: () => offlaneParts()?.folder ?? null,
        report,
      }),
    // A Settings page open on File Search follows it as it changes: a
    // look's count, its state, and access found or lost.
    changed: () => face.publish('launcher:settings', settingsState()),
    ...fileIndexFinders,
  });
  /**
   * Deletes the file index, every part of it, and leaves it as if never
   * asked for. That is noted first, so that quitting part way leaves
   * nothing to start again, and what is left goes as the core next starts.
   * If it can't be deleted it stays on, and Settings is told why.
   */
  const eraseFileIndex = async (): Promise<void> => {
    const { fileIndex: asked, fileIndexFullDisk } = store.getSettings();
    store.setSettings({ fileIndex: false, fileIndexFullDisk: false });
    try {
      await fileIndex.erase();
    } catch (error) {
      // Still on, it carries on keeping what is left up to date.
      store.setSettings({ fileIndex: asked, fileIndexFullDisk });
      syncFileIndex(true).catch((again) =>
        console.error('[launcher] The file index couldn’t be started:', again),
      );
      throw error;
    }
  };
  const finding: FileSearchOptions = {
    home: deps.home,
    ignore: () => ignoreFile.keeps(),
    index: {
      search: (text, within) => fileIndex.search(text, within),
      newest: (limit, within) => fileIndex.newest(limit, within),
      note: (capped) => fileIndex.note(capped),
    },
    // How much each file was opened through Offlane lately.
    opened: (filePath) => {
      const entry = store.learnt().frecency[`file:${filePath}`];
      return entry ? valueAt(entry, Date.now(), FRECENCY_HALF_LIFE) : 0;
    },
    ...deps.finders?.files,
  };
  const files = new FileSearch(
    (chunk) => publish(LAUNCHER_IPC.results, chunk),
    finding,
  );
  // The views open in the panel.
  const views = new Views((patch) => publish(LAUNCHER_IPC.viewPatch, patch));
  // Files found by the words inside them, in a view of their own.
  const contents = new FileContents({ views, files, options: finding });
  // The files Offlane made lately.
  const outputs = new Outputs(() => deps.savedFiles.there());
  const sendContext = (context: LauncherContext) =>
    publish(LAUNCHER_IPC.context, context);
  // The tools that can do their work: the only ones offered anywhere in
  // the launcher. Known at start, so its lists never change as it shows.
  const ready = readyTools(deps.catalog, deps.tools.connected());
  // How each tool is offered for held files.
  const loaded = deps.catalog.launches();
  const optionsOf = (toolId: string) => deps.tools.optionsOf(toolId);
  // This Mac's languages, for a language only it can give.
  const launchMac = (): LaunchMac | undefined =>
    deps.mac && {
      choices: macChoices(deps.mac.state()),
      preferred: deps.mac.preferred(),
    };
  // Each tool's launch, with its choices of language as this Mac has them
  // now (Translate's "Translate to French"). Made once for each answer of
  // the Mac and order of the person's languages: naming and sorting dozens
  // of languages for every row of every hold would be slow.
  let made: { key: unknown; preferred: string; launches: Map<string, Launch> } =
    { key: null, preferred: '', launches: new Map() };
  const launches = {
    get: (toolId: string): Launch | undefined => {
      const launch = loaded.get(toolId);
      const options = launch?.languages && optionsOf(toolId);
      if (!launch || !options || !deps.mac) return launch;
      const key = deps.mac.state();
      const preferred = deps.mac.preferred().join(',');
      if (made.key !== key || made.preferred !== preferred) {
        made = { key, preferred, launches: new Map() };
      }
      let one = made.launches.get(toolId);
      if (!one) {
        const mac = launchMac();
        one = mac ? withLanguages(launch, options, mac) : launch;
        made.launches.set(toolId, one);
      }
      return one;
    },
  };
  // Why this Mac can't run a tool now: its rows are dimmed with it.
  const cantRunOf = (toolId: string): CantRun | null => {
    const mac = deps.mac;
    const options = optionsOf(toolId);
    if (!mac || !options) return null;
    return cantRun({
      options,
      offers: mac.offers(toolId),
      macReason: mac.reason(toolId),
      values: quickRuns.valuesFor({ toolId }),
      mac: mac.state(),
      ...(mac.first && { speech: mac.first(toolId, 'speech') }),
    });
  };
  // The toolkit a run from here would need and hasn't, on the engine it
  // would use for these files (see launchEngine).
  const missingToolkitOf = (
    toolId: string,
    names: readonly string[] = [],
  ): string | null => {
    const options = optionsOf(toolId);
    const engine =
      options && deps.mac
        ? launchEngine({
            toolId,
            options,
            offers: deps.mac.offers(toolId),
            values: quickRuns.valuesFor({ toolId }),
            names,
          })
        : null;
    return deps.missingToolkit?.(toolId, engine, names) ?? null;
  };
  const toolsFor = (kinds: FileKind[], names: readonly string[]) =>
    toolsForFiles(kinds, names, {
      externalTools: deps.externalTools,
      store,
      ready,
      catalog: deps.catalog,
    });
  // What is known of held files: their size, length and picture size.
  const facts = new Facts({
    ffmpeg: deps.ffmpegTools ?? (() => null),
    pdf: deps.readPdf,
    raw: deps.rawReader,
  });
  // What the rows for files are worked out from, wherever they were given:
  // held here, or dropped on the main window.
  const rowDeps = {
    toolsFor,
    launchOf: (toolId: string) => launches.get(toolId),
    usedFor: (kind: FileKind) => usedFor(kind, { store }),
    lastFor: (kind: FileKind) => store.lastKind(kind),
    // What a run would use: what was remembered of the last.
    detailOf: (toolId: string) => {
      const launch = launches.get(toolId);
      const values = launch?.detail && quickRuns.valuesFor({ toolId });
      return (values && launch?.detail?.(values)) || undefined;
    },
    missingToolkit: missingToolkitOf,
    cantRun: cantRunOf,
    // What the person pinned for a kind of file comes first; what they hid
    // isn't offered.
    pinnedFor: (kind: FileKind) => pins.pinnedFor(kind),
    hiddenActions: () => pins.hiddenActions(),
  };
  // What the launcher holds, and the rows offered for it. The page is told
  // names and rows; the paths stay here.
  const holding = new Held({
    ...rowDeps,
    push: (state) => publish(LAUNCHER_IPC.held, state),
    look: (given, signal, tell) =>
      void describeHeld(given, {
        facts,
        signal,
        tell,
        picture: (image) => deps.images.thumbnail(image, 64),
      }).catch((error) =>
        console.warn('[launcher] Couldn’t look at what is held:', error),
      ),
    released: () => {
      facts.clear();
      copiedFiles.released();
    },
    used: () => copiedFiles.used(),
    // Everything in a folder's subfolders, five levels down, as much as
    // can be held at once.
    scanDeep: (folder, signal) =>
      scanFolder(folder, {
        levels: FOLDER_LEVELS,
        limit: MAX_HELD,
        ms: FOLDER_MS,
        signal,
      }),
    againFor: (kind, paths) => quickRuns.againFor(kind, paths),
    recipesFor: (kinds) => recipeRows.forFiles(kinds),
    readTyped: (text, kind, known, count) =>
      readSettings(text, {
        kind,
        facts: known,
        count,
        optionsOf,
        launchOf: (toolId) => launches.get(toolId),
      }),
    linkTool: () =>
      enabledExternal(deps.externalTools).includes('ytdlp')
        ? { id: 'download-video', name: 'Download Video' }
        : null,
  });
  // What is selected in Finder, asked on each show if that is turned on, and
  // held as it is found.
  const finder = new FinderSelection(
    () => store.getSettings().useFinderSelection,
    // Never in place of what is held already: a file held with ⇥ while
    // Finder was still answering stays.
    (paths, kinds) => {
      if (holding.asksFinder()) holding.hold(paths, 'finder', { kinds });
    },
    () => sendContext({ finder: 'refused' }),
    selectFinder(deps.native),
    (paths) => lookedKinds(paths),
  );
  // Finder's first answer is its slowest: asked once a little after the
  // launcher is turned on, so the first show doesn't wait for it.
  const finderWarmUp = new FinderWarmUp(
    () => store.getSettings().useFinderSelection,
    deps.native,
  );
  // A web link on the clipboard, looked for on each show.
  const copiedLink = new CopiedLink(
    () => deps.pasteboard.readText(),
    () => enabledExternal(deps.externalTools).includes('ytdlp'),
    (link) => sendContext({ clipboardHost: hostOf(link) }),
  );
  // Files or a picture on the clipboard, which are only looked for on each
  // show, and read when they are pasted.
  const copied = new CopiedThings(deps.pasteboard, (thing) =>
    sendContext({ copied: thing }),
  );
  // When the clipboard last changed, while the launcher is on, and files
  // copied in the last minute, held by themselves as Finder's selection is.
  const copyClock = new CopyClock({
    count: () => deps.pasteboard.changeCount(),
    frontApp: () => deps.native()?.frontmostApp()?.bundleId ?? null,
    watching: () => watcher.isRunning(),
  });
  const copiedFiles = new CopiedFiles({
    clock: copyClock,
    clipboard: deps.pasteboard,
    excluded: (bundleId) =>
      store
        .getSettings()
        .clipboardHistory.excludedApps.some((one) => one.bundleId === bundleId),
    pasted: () => copied.pastedCount(),
    waitsForFinder: () =>
      waitsForFinder(
        store.getSettings().useFinderSelection,
        deps.native()?.frontmostApp()?.bundleId ?? null,
      ),
    free: () => holding.asksFinder(),
    hold: (paths, kinds) => holding.hold(paths, 'finder', { kinds }),
    kindsOf: (paths) => lookedKinds(paths),
    isFolder: (file) => stat(file).then((found) => found.isDirectory()),
  });
  const pastedImages = new PastedImages(path.join(tmpdir(), 'offlane-pasted'));
  const intake = new Intake({
    held: holding,
    visible: () => face.visible(),
    // Finder's selection, should it answer late, isn't held over it.
    taken: () => finder.drop(),
    // What is directly inside a folder given on its own; reading a very
    // full one stops in time.
    scanTop: (folder, signal) =>
      scanFolder(folder, {
        levels: 0,
        limit: TOP_FILES,
        ms: FOLDER_MS,
        signal,
      }),
  });
  // Icons as macOS draws them. Failing that, from the app's .icns, or a Quick
  // Look thumbnail, which macOS makes 256px whatever is asked, so it's made 64px.
  const iconsDir = path.join(launcherDir, 'icons');
  const systemIcons = new SystemIcons(iconsDir, drawWithScript(ICON_PX));
  const icons = new IconCache(
    iconsDir,
    // A Settings option's row has its pane's icon, drawn as an app's is.
    () => [...(apps?.list() ?? []), ...settingsOptions.paneIcons()],
    (entry) =>
      makeAppIcon(
        entry,
        iconsDir,
        (appPath) => systemIcons.get(appPath),
        (appPath) => deps.images.appIcon(appPath, 64),
      ),
  );

  // The icons of the sites quicklinks go to, once a source is chosen.
  const favicons = new Favicons({
    dir: path.join(launcherDir, 'favicons'),
    source: () => store.getSettings().faviconSource,
    templates: () => store.quicklinks().map(({ template }) => template),
    fetch: deps.fetchIcon,
  });
  // The day's exchange rates, for the calculator: read from disk now, so
  // that the first show has them.
  const rates = new ExchangeRates({
    file: path.join(launcherDir, 'rates.json'),
    fetch: deps.fetchRates,
  });
  void rates
    .load()
    .catch((error) =>
      console.warn('[launcher] The exchange rates couldn’t be read:', error),
    );
  // The keyboard layout chosen for the launcher, if one is.
  const inputSwitch = new InputSourceSwitch({
    native: deps.native,
    wanted: () => store.getSettings().inputSource,
    hidden: deps.hidden,
  });
  // Bluetooth off while the Mac sleeps, if the person turned that on. It
  // is the Mac's, not the panel's, so it works with the launcher off too.
  const bluetoothSleep = new BluetoothSleep({
    native: deps.native,
    on: () => store.getSettings().bluetoothOffAsleep,
    wait: (then, ms) => {
      const timer = setTimeout(then, ms);
      return () => clearTimeout(timer);
    },
    hidden: deps.hidden,
  });
  // Close Last Window Quits and Dismiss All Notifications, if the person
  // turned them on. They are the Mac's, not the panel's, so they work with
  // the launcher off too.
  const lastWindow = new LastWindowQuits({
    native: deps.native,
    on: () => store.getSettings().closeLastWindowQuits,
    keep: () => store.getSettings().lastWindowKeep,
    ownBundleId: brand.appBundleId,
    trusted: (ask) => face.trusted(ask),
    wait: (then, ms) => {
      const timer = setTimeout(then, ms);
      return () => clearTimeout(timer);
    },
    hidden: deps.hidden,
  });
  const dismissal = new DismissNotifications({
    native: deps.native,
    on: () => store.getSettings().dismissNotifications,
    trusted: (ask) => face.trusted(ask),
    // Darwin's version names the macOS: a new one is looked at afresh.
    macos: () => release(),
    hidePanel: () => hidePanel(),
    pause: (ms) => new Promise((done) => setTimeout(done, ms)),
    hidden: deps.hidden,
  });

  // External displays' brightness, if the person turned that on. Like
  // Bluetooth, it is the Mac's, so it works with the launcher off.
  const displayBrightness = new DisplayBrightness({
    native: deps.native,
    on: () => store.getSettings().externalBrightness,
    hidden: deps.hidden,
  });

  // The one input monitor: every feature that watches keys gives it its
  // rules, and none makes a tap of its own. The core's, where it gives it;
  // in the tests' hidden mode there is no tap.
  const inputMonitor =
    deps.input ??
    new InputMonitor({
      tap: () => (deps.hidden ? null : inputTapOf(deps.native())),
    });

  // What writes what Speak to Type hears as words, and types them into the
  // app in front, putting the clipboard back after. Never in the tests'
  // hidden mode, which hears nothing.
  const speechEngines = deps.hidden ? undefined : deps.speechEngines;
  const speakTypist = speechEngines
    ? new SpeakTypist({
        engines: speechEngines,
        settings: () => {
          const settings = store.getSettings();
          return {
            engine: settings.speakToTypeEngine,
            vocabulary: settings.speakToTypeVocabulary,
          };
        },
        locale: deps.locale,
        pasteboard: {
          pasteReady: () => face.pasteReady(),
          paste: (content) => fx.now({ kind: 'paste', content }),
          copy: async (text) => {
            await fx.now({ kind: 'copy', text });
          },
          read: () => deps.native()?.readItems(SPEAK_KEEP_BYTES) ?? null,
          write: (items) => void deps.native()?.writeItems(items),
          changeCount: () => deps.pasteboard.changeCount(),
          // Neither the words nor what is put back is a copy of the
          // person's.
          hold: (holdOn) => watcher.hold(holdOn),
        },
        frontApp: () => {
          const front = deps.native()?.frontmostApp();
          return front ? { bundleId: front.bundleId, name: front.name } : null;
        },
        nameOf: (bundleId) =>
          apps?.list().find((app) => app.bundleId === bundleId)?.name ?? null,
        overlay: (view) => face.showOverlay?.(view) ?? false,
        hideOverlay: (id) => face.hideOverlay?.(id),
        listening: () => speakToType.isListening(),
        typed: (said) => {
          speakHistory
            .add(said)
            .catch((error) =>
              console.error('[launcher] What was said wasn’t kept:', error),
            );
          deps.spoken?.(said);
        },
      })
    : null;

  // Speak to Type, if the person turned it on: it listens for its key
  // while the launcher is on.
  const speakToType: SpeakToType = new SpeakToType({
    monitor: inputMonitor,
    helper: () => (deps.hidden ? null : (deps.speech?.() ?? null)),
    settings: () => {
      const settings = store.getSettings();
      return {
        on: settings.speakToType,
        key: settings.speakToTypeKey,
        microphone: settings.speakToTypeMicrophone,
        launcherHotkey: settings.hotkey,
      };
    },
    active: () => on && !deps.hidden,
    overlay: (view) => face.showOverlay?.(view) ?? false,
    hideOverlay: (id) => face.hideOverlay?.(id),
    // A sound as it starts and stops listening, unless the person turned
    // them off; the screen plays it.
    sound: (sound) => {
      // Nothing is read aloud over the person speaking.
      if (sound === 'listen-start') readAloud.interrupt();
      if (store.getSettings().speakToTypeSounds)
        fx.add({ kind: 'sound', sound });
    },
    ...(speakTypist && { typist: speakTypist }),
  });

  // Apps on disk images, offered for Applications as their images open, if
  // the person turned that on. Like Bluetooth, it works with the launcher
  // off.
  const diskImages = new DiskImageInstaller({
    system: macDiskImageSystem(readPlistWithPlutil),
    on: () => store.getSettings().installFromDiskImages,
    hidden: deps.hidden,
    applications: '/Applications',
    ownBundleId: brand.appBundleId,
    native: deps.native,
    trash: deps.trash,
    offer: (options) => deps.notifier.make(options),
    tell: (title, body, file) => notify(title, body, file),
  });
  // The menu bar's gauges and System Alerts, while the launcher is on. In
  // the tests' hidden mode nothing is read, run or asked for.
  const sampler = new Sampler({
    native: () => (deps.hidden ? null : deps.native()),
  });
  const systemAlerts = new SystemAlerts({
    on: () => store.getSettings().systemAlerts,
    notify: (title, body) => notify(title, body),
  });
  const gauges = new SystemGauges({
    sampler,
    alerts: systemAlerts,
    shown: () => store.getSettings().menuBarGauges,
    active: () => on && !deps.hidden,
    publish: (lines) => face.publish('launcher:gauges', lines),
    notify: (title, body) => notify(title, body),
    ...(!deps.hidden && { run: runCommand }),
    ...(!deps.hidden &&
      deps.fetchAddress && { fetchAddress: deps.fetchAddress }),
  });
  // The Activity Board's readings, while the launcher is on: every two
  // seconds while a board is open, and every minute for its history. In the
  // tests' hidden mode nothing is read.
  const activity = new ActivityBoard({
    native: () => (deps.hidden ? null : deps.native()),
    active: () => on && !deps.hidden,
    historyOn: () => store.getSettings().activityHistory,
    publish: (live) => face.publish('launcher:activity', live),
  });

  // The displays, kept arranged as the person saved them.
  const displays = new DisplayKeeper({
    native: deps.native,
    kept: () => store.displays(),
    keep: (kept) => store.saveDisplays(kept),
    hidden: deps.hidden,
  });

  /** Has the person choose files, which are held, or added to those held. */
  const chooseFiles = async () => {
    const chosen = await face.choose('files');
    if (chosen.length === 0) return;
    await intake.files(chosen, 'choose', holding.paths().length > 0);
  };
  /** The one thing chosen, or null. */
  const chooseOne = async (choice: Choice) =>
    (await face.choose(choice))[0] ?? null;
  // The tab in front in the browser in front, asked only when something run
  // needs it. Never in the tests' hidden mode: no real browser is asked.
  const browserTabs = new BrowserTabs({
    front: () => deps.native()?.frontmostApp() ?? null,
  });
  const browserTab = deps.hidden ? undefined : () => browserTabs.read();
  // The links the person saved.
  const quicklinks = new Quicklinks({
    store,
    views,
    apps: () => apps?.list() ?? [],
    faviconKey: (template) => favicons.keyOf(template),
    // A link from the Offlane folder that would run something opens only
    // once approved here.
    held: (id) => store.quicklinkHold(id) !== undefined,
    listed: () => (shown ?? store).quicklinks(),
    approve: (id) => store.approveQuicklink(id),
    folder: () => folderGuard,
    aliasTaken: (alias) =>
      Object.values(store.bindings()).some((binding) =>
        sameAlias(binding.alias, alias),
      ) || snippetOwner(alias),
    home: deps.home,
    saveFolder: deps.getSaveFolder,
    locale: deps.locale,
    readClipboard: () => deps.pasteboard.readText(),
    hidePanel: () => hidePanel(),
    openLink: async (url) => {
      await fx.now({ kind: 'open', url });
    },
    // A file that can't be opened fails the effect, with why.
    openPath: async (target) => {
      await fx.now({ kind: 'open', path: target });
      return '';
    },
    openIn: async (appPath, target) => {
      await fx.now(
        /^[a-z][a-z0-9+.-]*:/i.test(target)
          ? { kind: 'open', url: target, app: appPath }
          : { kind: 'open', path: target, app: appPath },
      );
    },
    defaultApp: deps.appForLink,
    chooseFile: () => chooseOne('file-or-folder'),
    chooseImport: () => chooseOne('quicklinks-file'),
    reveal: async (file) => {
      await fx.now({ kind: 'reveal', paths: [file] });
    },
    hasHandler: (url) =>
      deps.appForLink(url).then(
        () => true,
        () => false,
      ),
    browserTab,
  });
  /** The panel goes, now: what is asked next needs it out of the way. */
  const hidePanel = async () => {
    await fx.now({ kind: 'hide' });
  };
  /** The snippet with this keyword, as what has an alias is said. */
  const snippetOwner = (alias: string) => {
    const name = snippets.keywordOwner(alias);
    return name === null ? null : `The snippet “${name}”`;
  };
  // What is to be done at a time.
  const scheduler: Scheduler = new Scheduler({
    load: () => store.jobs(),
    save: (jobs) => store.saveJobs(jobs),
    run: (job) => {
      if (job.kind === SWEEP_JOB) void sweepClipboard();
      else if (job.kind === BACKUP_JOB) void backups.due();
      else if (workSessions.due(job)) return;
      else if (sleepLater.due(job)) return;
      else if (!system.due(job)) timers.ended(job);
    },
    changed: () => face.syncMenuBar(),
  });
  // The commands for the Mac itself.
  const system = new SystemCommands({
    hidePanel,
    quit: deps.quit,
    views,
    scheduler,
    kept: {
      get: () => store.getSettings().quitAllKeep,
      set: (quitAllKeep) => store.setSettings({ quitAllKeep }),
    },
    ownBundleId: brand.appBundleId,
    changed: () => face.syncMenuBar(),
    locale: deps.locale,
    openWindow: (window) => fx.add({ kind: 'openWindow', window }),
    // Not in the tests' hidden mode, where nothing is run.
    ...(!deps.hidden && {
      testConnection: () => {
        const running = gauges.testing();
        gauges.testConnection();
        return running ? 'running' : 'started';
      },
    }),
  });
  // Sleep Later: the Mac put to sleep, or shut down, at a time asked for.
  // In the tests' hidden mode neither is ever done.
  const sleepLater = new SleepLater({
    scheduler,
    sleepNow: deps.hidden ? async () => {} : () => system.sleepNow(),
    shutDownNow: deps.hidden ? () => {} : () => system.shutDownNow(),
    tell: (title, body) => notify(title, body),
    now: Date.now,
    timeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    locale: deps.locale,
  });
  // The Mac's processes and what listens on its ports, read only once a
  // row is run or while a list of them is open. In the tests' hidden mode
  // nothing is read, and nothing is ever signalled or asked to quit.
  const nothingRun: RunProgram = () =>
    Promise.reject(new Error('Nothing is run here'));
  const uid = process.getuid?.() ?? -1;
  const ownApp = appPathOf({ path: process.execPath });
  const machine = new Processes({
    ...(deps.hidden && { run: nothingRun }),
    ownApps: () => (ownApp ? [ownApp] : []),
  });
  const ports = new Ports({
    processes: machine,
    uid,
    ...(deps.hidden && { run: nothingRun }),
  });
  // One ender for every list, which owns every rule for ending a process,
  // and tells each list how its endings went.
  const ending = new Ending();
  const quitApp = quitAppWith(() => (deps.hidden ? null : deps.native()));
  const ender = new ProcessEnder({
    processes: machine,
    uid,
    // The core and what it started; the app's processes are known by
    // their bundle (ownApps).
    ownPids: () => new Set([process.pid]),
    // A paused one is woken first, or it would never know it was asked.
    signal: (pid, signal) => {
      if (deps.hidden) return false;
      holds.wake(pid);
      return sendSignal(pid, signal);
    },
    alive: deps.hidden ? () => false : isAlive,
    quitApp: (pid, force) => {
      holds.wake(pid);
      return quitApp(pid, force);
    },
    listeners: (port) => ports.listeners(port),
    tell: (news) => ending.told(news),
  });
  ending.use(ender);
  const endContext = () => ({ uid, ownPids: new Set([process.pid]) });
  /** The apps open now, as the native part lists them. */
  const openAppsNow = () =>
    deps.hidden ? null : (deps.native()?.runningApps?.() ?? null);
  // Don't Sleep until a command in a terminal, or an app, ends.
  const untilFinished = new UntilFinished({
    processes: machine,
    runningApps: openAppsNow,
    ownBundleId: brand.appBundleId,
    uid,
    stayAwake: (request) => system.stayAwake(request),
    views,
  });
  // Ports: every server listening, one port, and a port to free.
  const portsList = new PortsList({
    ports,
    ending,
    endContext,
    views,
    open: async (url) => {
      await fx.now({ kind: 'open', url });
    },
    hidePanel,
    copy: (text) => fx.add({ kind: 'copy', text }),
    stayAwakeUntil: (one) => untilFinished.stayAwakeUntil(one),
    tell: (title, body) => notify(title, body),
  });
  // Slow Down and Pause, in Top: what is held is kept on disk, and let go
  // when the core starts (after a crash) and when it quits. In the tests'
  // hidden mode nothing is signalled or slowed.
  const holds = new Holds({
    signal: deps.hidden ? () => false : sendHoldSignal,
    slow: async (pid, on) => {
      const args = slowArgs(pid, on);
      if (deps.hidden || !args) return false;
      const out = await runProgram(TASKPOLICY_FILE, args, {
        timeoutMs: TASKPOLICY_LIMIT_MS,
        maxBytes: TASKPOLICY_MAX_BYTES,
      });
      return out.code === 0;
    },
    processes: machine,
    kept: {
      get: () => store.held(),
      set: (held) => store.saveHeld(held),
    },
  });
  if (!deps.hidden) {
    holds
      .letGoAll()
      .catch((error: unknown) =>
        console.error('[launcher] Held processes couldn’t be let go:', error),
      );
  }
  // Top: apps by what they use, on the Activity Board's reading, with
  // macOS's processes from ps.
  const topList = new TopList({
    board: activity,
    psUsage: async () => {
      if (deps.hidden) throw new Error('Nothing is run here');
      const out = await runProgram(PS_FILE, PS_USAGE_ARGS, {
        timeoutMs: READ_LIMIT_MS,
        maxBytes: READ_MAX_BYTES,
      });
      if (out.code !== 0) throw new Error(`ps ended with ${out.code}`);
      return readPsUsage(out.stdout);
    },
    processes: machine,
    ending,
    views,
    uid,
    ownApps: () => (ownApp ? [ownApp] : []),
    openApp: async (path) => {
      await fx.now({ kind: 'open', path });
    },
    hidePanel,
    openBoard: () => system.run('command:system-activity-board'),
    copy: (text) => fx.add({ kind: 'copy', text }),
    stayAwakeUntil: (one) => untilFinished.stayAwakeUntil(one),
    holds,
    endContext,
  });
  // What's Keeping My Mac Awake, from macOS's power settings.
  const sleepHolders = new SleepHolders({
    readHolders: async () => {
      if (deps.hidden) throw new Error('Nothing is run here');
      const out = await runProgram(PMSET_FILE, PMSET_ASSERTION_ARGS, {
        timeoutMs: READ_LIMIT_MS,
        maxBytes: READ_MAX_BYTES,
      });
      if (out.code !== 0) throw new Error(`pmset ended with ${out.code}`);
      return readSleepHolders(out.stdout);
    },
    processes: machine,
    ending,
    endContext,
    staysAwake: () => system.awakeState() !== null,
    letSleep: () => system.run('command:system-stay-awake-stop'),
    copy: (text) => fx.add({ kind: 'copy', text }),
    views,
  });
  // Kill by Name: what runs with a name, listed to end by hand.
  const killByName = new KillByName({
    processes: machine,
    ending,
    endContext,
    copy: (text) => fx.add({ kind: 'copy', text }),
    views,
  });
  // Apps Using the Network, from nettop, read only while its view is open,
  // and never in the tests' hidden mode.
  const networkUseList = new NetworkUseList({
    run: deps.hidden ? nothingRun : runProgram,
    processes: machine,
    views,
    copy: (text) => fx.add({ kind: 'copy', text }),
  });
  // Fix Something: a stuck part of macOS restarted by its programs' names,
  // from a fixed table, as the person's own user. In the tests' hidden mode
  // nothing is read or ended.
  const openSettingPane = async (url: string): Promise<RunResult> => {
    await fx.now({ kind: 'open', url });
    return { kind: 'done', hide: true };
  };
  const fixSomething = new FixSomething({
    running: async (programs) => {
      if (deps.hidden) return [];
      const all = await machine.list({ scripts: false });
      return all
        .filter((one) => one.uid === uid && programs.includes(one.name))
        .map(({ pid }) => pid);
    },
    restart: async (program) => {
      if (deps.hidden) return;
      await runProgram(KILLALL_FILE, [program], {
        timeoutMs: READ_LIMIT_MS,
        maxBytes: 64 * 1024,
      });
    },
    refresh: async ({ file, args }) => {
      if (deps.hidden) return true;
      const out = await runProgram(file, args, {
        timeoutMs: FIX_STEP_LIMIT_MS,
        maxBytes: FIX_STEP_MAX_BYTES,
      });
      return out.code === 0;
    },
    openSetting: openSettingPane,
    views,
  });
  // Hidden Switches: settings only Terminal reaches, from a fixed table,
  // with what each key held before it first changed kept by the store. In
  // the tests' hidden mode nothing is read, written or restarted.
  const hiddenSwitches = new HiddenSwitches({
    read: async (one) => {
      if (deps.hidden) throw new Error('Nothing is run here');
      return readDefault(one);
    },
    write: async (args) => {
      if (deps.hidden) return false;
      return (await runDefaults(args)).code === 0;
    },
    restart: async (program) => {
      if (deps.hidden) return;
      await runProgram(KILLALL_FILE, [program], {
        timeoutMs: READ_LIMIT_MS,
        maxBytes: 64 * 1024,
      });
    },
    kept: {
      get: () => store.switches(),
      set: (kept) => store.saveSwitches(kept),
    },
    views,
  });
  // My Mac Is Slow: the Mac read once, as the Activity Board reads it, and
  // what is wrong said in a sentence. In the tests' hidden mode nothing is
  // read, and the Mac is never restarted.
  const macSlow = new MacSlow({
    read: async () => {
      if (deps.hidden) throw new Error('Nothing is read here');
      const live = await readBoardOnce(activity);
      return slowReadingOf(live, upSeconds() * 1000);
    },
    openTop: () => topList.open(),
    openTidy: () => system.run('command:system-disk-tidy'),
    openBoard: () => system.run('command:system-activity-board'),
    restart: async () =>
      deps.hidden
        ? { kind: 'done', hide: false }
        : system.run('command:system-restart'),
    views,
  });
  // The lists that read the Mac once they open, each with its own rows.
  const readList = (byHand = 'That can only be done from the launcher') =>
    new ReadList({ views, byHand });
  const cameFromList = readList();
  const wakesList = readList();
  const crashesList = readList();
  const intelAppsList = readList();
  const nearbyList = readList();
  const serversList = readList();
  const sshKeyList = readList();
  const secureInputList = readList('Apps can only be quit from the launcher');
  const extensionsList = readList();
  const sharingList = readList();
  const fileDatesList = readList(
    'A file’s date can only be changed from the launcher',
  );
  // Change Its Date: a file's own date read and set through the file
  // system, only by a press in the panel, asked twice; never in the tests'
  // hidden mode. Links and folders are left alone.
  const fileDates = new FileDates({
    read: async (file) => {
      const info = await lstat(file);
      return { changed: info.mtimeMs, file: info.isFile() };
    },
    set: async (file, at) => {
      if (deps.hidden) return;
      const info = await lstat(file);
      if (!info.isFile()) throw new Error('Only a file’s date is changed');
      // A link put in its place meanwhile isn't followed to another file.
      await lutimes(file, info.atime, new Date(at));
    },
    now: Date.now,
    timeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    locale: deps.locale,
    show: (at) =>
      new Intl.DateTimeFormat(deps.locale(), {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }).format(at),
    list: fileDatesList,
  });
  const splitJoinList = readList(
    'Files can only be split or joined from the launcher',
  );
  // Split and Join: only by a press in the panel, asked twice, once the
  // disk has room; stopped, and what it made taken away, when the panel
  // hides. Never in the tests' hidden mode.
  const splitJoin = new SplitJoin({
    stat: async (file) => {
      const info = await lstat(file);
      return { size: info.size, file: info.isFile() };
    },
    names: (folder) => readdir(folder),
    free: async (folder) => {
      const disk = await statfs(folder);
      return disk.bavail * disk.bsize;
    },
    split: async (file, size, partBytes, signal) => {
      if (deps.hidden) return [];
      return splitFile(file, size, partBytes, signal);
    },
    join: async (parts, target, signal) => {
      if (deps.hidden) return;
      await joinFiles(parts, target, signal);
    },
    reveal: (paths) => {
      fx.add({ kind: 'hide' }, { kind: 'reveal', paths });
      return { kind: 'done', hide: true };
    },
    list: splitJoinList,
  });
  const fileSwitchesList = readList(
    'Files can only be locked, hidden or made runnable from the launcher',
  );
  const resetList = readList('Permissions can only be reset from the launcher');
  const sshFolder = path.join(deps.home, SSH_FOLDER);
  const printingList = readList(
    'Print jobs can only be cancelled from the launcher',
  );
  /** Opens a file, and the panel goes. */
  const openFile = async (file: string): Promise<RunResult> => {
    await fx.now({ kind: 'open', path: file });
    return { kind: 'done', hide: true };
  };
  /** Shows a file in Finder, and the panel goes. */
  const revealFile = (file: string): RunResult => {
    fx.add({ kind: 'hide' }, { kind: 'reveal', paths: [file] });
    return { kind: 'done', hide: true };
  };
  /** What a reading program prints, once a row is run; never in the
   *  tests' hidden mode. It rejects where the program ends with a status
   *  that isn't 0. */
  const readOutput = async (
    file: string,
    args: readonly string[],
    timeoutMs: number,
    maxBytes: number,
  ): Promise<string> => {
    if (deps.hidden) throw new Error('Nothing is run here');
    const out = await runProgram(file, args, { timeoutMs, maxBytes });
    if (out.code !== 0) {
      throw new Error(`${path.basename(file)} ended with ${out.code}`);
    }
    return out.stdout;
  };
  /** Whether a path is a folder that is there now. Only it is looked at,
   *  never what is in it. */
  const isFolderNow = (where: string): boolean => {
    try {
      return statSync(where, { throwIfNoEntry: false })?.isDirectory() ?? false;
    } catch {
      return false;
    }
  };
  /** Opens a web address, and the panel goes. */
  const openAddress = async (url: string): Promise<RunResult> => {
    await fx.now({ kind: 'open', url });
    return { kind: 'done', hide: true };
  };
  /** Pictures being waited for, so two taken in the same second are never
   *  given the same name. */
  const shotsWaited = new Set<string>();
  /** A name in `folder` that neither a picture there nor one being waited
   *  for has. */
  const freeShotName = async (folder: string, at: Date) => {
    for (let copy = 1; copy < 100; copy += 1) {
      const file = path.join(folder, screenshotName(at, copy));
      if (shotsWaited.has(file)) continue;
      const there = await lstat(file).then(
        () => true,
        () => false,
      );
      if (!there) return file;
    }
    throw new Error('The Screenshots folder is too full');
  };
  /** Takes the whole screen once `wait` seconds have passed, with the panel
   *  gone, and says where the picture is. In hidden mode nothing is run. */
  const timedScreenshot = async (wait: number): Promise<RunResult> => {
    if (deps.hidden) throw new Error('Nothing is run here');
    // Without it macOS takes only the wallpaper, and says nothing.
    if (!permissions.granted('screen-recording')) {
      await permissions.request('screen-recording');
      return {
        kind: 'done',
        hide: true,
        toast: 'Allow Offlane in Screen Recording, then try again',
      };
    }
    const folder = screenshotsFolder(await readScreenshotsFolder(), deps.home);
    const file = await freeShotName(folder, new Date(Date.now() + wait * 1000));
    shotsWaited.add(file);
    runProgram('/usr/sbin/screencapture', screencaptureArgs(wait, file), {
      timeoutMs: (wait + 60) * 1000,
      maxBytes: 64 * 1024,
    })
      .then(() => lstat(file))
      .then(
        () => notify('Screenshot Saved', 'In your Screenshots folder', file),
        () => notify('Screenshot Not Taken', 'macOS didn’t save the picture'),
      )
      .catch(() => undefined)
      .finally(() => shotsWaited.delete(file));
    return { kind: 'done', hide: true };
  };
  // Background Services: the person's own LaunchAgents, read once the list
  // opens, stopped and started only by hand. In the tests' hidden mode
  // nothing is read, and launchctl is never run.
  const runLaunchctl = (args: readonly string[]) =>
    runProgram(LAUNCHCTL_FILE, args, {
      timeoutMs: LAUNCHCTL_LIMIT_MS,
      maxBytes: LAUNCHCTL_MAX_BYTES,
    });
  const backgroundServices = new BackgroundServices({
    agents: () =>
      deps.hidden
        ? Promise.resolve([])
        : readLaunchAgents(deps.home, brand.appBundleId),
    listed: async () => {
      if (deps.hidden) throw new Error('Nothing is read here');
      const out = await runLaunchctl(LAUNCHCTL_LIST_ARGS);
      if (out.code !== 0) throw new Error(`launchctl ended with ${out.code}`);
      return readLaunchctlList(out.stdout);
    },
    launchctl: async (args) => {
      if (deps.hidden) return false;
      return (await runLaunchctl(args)).code === 0;
    },
    uid,
    kept: {
      get: () => store.services(),
      set: (kept) => store.saveServices(kept),
    },
    reveal: async (file) => {
      await fx.now({ kind: 'reveal', paths: [file] });
    },
    copy: (text) => fx.add({ kind: 'copy', text }),
    views,
  });
  // VPN: read once its list opens, connected only by hand. In the tests'
  // hidden mode nothing is read, and scutil is never run.
  const runScutil = (args: readonly string[]) =>
    runProgram(SCUTIL_FILE, args, {
      timeoutMs: VPN_LIMIT_MS,
      maxBytes: VPN_MAX_BYTES,
    });
  const vpnList = new VpnList({
    list: async () => {
      if (deps.hidden) throw new Error('Nothing is read here');
      const out = await runScutil(VPN_LIST_ARGS);
      if (out.code !== 0) throw new Error(`scutil ended with ${out.code}`);
      return readVpnList(out.stdout);
    },
    scutil: async (args) => {
      if (deps.hidden) return false;
      return (await runScutil(args)).code === 0;
    },
    openSetting: openSettingPane,
    views,
  });
  // Biggest Folders: measured with du only while its view is open, and
  // never in the tests' hidden mode.
  const bigFolders = new BigFolders({
    home: deps.home,
    entries: deps.hidden ? async () => [] : readFolderEntries,
    run: deps.hidden ? nothingRun : runProgram,
    reveal: async (file) => {
      await fx.now({ kind: 'reveal', paths: [file] });
    },
    views,
  });
  // What's Using This: lsof run only once a row is run, and never in the
  // tests' hidden mode.
  const whatsUsing = new WhatsUsing({
    run: deps.hidden ? nothingRun : runProgram,
    processes: machine,
    ending,
    endContext,
    disks: deps.hidden ? async () => [] : readDisks,
    isFolder: async (file) => {
      const found = await stat(file).catch(() => null);
      return found ? found.isDirectory() : null;
    },
    copy: (text) => fx.add({ kind: 'copy', text }),
    views,
  });
  // Back Up Now: Time Machine read only while its list shows. In the
  // tests' hidden mode nothing is read, and no backup is started.
  const runTmutil = (args: readonly string[]) =>
    runProgram(TMUTIL_FILE, args, {
      timeoutMs: TM_LIMIT_MS,
      maxBytes: TM_MAX_BYTES,
    });
  const backUpNow = new BackUpNow({
    status: async () => {
      if (deps.hidden) return null;
      const out = await runTmutil(TM_STATUS_ARGS);
      return out.code === 0 ? readBackupStatus(out.stdout) : null;
    },
    destinations: async () => {
      if (deps.hidden) return [];
      const out = await runTmutil(TM_DESTINATIONS_ARGS);
      return out.code === 0 ? readDestinations(out.stdout) : [];
    },
    tmutil: async (args) => {
      if (deps.hidden) return false;
      return (await runTmutil(args)).code === 0;
    },
    openSetting: openSettingPane,
    views,
  });
  // Security Check: each protection read once its row is run, and never in
  // the tests' hidden mode. Nothing is changed.
  const securityCheck = new SecurityCheckList({
    read: async (check) => {
      if (deps.hidden) return null;
      const out = await runProgram(check.file, check.args, {
        timeoutMs: SECURITY_LIMIT_MS,
        maxBytes: SECURITY_MAX_BYTES,
      });
      return out.stdout;
    },
    openSetting: openSettingPane,
    views,
  });
  // Software Updates: Apple's servers asked only once its row is run, and
  // never in the tests' hidden mode. Nothing is installed from here.
  const softwareUpdates = new SoftwareUpdates({
    run: deps.hidden ? nothingRun : runProgram,
    openSetting: openSettingPane,
    views,
  });
  // Every list of processes, as the launcher's actions reach their rows.
  const processLists = new ProcessLists([
    portsList,
    topList,
    untilFinished,
    sleepHolders,
    killByName,
    networkUseList,
    fixSomething,
    hiddenSwitches,
    macSlow,
    cameFromList,
    wakesList,
    crashesList,
    intelAppsList,
    nearbyList,
    printingList,
    serversList,
    sshKeyList,
    secureInputList,
    extensionsList,
    sharingList,
    fileDatesList,
    splitJoinList,
    resetList,
    fileSwitchesList,
    backgroundServices,
    vpnList,
    bigFolders,
    whatsUsing,
    backUpNow,
    securityCheck,
    softwareUpdates,
  ]);
  /** The lists that read the Mac while they are open: they stop. */
  const stopLiveLists = () => {
    portsList.stop();
    topList.stop();
    networkUseList.stop();
    vpnList.stop();
    bigFolders.stop();
    whatsUsing.stop();
    backUpNow.stop();
    softwareUpdates.stop();
  };
  /** The panel has hidden: no process row runs again. */
  const clearProcessLists = () => {
    portsList.clear();
    topList.clear();
    untilFinished.clear();
    sleepHolders.clear();
    killByName.clear();
    networkUseList.clear();
    fixSomething.clear();
    hiddenSwitches.clear();
    macSlow.clear();
    cameFromList.clear();
    wakesList.clear();
    crashesList.clear();
    intelAppsList.clear();
    nearbyList.clear();
    printingList.clear();
    serversList.clear();
    sshKeyList.clear();
    secureInputList.clear();
    extensionsList.clear();
    sharingList.clear();
    fileDates.clear();
    splitJoin.clear();
    resetList.clear();
    fileSwitchesList.clear();
    backgroundServices.clear();
    vpnList.clear();
    bigFolders.clear();
    whatsUsing.clear();
    backUpNow.clear();
    securityCheck.clear();
    softwareUpdates.clear();
    ender.clear();
  };
  /** macOS's version, read once from its own file: it changes only with
   *  an update, which restarts the Mac. */
  let systemVersion: SystemVersion | null | undefined;
  const readSystem = (): SystemVersion | null => {
    if (systemVersion !== undefined) return systemVersion;
    try {
      systemVersion = readSystemVersion(
        readFileSync(SYSTEM_VERSION_FILE, 'utf8'),
      );
    } catch {
      systemVersion = null;
    }
    return systemVersion;
  };
  // An answer row's value is copied, and the panel goes, as the
  // calculator's is.
  const copyAnswer = (text: string): RunResult => {
    fx.add({ kind: 'copy', text }, { kind: 'hide' });
    return { kind: 'done', hide: true };
  };
  // The rows offered for a phrase that names one of the Mac's commands
  // ("don't sleep 2h", "top"), each by its card's feature.
  const phrases = new PhraseRows({
    cards: CARDS,
    features: {
      ports: portsList.all,
      port: portsList.one,
      'free-port': portsList.free,
      'dont-sleep': dontSleepFeature({
        stayAwake: (request) => system.stayAwake(request),
        letSleep: () => system.run('command:system-stay-awake-stop'),
        chooseUntil: () => untilFinished.open(),
        state: () => system.awakeState(),
        now: Date.now,
        timeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
        locale: deps.locale,
      }),
      'awake-why': awakeWhyFeature(() => sleepHolders.open()),
      top: topFeature(
        () => topList.open(),
        () => system.run('command:system-activity-board'),
      ),
      kill: killFeature((name) => killByName.open(name)),
      // Answer rows: each value is read at once, inside the core, and
      // nothing is run as the person types. The public address is asked
      // for only once its row is run, and never in the tests' hidden mode.
      'my-ip': myIpFeature({
        local: () => localAddresses(networkInterfaces()),
        ...(!deps.hidden &&
          deps.fetchAddress && {
            publicAddress: () => gauges.publicAddress(),
          }),
        copy: copyAnswer,
        copyStaying: (text) => fx.add({ kind: 'copy', text }),
      }),
      'disk-space': diskSpaceFeature({
        read: () => {
          try {
            const disk = statfsSync('/');
            return {
              free: disk.bavail * disk.bsize,
              total: disk.blocks * disk.bsize,
            };
          } catch {
            return null;
          }
        },
        openTidy: () => system.run('command:system-disk-tidy'),
        copy: copyAnswer,
      }),
      uptime: uptimeFeature({
        seconds: upSeconds,
        copy: copyAnswer,
        now: Date.now,
        timeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
        locale: deps.locale,
      }),
      battery: batteryFeature({
        power: () => {
          if (deps.hidden) return null;
          try {
            return deps.native()?.powerSource?.() ?? null;
          } catch (error) {
            console.error('[launcher] The battery couldn’t be read:', error);
            return null;
          }
        },
        health: async () => {
          if (deps.hidden) return null;
          try {
            const out = await runProgram(POWER_FILE, POWER_ARGS, {
              timeoutMs: POWER_LIMIT_MS,
              maxBytes: READ_MAX_BYTES,
            });
            return out.code === 0 ? readBatteryHealth(out.stdout) : null;
          } catch (error) {
            console.error('[launcher] The battery couldn’t be read:', error);
            return null;
          }
        },
        copy: copyAnswer,
        views,
      }),
      uuid: uuidFeature({ make: randomUUID, copy: copyAnswer }),
      'sleep-later': sleepLaterFeature(sleepLater),
      // Apps Using the Network: nettop read only while its view is open.
      'network-use': networkUseFeature(() => networkUseList.open()),
      // Checksum: a held or chosen file read only once its row is run, and
      // what was copied read only then.
      checksum: checksumFeature({
        held: () => holding.paths(),
        choose: () => chooseOne('file-or-folder'),
        hash: sha256File,
        copied: () => deps.pasteboard.readText(),
        copy: (text) => fx.add({ kind: 'copy', text }),
      }),
      // Mac Details: what is known at once, and the rest only once its
      // row is run, never in the tests' hidden mode.
      'mac-details': macDetailsFeature({
        system: readSystem,
        chip: () => cpus()[0]?.model.trim() || null,
        memory: totalmem,
        run: deps.hidden ? nothingRun : runProgram,
        views,
        copy: copyAnswer,
      }),
      // Look Up: run only once its row is run, and never in the tests'
      // hidden mode.
      'look-up': lookUpFeature({
        run: deps.hidden ? nothingRun : runProgram,
        views,
      }),
      fix: fixFeature({
        open: (part) => fixSomething.open(part),
        openSetting: openSettingPane,
      }),
      switches: switchesFeature((first) => hiddenSwitches.open(first)),
      slow: slowFeature(() => macSlow.open()),
      // Is It Down: only the host typed is asked, once its row is run, and
      // never in the tests' hidden mode.
      'is-down': isDownFeature({
        run: deps.hidden ? nothingRun : runProgram,
        online: () => localAddresses(networkInterfaces()).length > 0,
        views,
      }),
      // Where Did This Come From: a held or chosen file's Spotlight data,
      // read only once its row is run, and never in the tests' hidden mode.
      'came-from': cameFromFeature({
        held: () => holding.paths(),
        choose: () => chooseOne('file-or-folder'),
        whereFroms: async (file) =>
          readWhereFroms(
            await readOutput(
              MDLS_FILE,
              cameFromArgs(file),
              CAME_FROM_LIMIT_MS,
              CAME_FROM_MAX_BYTES,
            ),
          ),
        open: openAddress,
        copy: copyAnswer,
        list: cameFromList,
      }),
      // Why Did My Mac Wake: macOS's power log, read only once its row is
      // run.
      'why-wake': wakesFeature({
        readLog: () =>
          readOutput(
            PMSET_FILE,
            PMSET_LOG_ARGS,
            WAKES_LIMIT_MS,
            WAKES_MAX_BYTES,
          ),
        now: Date.now,
        timeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
        locale: deps.locale,
        copy: copyAnswer,
        list: wakesList,
      }),
      // What Crashed: the names in the person's own reports folder, read
      // only once its row is run; nothing inside a report is read.
      crashed: crashesFeature({
        files: async () => {
          if (deps.hidden) throw new Error('Nothing is read here');
          return readdir(path.join(deps.home, REPORTS_FOLDER)).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return [];
              throw error;
            },
          );
        },
        pathOf: (file) =>
          path.join(deps.home, REPORTS_FOLDER, path.basename(file)),
        open: openFile,
        reveal: revealFile,
        now: Date.now,
        timeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
        locale: deps.locale,
        list: crashesList,
      }),
      // Intel Apps: each installed app's program read from its start, only
      // once its row is run, and never in the tests' hidden mode.
      'intel-apps': intelAppsFeature({
        apps: () => (deps.hidden ? [] : (apps?.list() ?? [])),
        program: async (app) => {
          const info = await readPlistWithPlutil(
            path.join(app, 'Contents', 'Info.plist'),
          );
          const named =
            info && typeof info === 'object'
              ? (info as Record<string, unknown>).CFBundleExecutable
              : undefined;
          return typeof named === 'string' && named.trim()
            ? path.join(app, 'Contents', 'MacOS', path.basename(named.trim()))
            : null;
        },
        header: (file) => readStart(file, HEADER_BYTES),
        appleSilicon: () => /\bapple\b/i.test(cpus()[0]?.model ?? ''),
        reveal: revealFile,
        open: openFile,
        list: intelAppsList,
      }),
      // Devices Nearby: the Mac's address table, read only once its row is
      // run.
      nearby: nearbyFeature({
        read: async () =>
          readNearby(
            await readOutput(
              ARP_FILE,
              ARP_ARGS,
              NEARBY_LIMIT_MS,
              NEARBY_MAX_BYTES,
            ),
            localAddresses(networkInterfaces()),
          ),
        copy: copyAnswer,
        open: openAddress,
        list: nearbyList,
      }),
      // Stuck Printer: the print queue, read only once its row is run; only
      // the person's own jobs are ever cancelled, and never in the tests'
      // hidden mode.
      printer: printingFeature({
        read: async () => {
          if (deps.hidden) throw new Error('Nothing is run here');
          const options = {
            timeoutMs: PRINT_LIMIT_MS,
            maxBytes: PRINT_MAX_BYTES,
          };
          // With no printer set up, lpstat ends with an error and says
          // nothing on its output: that is no jobs, and none paused.
          const [jobs, printers] = await Promise.all([
            runProgram(LPSTAT_FILE, JOBS_ARGS, options),
            runProgram(LPSTAT_FILE, PRINTERS_ARGS, options),
          ]);
          if (jobs.code !== 0 && jobs.stdout.trim() !== '') {
            throw new Error(`lpstat ended with ${jobs.code}`);
          }
          return {
            jobs: readJobs(jobs.stdout),
            paused: readPausedPrinters(printers.stdout),
          };
        },
        cancel: async (id) => {
          if (deps.hidden) return;
          const out = await runProgram(CANCEL_FILE, [id], {
            timeoutMs: PRINT_LIMIT_MS,
            maxBytes: PRINT_MAX_BYTES,
          });
          if (out.code !== 0) throw new Error(`cancel ended with ${out.code}`);
        },
        user: () => userInfo().username,
        openSetting: openSettingPane,
        list: printingList,
      }),
      // Servers I Know: the names in ~/.ssh/config, read only once its row
      // is run; never in the tests' hidden mode.
      servers: serversFeature({
        hosts: async () =>
          deps.hidden ? [] : readSshHosts(await readSshConfig(sshFolder)),
        open: openAddress,
        copy: copyAnswer,
        list: serversList,
      }),
      // Copy My SSH Key: only a public key, read only once its row is run.
      'ssh-key': sshKeyFeature({
        keys: async () => (deps.hidden ? [] : readPublicKeys(sshFolder)),
        copy: copyAnswer,
        list: sshKeyList,
      }),
      // Reset a Permission: an installed app found by its name, reset only
      // by a press in the panel, asked twice; never in the tests' hidden
      // mode.
      'reset-permission': resetPermissionFeature({
        apps: () =>
          deps.hidden
            ? []
            : (apps?.list() ?? []).map(({ name, bundleId }) => ({
                name,
                bundleId,
              })),
        reset: async (args) => {
          if (deps.hidden) return false;
          const out = await runProgram(TCCUTIL_FILE, args, {
            timeoutMs: RESET_LIMIT_MS,
            maxBytes: RESET_MAX_BYTES,
          });
          return out.code === 0;
        },
        openSetting: openSettingPane,
        list: resetList,
      }),
      // Are These the Same: held or chosen files, read in the core only once
      // its row is run.
      'same-files': sameFilesFeature({
        held: () => holding.paths(),
        choose: () => chooseOne('file-or-folder'),
        same: sameBytes,
        bytes: smallBytes,
        views,
      }),
      // Lock, Hide, Make Runnable: held or chosen files, read only once its
      // row is run, and changed only by a press in the panel, asked twice;
      // never in the tests' hidden mode.
      'file-switches': fileSwitchesFeature({
        held: () => holding.paths(),
        choose: () => chooseOne('file-or-folder'),
        state: async (file) => {
          const info = await stat(file);
          const flags = readFlags(
            await readOutput(
              STAT_FILE,
              flagsArgs(file),
              FLAGS_LIMIT_MS,
              FLAGS_MAX_BYTES,
            ),
          );
          return { flags, mode: info.mode & 0o7777, file: info.isFile() };
        },
        set: async (file, one, on, state) => {
          if (deps.hidden) return;
          if (one.flag) {
            await readOutput(
              CHFLAGS_FILE,
              chflagsArgs(one.flag, on, file),
              FLAGS_LIMIT_MS,
              FLAGS_MAX_BYTES,
            );
            return;
          }
          if (!state.file) throw new Error('Only a file can be made runnable');
          await chmod(file, runnableMode(state.mode, on));
        },
        list: fileSwitchesList,
      }),
      // Phrases for what is already there: Reshape Text and Read Aloud, on
      // the text selected or copied, read only once its row is run.
      reshape: reshapeFeature((first) => reshape.openSelected(first)),
      'read-aloud': readAloudFeature(() => readAloud.start()),
      'timed-screenshot': timedScreenshotFeature({ capture: timedScreenshot }),
      services: servicesFeature(() => backgroundServices.open()),
      vpn: vpnFeature(() => vpnList.open()),
      'big-folders': bigFoldersFeature(() => bigFolders.open()),
      'whats-using': whatsUsingFeature({
        held: () => holding.paths(),
        choose: () => chooseOne('file-or-folder'),
        openPath: (file) => whatsUsing.openPath(file),
        openDisks: () => whatsUsing.openDisks(),
      }),
      'back-up-now': backUpNowFeature(() => backUpNow.open()),
      'security-check': securityCheckFeature(() => securityCheck.open()),
      'software-updates': softwareUpdatesFeature(() => softwareUpdates.open()),
      // Open Terminal Here: Finder is asked, and a folder chosen, only once
      // its row is run; Terminal is never opened in the tests' hidden mode.
      'terminal-here': terminalHereFeature({
        held: () => holding.paths(),
        isFolder: isFolderNow,
        named: (name) => {
          const key = foldName(name);
          const common = COMMON_FOLDERS.filter(
            (one) => foldName(one.title) === key || one.key === key,
          )
            .map((one) => one.where(deps.home))
            .filter(isFolderNow);
          return [
            ...common,
            ...foldersNamed(fileIndex.search(name, null).found, name),
          ].filter((one, at, all) => all.indexOf(one) === at);
        },
        finderFolder: async () => {
          if (deps.hidden || !store.getSettings().useFinderSelection) {
            return null;
          }
          const shown = readFinderFolder((await finderFolder()) ?? '');
          if (!shown) return null;
          return shown.folder ? shown.path : path.dirname(shown.path);
        },
        choose: () => chooseOne('file-or-folder'),
        open: async (folder) => {
          if (deps.hidden) return { kind: 'done', hide: false };
          const { file, args } = terminalProgram(folder);
          await hidePanel();
          const out = await runProgram(file, args, {
            timeoutMs: TERMINAL_LIMIT_MS,
            maxBytes: TERMINAL_MAX_BYTES,
          });
          if (out.code !== 0) throw new Error(`open ended with ${out.code}`);
          return { kind: 'done', hide: true };
        },
        home: deps.home,
      }),
      // Why Don't My Shortcuts Work: macOS asked who holds the keyboard
      // only once its row is run, and never in the tests' hidden mode.
      'secure-input': secureInputFeature({
        read: () =>
          readOutput(
            IOREG_FILE,
            IOREG_ARGS,
            SECURE_INPUT_LIMIT_MS,
            SECURE_INPUT_MAX_BYTES,
          ),
        processes: () => machine.list({ scripts: false }),
        appPath: (pid) =>
          openAppsNow()?.find((app) => app.pid === pid)?.path || null,
        showApp: async (appPath) => {
          await fx.now({ kind: 'open', path: appPath });
          return { kind: 'done', hide: true };
        },
        ending,
        openSetting: openSettingPane,
        list: secureInputList,
      }),
      // Certificate: only the host typed is asked, once its row is run,
      // and never in the tests' hidden mode.
      certificate: certificateFeature({
        read: async (host, port, timeoutMs) => {
          if (deps.hidden) throw new Error('Nothing is asked here');
          return readCertificate(host, port, timeoutMs);
        },
        now: Date.now,
        day: (at) =>
          new Intl.DateTimeFormat(deps.locale(), {
            dateStyle: 'medium',
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          }).format(at),
        views,
      }),
      // Extensions: read only once its row is run; nothing is changed.
      extensions: extensionsFeature({
        read: async () =>
          readExtensions(
            await readOutput(
              EXTENSIONS_FILE,
              EXTENSIONS_ARGS,
              EXTENSIONS_LIMIT_MS,
              EXTENSIONS_MAX_BYTES,
            ),
          ),
        apps: () =>
          deps.hidden
            ? []
            : (apps?.list() ?? []).map(({ name, bundleId }) => ({
                name,
                bundleId,
              })),
        openSetting: openSettingPane,
        copy: copyAnswer,
        list: extensionsList,
      }),
      // What I'm Sharing: the shared folders and File Sharing's port, read
      // only once its row is run; nothing is changed.
      sharing: sharingFeature({
        read: async () => {
          if (deps.hidden) throw new Error('Nothing is run here');
          // With nothing to list, sharing may end with an error: that is
          // none, so what it printed is read whatever it ended with.
          const [listed, netstat] = await Promise.all([
            runProgram(SHARING_FILE, SHARING_ARGS, {
              timeoutMs: SHARING_LIMIT_MS,
              maxBytes: SHARING_MAX_BYTES,
            }).then(({ stdout }) => stdout),
            readOutput(
              SHARING_NETSTAT_FILE,
              SHARING_NETSTAT_ARGS,
              SHARING_LIMIT_MS,
              SHARING_MAX_BYTES,
            ),
          ]);
          return {
            folders: readSharePoints(listed),
            on: fileSharingOn(netstat),
            connected: connectedTo(netstat).length,
          };
        },
        openFolder: openFile,
        openSetting: openSettingPane,
        home: deps.home,
        list: sharingList,
      }),
      // Change Its Date: held or chosen files, read only once a row is run.
      'file-date': fileDateFeature({
        held: () => holding.paths(),
        choose: () => chooseOne('file-or-folder'),
        open: (file, day) => fileDates.open(file, day),
      }),
      // Split and Join: held or chosen files; only a held file's size is
      // read before a row is run.
      'split-join': splitJoinFeature({
        held: () => holding.paths(),
        sizeOf: (file) => {
          try {
            const info = statSync(file, { throwIfNoEntry: false });
            return info?.isFile() ? info.size : null;
          } catch {
            return null;
          }
        },
        choose: () => chooseOne('file-or-folder'),
        openSplit: (file) => splitJoin.openSplit(file),
        openJoin: (first) => splitJoin.openJoin(first),
      }),
    },
    locale: deps.locale,
  });
  // Window Layouts. In the tests' hidden mode no window is ever moved.
  const windows = new WindowLayouts({
    native: () => (deps.hidden ? null : deps.native()),
    trusted: (ask) => face.trusted(ask),
    hidePanel,
    gaps: () => {
      const { windowGap, screenEdgeGap } = store.getSettings();
      return { between: windowGap, edge: screenEdgeGap };
    },
    grid: () => {
      const { gridColumns, gridRows } = store.getSettings();
      return { columns: gridColumns, rows: gridRows };
    },
    overlay: (view, onInput) =>
      face.showOverlay?.(view, undefined, onInput) ?? false,
    hideOverlay: (id) => face.hideOverlay?.(id),
    views,
    kept: () => store.windowSets(),
    listed: () => (shown ?? store).windowSets(),
    keep: (sets) => store.saveWindowSets(sets),
    forget: (itemId) => {
      bindings.remove(itemId);
      store.forget(itemId);
    },
    learnt: () => ({ ...store.learnt(), aliases: bindings.aliases() }),
    recordUse: (itemId, query) => store.recordUse(itemId, query, 1),
    ownBundleId: brand.appBundleId,
  });
  // Wipe-Down Lock: the keys are kept from the apps for a while, through
  // the one input monitor, with an overlay to unlock it by. In the tests'
  // hidden mode there is no tap, so nothing is locked.
  const wipeLock = new WipeDownLock({
    monitor: inputMonitor,
    overlay: (view, onPress) => face.showOverlay?.(view, onPress) ?? false,
    hideOverlay: (id) => face.hideOverlay?.(id),
  });
  // Permission Check, which asks macOS for each permission from the core
  // and from the helper, and keeps a report beside launcher.json. Only
  // when the person runs it; never in the tests' hidden mode.
  const permissionCheck = deps.hidden
    ? undefined
    : new PermissionCheck({
        native: deps.native,
        helper: () => deps.permissionHelper?.() ?? null,
        folder: path.dirname(deps.storeFile),
        versions: { app: deps.version, core: coreVersion },
        self: { pid: process.pid, path: process.execPath },
        home: homedir(),
        hidePanel,
        overlay: (view) => face.showOverlay?.(view) ?? false,
        notify: (title, body, file) => notify(title, body, file),
        push: (view) => views.push(view),
      });
  // Screen Colour Sampler. In the tests' hidden mode nothing is picked.
  const colourSampler = new ColourSampler({
    native: () => (deps.hidden ? null : deps.native()),
    kept: () => store.colours(),
    keep: (hex) => store.recordColour(hex),
    hidePanel,
    copy: async (text) => {
      await fx.now({ kind: 'copy', text });
    },
    overlay: (view) => face.showOverlay?.(view) ?? false,
    push: (view) => views.push(view),
  });
  /** Every hour: what has been kept too long, and the pictures written out. */
  const sweepClipboard = async () => {
    await clipboardFeature.sweepDue();
    await removeOldImageFiles(clipboardImages);
  };
  // The launcher's encrypted database, with a key in the Keychain: opened
  // once for every feature that keeps something in it.
  const database = new LauncherDatabase({
    dir: launcherDir,
    sealer: deps.keys,
  });
  // What Speak to Type typed, while the person keeps it, and how much was
  // spoken each day.
  const speakHistory = new SpeakHistory({
    database,
    keep: () => store.getSettings().speakToTypeHistory,
  });
  // Reads the text in pictures, one at a time and never in a hurry, for
  // every feature that finds pictures by their text: each adds itself as a
  // source. It runs while the launcher is on.
  const pictureQueue = new ReadQueue({
    read: deps.readPicture ?? pictureReader(),
  });
  // What was copied. A copied picture's text is read on that queue, unless
  // it was copied in an app whose copies are left alone.
  const history = new ClipHistory({
    database,
    persist: () => store.getSettings().clipboardHistory.persist,
    readable: (app) => {
      const { persist, excludedApps } = store.getSettings().clipboardHistory;
      return readsPictureText(persist, app, excludedApps);
    },
    unread: () => pictureQueue.poke(),
  });
  const clipPictures = new ClipPictures({ history, dir: clipboardReading });
  // Paste in Order: copies picked or collected, pasted back one by one by
  // a hotkey, with a count at the top of the screen. It keeps only their
  // numbers, in memory, and ends as clipboard history is turned off.
  const inOrder = new PasteInOrder({
    history,
    enabled: () => store.getSettings().clipboardHistory.enabled,
    ownCopy: (hash, kind) => watcher.ownCopy(hash, kind),
    pasteReady: () => face.pasteReady(),
    secureInput: () => deps.native()?.secureInput() ?? true,
    paste: (content) => fx.now({ kind: 'paste', content }),
    writeText: async (text) => {
      await fx.now({ kind: 'copy', text });
    },
    writeImage: async (png) => {
      await fx.now({ kind: 'copy', png });
    },
    hidePanel,
    tell: (title, body) => notify(title, body),
    overlay: (view) => face.showOverlay?.(view) ?? false,
    hideOverlay: (id) => face.hideOverlay?.(id),
    monitor: inputMonitor,
    hotkey: () => {
      const hotkey = store.bindings()[PASTE_NEXT_ID]?.hotkey;
      return hotkey ? formatAccelerator(hotkey) : null;
    },
  });
  pictureQueue.addSource(clipPictures);
  // The screenshots and screen recordings on this Mac, kept track of only
  // while Screenshot Finder is turned on: their pictures are read on that
  // queue too.
  const captures = new ScreenshotIndexer({
    database,
    queue: pictureQueue,
    ...deps.finders?.captures,
  });
  const watcher = new ClipboardWatcher({
    source: {
      has: (format) => deps.pasteboard.has(format),
      readText: () => deps.pasteboard.readText(),
      readImage: (max) => deps.pasteboard.readImage(max),
      changeCount: () => deps.pasteboard.changeCount(),
    },
    // Each copy kept is offered to Paste in Order, which takes it only
    // while collecting.
    history: {
      mac: (kind, content) => history.mac(kind, content),
      addText: (...copy) => {
        const id = history.addText(...copy);
        inOrder.copied(id);
        return id;
      },
      addImage: async (...copy) => {
        const id = await history.addImage(...copy);
        inOrder.copied(id);
        return id;
      },
    },
    thumbnail: (png) => deps.images.clipThumbnail(png),
    frontApp: () => deps.native()?.frontmostApp() ?? null,
    excluded: (bundleId) =>
      store
        .getSettings()
        .clipboardHistory.excludedApps.some((one) => one.bundleId === bundleId),
    tidy: {
      on: () => store.getSettings().clipboardHistory.tidyLinks,
      write: (text) => fx.now({ kind: 'copy', text }),
    },
    expiry: {
      copied: () => expiry.copied(),
      stopped: () => expiry.stopped(),
    },
    counted: (count) => copyClock.counted(count),
  });
  // Empties the clipboard a while after the last copy, or as the Mac
  // sleeps or locks. The screen writes the clipboard, so it is emptied as
  // an effect: copying no text takes off whatever was there.
  const expiry: ClipboardExpiry = new ClipboardExpiry({
    settings: () => store.getSettings().clipboardHistory,
    unchanged: () => watcher.holdsLastSeen(),
    empty: () => fx.now({ kind: 'copy', text: '' }),
    emptied: () => watcher.emptied(),
  });
  const permissions = new Permissions({
    native: deps.native,
    trusted: (ask) => face.trusted(ask),
    askFinder: () => askForFinder(),
    openUrl: async (url) => {
      await fx.now({ kind: 'open', url });
    },
  });
  const clipboardFeature: ClipboardFeature = new ClipboardFeature({
    history,
    watcher,
    scheduler,
    settings: () => store.getSettings().clipboardHistory,
  });
  /** The tools a copied picture can be opened in, as they are now. */
  const imageTools = () => {
    // No document among them, so no names are needed.
    const tools = toolsFor(['image'], []);
    return CLIP_IMAGE_TOOLS.flatMap(
      (id) => tools.find((tool) => tool.id === id) ?? [],
    );
  };
  // Reshape Text: a view of what a text can be made into, for a copy or
  // the selected text. Only which reshapes were used last is kept.
  const reshape = new ReshapeText({
    views,
    kept: () => store.reshapes(),
    keep: (used) => store.saveReshapes(used),
    locale: deps.locale,
    use: {
      canPaste: () => face.canPaste(),
      pasteReady: () => face.pasteReady(),
      paste: (content) => fx.now({ kind: 'paste', content }),
      selectedText: () => face.selectedText(),
      has: (format) => deps.pasteboard.has(format),
      readText: () => deps.pasteboard.readText(),
      writeText: async (text) => {
        await fx.now({ kind: 'copy', text });
      },
      hidePanel,
      tell: (title, body) => notify(title, body),
    },
  });
  // Clipboard History in the panel.
  const clipboardView = new ClipboardView({
    history,
    views,
    enabled: () => store.getSettings().clipboardHistory.enabled,
    memoryOnly: () => store.getSettings().clipboardHistory.persist === 'memory',
    locale: deps.locale,
    inOrder,
    reshape,
    use: {
      writeText: async (text) => {
        await fx.now({ kind: 'copy', text });
      },
      writeImage: async (png) => {
        await fx.now({ kind: 'copy', png });
      },
      ownCopy: (hash, kind) => watcher.ownCopy(hash, kind),
      canPaste: () => face.canPaste(),
      pasteReady: () => face.pasteReady(),
      paste: (content) => fx.now({ kind: 'paste', content }),
      tell: (title, body) => notify(title, body),
      hidePanel,
      openLink: async (link) => {
        await fx.now({ kind: 'open', url: link });
      },
      canDownload: () => enabledExternal(deps.externalTools).includes('ytdlp'),
      downloadVideo: async (link) =>
        openInMainWindow('/download-video', actionDeps, { link }),
      imageTools,
      ...(!deps.hidden && {
        showQrCode: (text: string) => qrCodes.show({ kind: 'text', text }),
        readAloud: (text: string) => readAloud.read(text),
      }),
      openImageIn: async (toolId, png) => {
        const tool = imageTools().find(({ id }) => id === toolId);
        if (!tool) throw new Error('That tool isn’t there');
        const file = await writeImageFile(clipboardImages, png);
        return openFilesInTool(tool, [file], actionDeps);
      },
    },
  });
  /** Watches the clipboard while it is turned on and the launcher is. */
  const syncClipboard = () => {
    const wanted =
      !deps.hidden && on && store.getSettings().clipboardHistory.enabled;
    // Nothing is left waiting to be pasted, nor its note on screen.
    if (!wanted) inOrder.turnedOff();
    return clipboardFeature.sync(wanted);
  };
  // Text the person saved, to insert.
  const snippets: Snippets = new Snippets({
    database,
    views,
    learnt: () => store.learnt(),
    recordUse: (itemId) => store.recordUse(itemId, '', 1),
    forget: (itemId) => store.forget(itemId),
    aliasOwner: (alias) => {
      const owner = Object.entries(bindings.aliases()).find(([, other]) =>
        sameAlias(other, alias),
      );
      if (!owner) return null;
      const name = bindings.nameOf(owner[0]);
      return name ? `“${name}”` : 'Something else';
    },
    locale: deps.locale,
    lastAnswer: () => store.calcHistory()[0]?.copy,
    browserTab,
    use: {
      pasteReady: () => face.pasteReady(),
      paste: (content, back) =>
        fx.now({ kind: 'paste', content, cursorBack: back }),
      selectedText: () => face.selectedText(),
      readClipboard: () => deps.pasteboard.readText(),
      writeText: async (text) => {
        await fx.now({ kind: 'copy', text });
      },
      hidePanel,
      tell: (title, body) => notify(title, body),
      chooseImport: () => chooseOne('snippets-file'),
    },
  });
  // Typed Expansions: a keyword typed in any app becomes its snippet, once
  // its tweak is on. The screen carries each out.
  const expansions = new TypedExpansions({
    snippets,
    pasteReady: () => face.pasteReady(),
    secureInput: () => deps.native()?.secureInput() ?? true,
    carryOut: (effect) => fx.now(effect),
    tell: (title, body) => notify(title, body),
  });
  // Pad's pages, in the same database, and their rows in main search.
  const pad = new Pad({
    database,
    dir: launcherDir,
    forget: (id) => store.forget(padItemId(id)),
  });
  // Recipes, in the same database, checked against the tools this core
  // runs.
  const recipes = new RecipeStore({
    database,
    tools: deps.recipeTools ?? (() => undefined),
  });
  // Projects, sealed beside the database.
  const projects = new ProjectStore({ dir: launcherDir, database });
  // What a run makes along the way is kept beside the launcher's own data,
  // in a folder only the runner writes, and gone once the run ends.
  const recipeRuns = new RecipeRunner({
    queue: deps.tools,
    tools: deps.recipeTools ?? (() => undefined),
    workDir: path.join(path.dirname(deps.storeFile), 'recipe-runs'),
    saveDir: deps.getSaveFolder,
    savePlace: () => store.getSettings().saveResults ?? 'folder',
    ...(deps.cleared && { cleared: deps.cleared }),
    ...(deps.temporary && { temporary: deps.temporary }),
    inOfflaneSupport: (dir) => deps.offlaneFolder?.inSupport(dir) ?? false,
    look: async (file) => {
      const info = await lstat(file).catch(() => null);
      return info
        ? {
            size: info.size,
            mtimeMs: info.mtimeMs,
            ino: info.ino,
            file: info.isFile(),
          }
        : null;
    },
    trash: deps.trash,
    noteSaved: (file, since) => deps.tools.noteSaved(file, since),
  });
  // Folder rules, kept beside the database and sealed with its key; they
  // go when it is erased.
  const folderRules = new FolderRules({
    file: new RulesFile({ dir: launcherDir, database }),
    recipes,
    runs: recipeRuns,
    tools: deps.recipeTools ?? (() => undefined),
    home: deps.home,
    saveDir: deps.getSaveFolder,
    savePlace: () => store.getSettings().saveResults ?? 'folder',
    watch: watchFolder,
    trash: deps.trash,
    madeElsewhere: () => deps.savedFiles.known(),
    tell: (title, body) => notify(title, body),
    inOfflaneSupport: (dir) => deps.offlaneFolder?.inSupport(dir) ?? false,
  });
  database.onErase(() => folderRules.erase());
  const padRows = new PadRows({
    pad,
    learnt: () => store.learnt(),
    recordUse: (itemId) => store.recordUse(itemId, '', 1),
    openPage: (route) => openInMainWindow(route, actionDeps),
    copy: async (text) => {
      await fx.now({ kind: 'copy', text });
    },
  });
  // Backups of all of it: made when asked for, and each day or week.
  const backups: Backups = new Backups({
    dir: path.join(launcherDir, 'backups'),
    sealer: deps.keys,
    store,
    snippets,
    recipes,
    projects,
    clips: clipboardFeature,
    appSettings: deps.appSettings,
    setLauncherSetting: async (name, value) => {
      // Those Settings changes in ways of their own, and so does this.
      if (name === 'quitAllKeep') {
        store.setSettings({ quitAllKeep: readExcluded(value) ?? [] });
        return;
      }
      if (name === 'lastWindowKeep') {
        store.setSettings({ lastWindowKeep: readExcluded(value) ?? [] });
        lastWindow.sync();
        return;
      }
      if (name === 'clipboardHistory') {
        // Where copies are kept stays as it is here: changing it deletes
        // those on disk, which only the person may say.
        const {
          persist: _persist,
          excludedApps,
          ...change
        } = {
          ...(value as Record<string, unknown>),
        };
        await set({ clipboardHistory: change });
        const clip = store.getSettings().clipboardHistory;
        const known = new Set(clip.excludedApps.map((app) => app.bundleId));
        const more = (readExcluded(excludedApps) ?? []).filter(
          (app) => !known.has(app.bundleId),
        );
        store.setSettings({
          clipboardHistory: {
            ...clip,
            excludedApps: [...clip.excludedApps, ...more].slice(
              0,
              MAX_EXCLUDED,
            ),
          },
        });
        return;
      }
      const state = await set({ [name]: value });
      if (state.rejected) throw new Error('That hotkey is taken');
    },
    restored: () => {
      bindings.sync();
      face.syncMenuBar();
    },
    scheduler,
    views,
    chooseImport: () => chooseOne('backup-file'),
    saveFolder: deps.getSaveFolder,
    hidePanel,
    reveal: async (file) => {
      await fx.now({ kind: 'reveal', paths: [file] });
    },
    tell: (title, body) => notify(title, body),
    locale: deps.locale,
  });
  // Quick Add, in a view of its own: a line made into a reminder, an event
  // or a note by the core. The browser is asked for its page only when the
  // row that attaches it is picked.
  const quickAddView = deps.quickAdd
    ? new QuickAddView({
        quickAdd: deps.quickAdd,
        views,
        use: {
          pasteReady: () => face.pasteReady(),
          selectedText: () => face.selectedText(),
          browserInFront: () =>
            !deps.hidden &&
            browserFor(deps.native()?.frontmostApp()?.bundleId) !== null,
          readPage: async () => {
            const answer = await browserTabs.read();
            return answer.kind === 'refused'
              ? answer
              : { kind: 'link', link: answer.tab.url };
          },
        },
        locale: deps.locale,
      })
    : undefined;
  // The Agenda, in a view of its own, and the next event in main search.
  const agendaRows = deps.agenda
    ? new AgendaRows({
        agenda: deps.agenda,
        views,
        fx,
        locale: deps.locale,
        log: (message) => console.error(`[agenda] ${message}`),
      })
    : undefined;
  // Today, in a view of its own: the day's events, reminders and free time.
  const todayRows =
    deps.agenda && deps.today
      ? new TodayRows({
          today: deps.today,
          agenda: deps.agenda,
          views,
          fx,
          locale: deps.locale,
        })
      : undefined;
  // Translate, in a view of its own; nothing translated is kept.
  const translate = new Translate({
    engine: deps.translation ?? {
      languages: () => [],
      downloaded: () => false,
      translate: () => Promise.reject(new Error('Nothing translates here')),
    },
    views,
    use: {
      canPaste: () => face.canPaste(),
      pasteReady: () => face.pasteReady(),
      paste: (content) => fx.now({ kind: 'paste', content }),
      selectedText: () => face.selectedText(),
      writeText: async (text) => {
        await fx.now({ kind: 'copy', text });
      },
      hidePanel,
      tell: (title, body) => notify(title, body),
    },
    kept: () => store.translate(),
    keep: (kept) => store.saveTranslate(kept),
    forget: (itemId) => {
      bindings.remove(itemId);
      store.forget(itemId);
    },
    preferred: () => deps.mac?.preferred() ?? [],
    learnt: () => ({ ...store.learnt(), aliases: bindings.aliases() }),
    recordUse: (itemId, query) => store.recordUse(itemId, query, 1),
  });
  // Travel time, for a journey typed in the search; nothing of it is kept
  // once the panel hides.
  const travel = new TravelTime({
    ask: deps.hidden ? null : (deps.travel ?? null),
    views,
    writeText: async (text) => {
      await fx.now({ kind: 'copy', text });
    },
    openUrl: async (url) => {
      await fx.now({ kind: 'open', url });
    },
    hidePanel,
    locale: deps.locale,
    numbers: () =>
      numberStyle(store.getSettings().decimalSeparator, deps.locale()),
  });
  // Copy Text from Screen. In the tests' hidden mode no area is picked.
  const screenText = new ScreenText({
    folder: path.join(launcherDir, 'screen-text'),
    capture: deps.hidden ? async () => {} : appCaptureArea,
    read: deps.readPicture ?? pictureReader(),
    readCodes: appReadCodes,
    screenRecording: () => permissions.granted('screen-recording'),
    askScreenRecording: () => permissions.request('screen-recording'),
    hidePanel,
    copy: async (text) => {
      await fx.now({ kind: 'copy', text });
    },
    open: (url) => fx.add({ kind: 'hide' }, { kind: 'open', url }),
    overlay: (view) => face.showOverlay?.(view) ?? false,
    push: (view) => views.push(view),
  });
  const captureCommands = new CaptureCommands({
    captures: () => deps.captures?.() ?? null,
    hidePanel,
    overlay: (view) => face.showOverlay?.(view) ?? false,
  });
  // A recording stopped from here goes to What's Next?: the launcher shows
  // holding it, with the tools for a video.
  // Search Recordings: the words of recordings, sealed beside the
  // database, and the list that searches them.
  const recordingWords = new SaidIndex({
    dir: launcherDir,
    database,
    sources: deps.recordingWords ?? {
      look: async () => ({ candidates: [], unread: ['library', 'history'] }),
    },
    watch: {
      folder: () => deps.recordingWords?.folder() ?? null,
      watch: watchFolder,
    },
  });
  recordingWords
    .start()
    .catch((error) => console.warn('[launcher] Search Recordings:', error));
  const searchRecordings = new SearchRecordings({
    index: recordingWords,
    momentOf: async (key, at) =>
      (await deps.recordingWords?.momentOf(key, at)) ?? null,
    open: (moment) =>
      openInMainWindow(
        'recording' in moment ? '/record-audio' : '/history',
        actionDeps,
        { moment },
      ),
    views,
  });
  const recordCommands = new RecordCommands({
    recordings: () => deps.recordings?.() ?? null,
    hidePanel,
    whatsNext: async (file) => {
      await intake.files([file], 'drop', false);
      fx.add({ kind: 'show' });
    },
  });
  screenText
    .clearLeftovers()
    .catch((error) =>
      console.error('[launcher] Old pictures of the screen remain:', error),
    );
  // Show as QR Code and Make Wi-Fi QR Code. In the tests' hidden mode no
  // code is drawn.
  const qrCodes = new QrCodes({
    draw: deps.hidden ? null : appDrawQr,
    selectedText: () => face.selectedText(),
    browserTab,
    clipboardText: () => deps.pasteboard.readText(),
    views,
    copy: async (text) => {
      await fx.now({ kind: 'copy', text });
    },
    copyPng: async (png) => {
      await fx.now({ kind: 'copy', png });
    },
    saveFolder: deps.getSaveFolder,
    reveal: (file) =>
      fx.add({ kind: 'hide' }, { kind: 'reveal', paths: [file] }),
  });
  // Read Aloud, in the Mac's own voices. In the tests' hidden mode
  // nothing is spoken.
  const readAloud = new ReadAloud({
    voices: appVoices,
    speak: deps.hidden ? null : appSpeaking,
    preferred: () => deps.mac?.preferred() ?? [deps.locale()],
    selectedText: () => face.selectedText(),
    clipboardText: () => deps.pasteboard.readText(),
    changed: () => face.syncMenuBar(),
    hide: () => fx.add({ kind: 'hide' }),
    tell: (title, body) => notify(title, body),
  });
  // Character Finder, in a grid of its own.
  const characters = new Characters({
    views,
    use: {
      canPaste: () => face.canPaste(),
      pasteReady: () => face.pasteReady(),
      paste: (content) => fx.now({ kind: 'paste', content }),
      writeText: async (text) => {
        await fx.now({ kind: 'copy', text });
      },
      hidePanel,
      tell: (title, body) => notify(title, body),
    },
    kept: () => store.characters(),
    keep: (kept) => store.saveCharacters(kept),
    preferred: () => deps.mac?.preferred() ?? [],
    names: (language) => readCharacterNames(language),
  });
  // Screenshot Finder, in a grid of its own, and clearing old ones out.
  const screenshots = new ScreenshotFinder({
    index: captures,
    enabled: () => store.getSettings().screenshotFinder,
    views,
    effects: (...effects) => fx.add(...effects),
    thumbnail: (file, px) => deps.images.thumbnail(file, px),
    tools: (name) => toolsFor([kindOf(name)], [name]),
    openIn: async (toolId, file) => {
      const name = path.basename(file);
      const tool = toolsFor([kindOf(name)], [name]).find(
        ({ id }) => id === toolId,
      );
      if (!tool) throw new Error('That tool isn’t there');
      return openFilesInTool(tool, [file], actionDeps);
    },
    trash: deps.trash,
    tell: (title, body) => notify(title, body),
    locale: deps.locale,
    ...(deps.finders?.captures?.stat && { stat: deps.finders.captures.stat }),
  });
  /** Keeps track of screenshots while Screenshot Finder is turned on and
   *  the launcher is; otherwise not, with what was read kept for later. */
  const syncScreenshots = async () => {
    if (!deps.hidden && on && store.getSettings().screenshotFinder) {
      await captures.start();
    } else await captures.stop();
  };
  /** Keeps the file index while it has been asked for and the launcher
   *  is on; otherwise not, with what it listed kept for later. Started on
   *  the turn after the core's own start, or at once with `now`. */
  const syncFileIndex = (now = false) =>
    fileIndex.sync(!deps.hidden && on, now);
  // Asking for access to files, the first time the files view opens: until
  // the person answers, the view that asks is shown in its place, and no
  // index is made. Either answer asks for the index and starts it at once.
  const fileAccess = new FileAccess({
    answered: () => store.getSettings().fileIndex,
    check: () => (fileIndexFinders.checkAccess ?? hasFullDiskAccess)(deps.home),
    startIndex: async () => {
      store.setSettings({ fileIndex: true });
      await syncFileIndex(true);
    },
    effects: (...effects) => fx.add(...effects),
    tell: (answer) => publish('launcher:file-access', answer),
    ...(accessClock && { clock: accessClock }),
  });
  /** Screenshot Finder was turned off: every capture listed and all text
   *  read from them is deleted, and no thumbnail is kept. The files
   *  themselves are untouched. */
  const forgetScreenshots = async () => {
    screenshots.forget();
    await captures.clear();
  };
  // Menu Search: the commands of the app in front, read through
  // Accessibility, never before it is first used.
  const menuSearch = new MenuSearch({
    native: deps.native,
    views,
    trusted: () => face.trusted(false),
    askAccessibility: () => permissions.request('accessibility'),
    hidePanel,
    tell: (title, body) => notify(title, body),
    strictness: () => store.getSettings().matchStrictness,
    hidden: deps.hidden,
  });
  // The icon key of an installed app, by its bundle id, for the rows of
  // windows: looked up in the list of apps last seen.
  let iconKeys: {
    apps: readonly AppEntry[];
    keys: Map<string, string>;
  } | null = null;
  const appIconOf = (bundleId: string): string | undefined => {
    const list = apps?.list() ?? [];
    if (iconKeys?.apps !== list) {
      iconKeys = {
        apps: list,
        keys: new Map(list.map((app) => [app.bundleId, iconKey(app)])),
      };
    }
    return iconKeys.keys.get(bundleId);
  };
  // Window List: every open window, read each time it opens. In the tests'
  // hidden mode no window is ever read or touched.
  const windowList = new WindowList({
    native: deps.native,
    views,
    trusted: () => face.trusted(false),
    askAccessibility: () => permissions.request('accessibility'),
    screenRecording: () => permissions.granted('screen-recording'),
    askScreenRecording: () => permissions.request('screen-recording'),
    hidePanel,
    tell: (title, body) => notify(title, body),
    strictness: () => store.getSettings().matchStrictness,
    iconOf: appIconOf,
    appIcons: (keys) => icons.get(keys),
    own: { bundleIds: [brand.appBundleId], pids: [process.pid] },
    hidden: deps.hidden,
  });
  // The person's own scripts, as commands.
  const scripts: ScriptCommands = new ScriptCommands({
    folder: () => store.getSettings().scriptsFolder,
    offlaneFolder: () => deps.offlaneFolder?.now()?.root ?? null,
    home: () => deps.home,
    found: (listed) => {
      folderScripts
        .carry(listed)
        .catch((error) =>
          console.error('[launcher] Scripts’ ids couldn’t be carried:', error),
        );
    },
    approved: (file) => store.scriptApproval(file),
    approve: (file, hash) => store.approveScript(file, hash),
    views,
    learnt: () => ({ ...store.learnt(), aliases: bindings.aliases() }),
    recordUse: (itemId, query) => store.recordUse(itemId, query, 1),
    hidePanel,
    visible: () => face.visible(),
    tell: (title, body) => notify(title, body),
    // Only a panel that shows has the row to change.
    said: (subtitles) => {
      if (face.visible()) sendContext({ subtitles });
    },
  });
  /** Turns script commands on with this folder, or off with none. What was
   *  approved in another folder, and learnt of its scripts, is forgotten. */
  const useScriptsFolder = async (folder: string | null) => {
    if (folder !== store.getSettings().scriptsFolder) {
      store.forgetApprovals();
      store.forgetWhere((itemId) => scriptIdOf(itemId) !== null);
      store.setSettings({ scriptsFolder: folder });
    }
    if (on && folder) await scripts.sync();
    else scripts.stop();
  };
  // Scripts in the Offlane folder, once one is in use.
  const folderScripts: FolderScripts = new FolderScripts({
    offlaneFolder: () => deps.offlaneFolder?.now()?.root ?? null,
    own: path.join(path.dirname(deps.storeFile), 'Scripts'),
    home: deps.home,
    kept: {
      folder: () => store.getSettings().scriptsFolder,
      approval: (file) => store.scriptApproval(file),
      formerKey: () => store.formerScriptKey(),
      use: (folder, approvals) => {
        store.setSettings({ scriptsFolder: folder });
        store.forgetApprovals();
        for (const [file, hash] of approvals) store.approveScript(file, hash);
      },
      rename: (renamed) => {
        if (store.renameItems(renamed)) bindings.sync();
      },
    },
    sync: async () => {
      if (on && store.getSettings().scriptsFolder) await scripts.sync();
      else scripts.stop();
    },
    log: (line) => console.warn(`[launcher] ${line}`),
  });
  const timers: Timers = new Timers({
    scheduler,
    views,
    hidePanel,
    seen: () => face.menuBarShown(),
    tell: (title, body) =>
      deps.notifier.show({ title, body }, () => {
        // A timer nobody notices is none: it is said every other way.
        fx.add(
          { kind: 'beep' },
          { kind: 'menuBarNote', text: `Time’s up: ${title}` },
        );
        say(`${title}: ${body}`);
      }),
    locale: deps.locale,
  });
  // Hiding and quitting apps that run. Offlane's own is left alone.
  const appControl = new AppControl({
    native: deps.native,
    fx,
    ownBundleId: brand.appBundleId,
    say: (title, body) => notify(title, body),
    versionOf: (app) => appVersion(app.path),
    locale: deps.locale,
  });
  // The apps the person chose, quit once they are left unused. Offlane's
  // own is never among them.
  const idleCloser = new IdleCloser({
    native: deps.native,
    kept: () => store.idleCloser(),
    keep: (kept) => store.saveIdleCloser(kept),
    trusted: (ask) => face.trusted(ask),
    views,
    nameOf: (bundleId) =>
      apps?.list().find((app) => app.bundleId === bundleId)?.name ?? null,
    ownBundleId: brand.appBundleId,
    hidden: deps.hidden,
  });
  // Work Sessions: a goal and a length, with apps kept away meanwhile.
  // Offlane's own is never kept away.
  const workSessions: WorkSessions = new WorkSessions({
    native: deps.native,
    kept: () => store.workSessions(),
    listed: () => shown?.workLists() ?? store.workSessions().lists,
    keep: (kept) => store.saveWorkSessions(kept),
    scheduler,
    views,
    tell: (title, body) => notify(title, body),
    changed: () => face.syncMenuBar(),
    nameOf: (bundleId) =>
      apps?.list().find((app) => app.bundleId === bundleId)?.name ?? null,
    ownBundleId: brand.appBundleId,
    hidden: deps.hidden,
    locale: deps.locale,
    front: () => deps.native()?.frontmostApp() ?? null,
  });
  // Shelve Everything and Restore: every app put away with its windows and
  // tabs, kept sealed beside the database, and opened again. Offlane's own
  // is never shelved; in the tests' hidden mode nothing is.
  const shelfFile = new ShelfFile({ dir: launcherDir, database });
  const shelf = new ShelfFeature({
    native: deps.native,
    trusted: (ask) => face.trusted(ask),
    views,
    file: shelfFile,
    // An app that can't be opened fails the effect, with why.
    openApp: async (where) => {
      await fx.now({ kind: 'open', path: where });
    },
    pathOf: (bundleId) =>
      apps?.list().find((app) => app.bundleId === bundleId)?.path ?? null,
    nameOf: (bundleId) =>
      apps?.list().find((app) => app.bundleId === bundleId)?.name ?? null,
    hidePanel,
    tell: (title, body) => notify(title, body),
    ownBundleId: brand.appBundleId,
    hidden: deps.hidden,
    locale: deps.locale,
  });
  // The Top-Edge Tray: files dropped on the top centre of a display, kept
  // by where they are, sealed beside the database, until cleared. Sending
  // them to a tool holds them in the launcher, as a drop on it would.
  const edgeTray = new EdgeTray({
    file: new EdgeTrayFile({ dir: launcherDir, database }),
    native: deps.native,
    publish: (state) => publish(LAUNCHER_IPC.edgeTray, state),
    hold: (paths) => intake.files(paths, 'drop', false),
    // A recipe run on the tray's files, which are never held: the tray
    // keeps them.
    runRecipe: async (recipeId, paths) =>
      recipeRows.runFiles(recipeId, paths, await lookedKinds(paths), false),
    views,
  });
  // Removing an app and what it left; never Offlane's own.
  const appRemover = new AppRemover({
    home: deps.home,
    appControl,
    native: deps.native,
    installed: () => apps?.list() ?? [],
    own: { bundleId: brand.appBundleId, name: brand.productName },
    views,
    fx,
    trash: deps.trash,
    tell: (title, body) => notify(title, body),
  });
  // Disk Tidy. Nothing it finds is ever deleted: it goes to the Trash,
  // which is only emptied when asked. Offlane's own is kept as if it were
  // always running. In the tests' hidden mode macOS is never asked for
  // anything: not which apps run, nor Finder, System Events or Spotlight.
  const own = { bundleId: brand.appBundleId, name: brand.productName };
  const runningApps = () =>
    deps.hidden ? null : (deps.native()?.runningApps?.() ?? null);
  const tidy: LauncherTidy = {
    disk: new DiskTidy({
      home: deps.home,
      running: runningApps,
      own: { bundleId: own.bundleId, path: '' },
      appName: own.name,
      trash: deps.trash,
      leftAlone: (file) => deps.offlaneFolder?.leftAlone(file) ?? false,
      emptyTrash: async () => {
        if (deps.hidden) throw new Error('That can’t be done on this Mac');
        const result = await runAppleScript(EMPTY_TRASH, 610_000);
        if (result.kind === 'refused') {
          throw new Error(`${own.name} isn’t allowed to control Finder`);
        }
        if (result.kind === 'failed') {
          console.error('[tidy] The Trash couldn’t be emptied:', result);
          throw new Error('The Trash couldn’t be emptied');
        }
      },
    }),
    duplicates: new DuplicateFinder({
      home: deps.home,
      leftOut: () => offlaneParts()?.support ?? null,
      appName: own.name,
      trash: deps.trash,
    }),
    apps: new AppTidy({
      home: deps.home,
      // The app list while the launcher is on; else the app folders are
      // read for this scan alone.
      installed: async () =>
        apps?.list() ??
        (deps.finders?.apps
          ? deps.finders.apps()
          : scanApps(roots, {
              extraApps: DEFAULT_EXTRA_APPS,
              excludeBundleIds: [brand.appBundleId],
            })),
      uses: async () => {
        await usage.refresh();
        return usage.current();
      },
      running: runningApps,
      own,
      appName: own.name,
      ...(!deps.hidden && {
        appsWithIds: findAppsWithIds,
        loginItems: async () => {
          const result = await runAppleScript(LOGIN_ITEMS, 10_000);
          if (result.kind === 'refused') return 'refused';
          if (result.kind === 'failed') throw new Error(result.message);
          return parseLoginItems(result.output);
        },
      }),
      trash: deps.trash,
    }),
  };
  // Next Output, the speakers once headphones go, and the microphones. In
  // the tests' hidden mode no device is changed.
  const sound = new Sound({
    helper: () => deps.sound?.() ?? null,
    kept: () => store.sound(),
    keep: (kept) => store.saveSound(kept),
    overlay: (view) => face.showOverlay?.(view) ?? false,
    hidePanel,
    views,
    changed: () => face.syncMenuBar(),
    hidden: deps.hidden,
  });
  // Items' hotkeys made of a modifier tapped twice, which the input
  // monitor hears, as the screen can't.
  const doubleTaps = new DoubleTapHotkeys({ monitor: inputMonitor });
  // Items' own aliases and hotkeys.
  const bindings: ItemBindings = new ItemBindings({
    store,
    // As the list has them: what the Offlane folder takes in has no alias
    // until all of it is in.
    quicklinks: () => (shown ?? store).quicklinks(),
    views,
    hotkeys: new ItemHotkeys({
      register: (accelerator, onPress) =>
        doubleTapOf(accelerator)
          ? doubleTaps.register(accelerator, onPress)
          : face.registerHotkey(accelerator, onPress),
      unregister: (accelerator) =>
        doubleTapOf(accelerator)
          ? doubleTaps.unregister(accelerator)
          : face.unregisterHotkey(accelerator),
      onPress: (itemId) => void pressed(itemId),
      // macOS asks for Input Monitoring only as the person gives an item a
      // double tap; never in the tests' hidden mode.
      prepare: (accelerator) =>
        !doubleTapOf(accelerator) || deps.hidden || doubleTaps.ask()
          ? null
          : `${DOUBLE_TAP_REFUSED}. Allow it in System Settings, then try again.`,
    }),
    on: () => on,
    nameOf: (itemId) => nameOf(itemId),
    keywordOwner: snippetOwner,
    off: (itemId) => pins.isOff(itemId),
  });
  // Whether one of the folders everyone has is there. Only the folder
  // itself is looked at, never what is in it, and only once something
  // typed matches its name, so nothing is read at start.
  const folderExists =
    deps.folderExists ??
    ((where: string) => {
      try {
        return (
          statSync(where, { throwIfNoEntry: false })?.isDirectory() ?? false
        );
      } catch {
        return false;
      }
    });
  // What was seen of each a moment ago, so typing doesn't look again at
  // every key.
  const foldersSeen = new Map<string, { at: number; there: boolean }>();
  const folderListed = (where: string) => {
    const now = Date.now();
    const seen = foldersSeen.get(where);
    if (seen && now - seen.at < FOLDERS_SEEN_MS) return seen.there;
    const there = folderExists(where);
    foldersSeen.set(where, { at: now, there });
    return there;
  };
  const nameOf = (itemId: string) =>
    nameOfItem(itemId, {
      apps: appSearch,
      quicklinks,
      scripts,
      translate,
      windows,
      catalog: deps.catalog,
      settingOptions: settingsOptions,
    });
  // Just Now: a screenshot or download made in the last two minutes, asked
  // of Spotlight as the panel shows, only while it is turned on.
  let recentDirs: Promise<string[]> | null = null;
  const recent = new RecentFiles({
    on: () => store.getSettings().justNow,
    ignore: () => ignoreFile.keeps(),
    dirs: () =>
      (recentDirs ??= readScreenshotsFolder().then((said) => [
        path.join(deps.home, 'Downloads'),
        screenshotsFolder(said, deps.home),
      ])),
  });
  // The first-run walkthrough. A thing tried is said to the panel at once,
  // which may still be showing it.
  const walkthrough = new WalkthroughFeature({
    store,
    hidden: deps.hidden,
    accessibility: () => (face.trusted(false) ? 'granted' : 'denied'),
    changed: (view) => {
      if (face.visible()) sendContext({ walkthrough: view });
    },
  });
  // The colour schemes. A face draws by the list it is told, so a change
  // made in Settings shows in the panel at once.
  const schemes = new Schemes({
    store,
    listed: () => (shown ?? store).schemes(),
    changed: (view) => publish('launcher:schemes', view),
  });
  // The first-run hints at the end of the empty launcher.
  const hints = new Hints({
    store,
    useFinder: () => {
      store.setSettings({ useFinderSelection: true });
      // macOS asks now, with the launcher there to say why.
      void askForFinder();
    },
  });

  /** An item's name for Pins: undefined for an app before the apps are
   *  read, as it can't be told yet whether it is still there. */
  const pinName = (itemId: string) =>
    itemId.startsWith('app:') && (apps?.list().length ?? 0) === 0
      ? undefined
      : nameOf(itemId);
  // Says what ⌘Z would undo each time that changes; made once the parts it
  // asks are (below), and poked by them meanwhile only once it is.
  let undoWatch: UndoWatch | null = null;
  // What is pinned to the top, and what is never listed.
  const pins: Pins = new Pins({
    store,
    nameOf: pinName,
    actionName: (key) => {
      const [toolId, choice] = key.split(':');
      const name = deps.catalog.names.get(toolId);
      if (!name) return null;
      if (choice === undefined) return name;
      return (
        launches.get(toolId)?.choices?.find(({ id }) => id === choice)?.title ??
        null
      );
    },
    heldRow: (itemId) => {
      const row = holding.lookup(itemId);
      return row && { row, kinds: holding.kinds() };
    },
    // What was hidden or disabled lets go of its hotkey, and takes it
    // again when it is back.
    changed: () => bindings.sync(),
    undoChanged: () => undoWatch?.poke(),
  });
  // Quick conversions, shown under the panel's search field: at most four
  // times a second, and only while it shows.
  const pushJobs = () => {
    if (!on || !face.visible()) return;
    face.publish(LAUNCHER_IPC.jobs, quickRuns.list());
    face.publish(LAUNCHER_IPC.finished, quickRuns.finished());
  };
  const jobsThrottle = new Throttle(pushJobs, JOBS_MS);
  const runNotes = new RunNotes({
    wanted: () => store.getSettings().notifyRuns,
    make: (options) => deps.notifier.make(options),
    open: () => fx.add({ kind: 'show' }),
    reveal: (madeFiles) => fx.add({ kind: 'reveal', paths: madeFiles }),
    copy: (madeFiles) =>
      void fx
        .now({ kind: 'copy', files: madeFiles })
        .catch((error) =>
          notify(null, error instanceof Error ? error.message : String(error)),
        ),
    log: (message, error) => console.warn(message, error),
  });
  const quickRuns: QuickRuns = new QuickRuns({
    queue: deps.tools,
    chains: recipeRuns,
    ready: (toolId) => ready.has(toolId),
    launchOf: (toolId) => launches.get(toolId),
    remembered: (toolId) => deps.toolSettings?.get(toolId),
    ran: (toolId, values) => deps.toolSettings?.note(toolId, values),
    mac: launchMac,
    visible: () => face.visible(),
    changed: () => {
      jobsThrottle.call();
      face.runsChanged();
      // A run ending, or put away, may change what ⌘Z would undo.
      undoWatch?.poke();
    },
    notify: (note) => runNotes.ended(note),
    titleOf: (toolId) => deps.catalog.names.get(toolId),
    told: (event) => deps.onRun?.(event),
    deliver: (then, files) => {
      const paths = [...files];
      if (then.includes('reveal')) fx.add({ kind: 'reveal', paths });
      if (then.includes('copy')) fx.add({ kind: 'copy', files: paths });
      if (then.includes('tray')) {
        edgeTray
          .add(paths)
          .catch((error) =>
            console.error('[launcher] Results weren’t put in the tray:', error),
          );
      }
    },
    // What a run made is looked at as it ends, and again on Undo, which
    // moves it to the Trash.
    look: async (file) => {
      const info = await lstat(file).catch(() => null);
      return info
        ? {
            size: info.size,
            mtimeMs: info.mtimeMs,
            ino: info.ino,
            file: info.isFile(),
          }
        : null;
    },
    // What is where a run's file was saved, as the launcher lists its
    // runs: one whose files are all gone, or replaced by others of the same
    // name, isn't offered. Only a path that names nothing (nothing there,
    // or a file where a folder on the way was) counts as gone; any other
    // trouble looking leaves the file counted as there.
    there: (file) => {
      try {
        const info = lstatSync(file, { throwIfNoEntry: false });
        return info
          ? {
              size: info.size,
              mtimeMs: info.mtimeMs,
              ino: info.ino,
              file: info.isFile(),
            }
          : false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ENOTDIR';
      }
    },
    trash: deps.trash,
    // A folder a run made, once Undo has taken its files: only a real
    // folder, not a link to one, holding nothing but Finder's own file.
    emptyFolder: async (dir) => {
      const info = await lstat(dir).catch(() => null);
      if (!info?.isDirectory()) return false;
      const names = await readdir(dir).catch(() => null);
      return names !== null && names.every((name) => name === '.DS_Store');
    },
    // A folder a run owned whole: only a real folder, not a link to one.
    realFolder: async (dir) =>
      (await lstat(dir).catch(() => null))?.isDirectory() ?? false,
    // What a run made was undone: History says so of it.
    undone: (jobs) => {
      if (deps.sessions.noteUndone(jobs)) deps.sessionsChanged();
    },
    // The conversion goes on, whether or not it can be listed.
    record: (run) =>
      void recordQuickRun(run, {
        sessions: deps.sessions,
        preview: deps.previewFile,
        aspectOf: (picture) => deps.images.aspectOf(picture),
        changed: deps.sessionsChanged,
      }).catch((error) =>
        console.error('[launcher] History missed a run:', error),
      ),
  });
  // What ⌘Z with nothing typed takes back, in order, asked the same way
  // by undo, which does it, and undoNext, which only says it.
  const undoSteps = launcherUndoSteps({
    visible: () => face.visible(),
    pins,
    quickAdd: quickAddView,
    runs: quickRuns,
  });
  undoWatch = new UndoWatch({
    next: () => undoNext(undoSteps),
    tell: (next) => publish('launcher:undo-next', next),
    log: (message, error) => console.error(message, error),
  });
  // Something added or taken back by Quick Add, from anywhere.
  deps.quickAdd?.watch(() => undoWatch?.poke());
  // The recipes kept, as items and as rows for files held: read again
  // whenever the store says they changed.
  const recipeRows: RecipeRows = new RecipeRows({
    store: recipes,
    tools: deps.recipeTools ?? (() => undefined),
    learnt: () => ({ ...store.learnt(), aliases: bindings.aliases() }),
    pins: () => pins.state(),
    held: () =>
      holding.state()?.what === 'files'
        ? { paths: holding.paths(), kinds: holding.kinds() }
        : { paths: [], kinds: [] },
    // Asked only as a recipe runs with nothing held, and only where the
    // person lets Offlane use it.
    finderSelection: async () => {
      if (!store.getSettings().useFinderSelection) return null;
      const selected = await selectFinder(deps.native)().catch(() => null);
      return Array.isArray(selected) ? selected : null;
    },
    choose: () => face.choose('files'),
    kindsOf: (paths) => lookedKinds(paths),
    views,
    start: (recipe, start) => quickRuns.startRecipe(recipe, start),
    spent: () => {
      holding.used();
      holding.release();
      finder.drop();
    },
    recordUse: (itemId) => store.recordUse(itemId, '', 1),
    forget: (itemId) => store.forget(itemId),
  });
  // Projects: opened and closed as Restore Shelved Session opens apps and
  // puts windows back; only the apps a project started are put away. In
  // the tests' hidden mode no app is ever started, opened or quit.
  const projectOpener = new ProjectOpener({
    native: () => (deps.hidden ? null : deps.native()),
    openApp: async (where) => {
      if (deps.hidden) throw new Error('That can’t be done on this Mac');
      await fx.now({ kind: 'open', path: where });
    },
    openFile: async (where, app) => {
      if (deps.hidden) throw new Error('That can’t be done on this Mac');
      await fx.now({ kind: 'open', path: where, ...(app && { app }) });
    },
    openUrl: async (url, browser) => {
      if (deps.hidden) throw new Error('That can’t be done on this Mac');
      await fx.now({ kind: 'open', url, ...(browser && { app: browser }) });
    },
    // As ⌘Q does: an app with unsaved changes asks. Never by force.
    quitApp: (pid) => {
      if (!deps.hidden) deps.native()?.quitApp?.(pid, false);
    },
    pathOf: (bundleId) =>
      apps?.list().find((app) => app.bundleId === bundleId)?.path ?? null,
    store: projects,
    finder: new FileFinder({ native: deps.native }),
    tell: (title, body) => notify(title, body),
    changed: () => face.syncMenuBar(),
  });
  const projectRows: ProjectRows = new ProjectRows({
    store: projects,
    opener: projectOpener,
    views,
    open: (target) =>
      fx.add(
        { kind: 'hide' },
        'url' in target
          ? { kind: 'open', url: target.url }
          : {
              kind: 'open',
              path: target.path,
              ...(target.app && { app: target.app }),
            },
      ),
    pathOf: (bundleId) =>
      apps?.list().find((app) => app.bundleId === bundleId)?.path ?? null,
    hidePanel,
    tell: (title, body) => notify(title, body),
    workLists: () =>
      (shown?.workLists() ?? store.workSessions().lists).map(
        ({ name }) => name,
      ),
    learnt: () => ({ ...store.learnt(), aliases: bindings.aliases() }),
    pins: () => pins.state(),
    forget: (itemId) => {
      bindings.remove(itemId);
      pins.remove(itemId);
      store.forget(itemId);
    },
    // Save as Project reads what is open; never in the tests' hidden mode.
    saver: new ProjectSaver({
      native: () => (deps.hidden ? null : deps.native()),
      trusted: () => face.trusted(false),
      store: projects,
      views,
      run: runOsascript,
      nameOf: (bundleId) =>
        apps?.list().find((app) => app.bundleId === bundleId)?.name ?? null,
      ownBundleId: brand.appBundleId,
    }),
  });
  projects.onChange(() => {
    void projectRows.refresh().then(() => face.syncMenuBar());
  });
  // Recipes in Finder's right-click menu, as Quick Actions in the
  // person's ~/Library/Services, read again by macOS after each change.
  const finderActions = deps.hidden
    ? null
    : new FinderActions({
        dir: path.join(deps.home, 'Library', 'Services'),
        refresh: () =>
          new Promise<void>((resolve) =>
            execFile(
              '/System/Library/CoreServices/pbs',
              ['-update'],
              { timeout: 10_000 },
              () => resolve(),
            ),
          ),
      });
  recipes.onChange(({ erased }) => {
    void recipeRows.refresh();
    // A rule whose recipe was deleted turns off. With them all erased, the
    // rules went too.
    if (!erased) {
      recipes
        .list()
        .then((kept) =>
          folderRules.recipesKept(new Set(kept.map(({ id }) => id))),
        )
        .catch((error) =>
          console.error('[launcher] The folder rules didn’t follow:', error),
        );
    }
    // A recipe deleted leaves Finder's menu, and one renamed is shown by
    // its new name; with them all erased (a reset) none is left. Otherwise
    // only once every recipe was read: one that couldn't be may be back.
    if (finderActions) {
      void (erased ? Promise.resolve([]) : recipes.list())
        .then((kept) => finderActions.sync(kept))
        .catch((error) =>
          console.error('[launcher] Finder’s menu didn’t follow:', error),
        );
    }
  });
  const actionDeps: ActionDeps = {
    fx,
    numbers: () =>
      numberStyle(store.getSettings().decimalSeparator, deps.locale()),
    visible: () => face.visible(),
    catalog: deps.catalog,
    version: deps.version,
    trash: deps.trash,
    trashSaved: (file) => deps.savedFiles.moveOne(file, deps.trash),
    externalTools: deps.externalTools,
    manager: deps.manager,
    getSaveFolder: deps.getSaveFolder,
    ...(folderCommands && { folderCommands }),
    ...(deps.cleared && { cleared: deps.cleared }),
    accounts: () => deps.accounts?.() ?? false,
    store,
    apps: appSearch,
    sessions: deps.sessions,
    files,
    outputs,
    copiedLink,
    finder,
    held: holding,
    chooseFiles,
    views,
    quicklinks,
    system,
    windows,
    colours: colourSampler,
    screenText,
    captureCommands,
    recordCommands,
    searchRecordings,
    qrCodes,
    readAloud,
    bindings,
    timers,
    quickRuns,
    clipboard: clipboardView,
    contents,
    pad: padRows,
    inOrder,
    reshape,
    recipes: recipeRows,
    projects: projectRows,
    pastePlain: () =>
      pastePlain({
        has: (format) => deps.pasteboard.has(format),
        readText: () => deps.pasteboard.readText(),
        pasteReady: () => face.pasteReady(),
        paste: (content) => fx.now({ kind: 'paste', content }),
        writeText: async (text) => {
          await fx.now({ kind: 'copy', text });
        },
        ownCopy: (text) => {
          const hash = history.mac('text', text);
          if (hash) watcher.ownCopy(hash, 'text');
        },
        hidePanel,
        tell: (title, body) => notify(title, body),
      }),
    snippets,
    backups,
    scripts,
    translate,
    quickAdd: quickAddView,
    agenda: agendaAndToday(agendaRows, todayRows),
    today: todayRows,
    characters,
    screenshots,
    appControl,
    appRemover,
    settingOptions: settingsOptions,
    // Looked at again as it runs: it may have gone since it was listed.
    commonFolders: {
      pathOf: (folder) => {
        const where = folder.where(deps.home);
        return folderExists(where) ? where : null;
      },
    },
    // System Settings is asked to quit before an option opens, never ended.
    quitApp: (pid) => deps.native()?.quitApp?.(pid, false) ?? false,
    displays,
    menuSearch,
    idleCloser,
    workSessions,
    shelf,
    edgeTray,
    sound,
    windowList,
    travel,
    phrases,
    processes: processLists,
    dismissal,
    wipeLock,
    permissionCheck,
    displayBrightness,
    ready,
    launches,
    optionsOf,
    missingToolkit: missingToolkitOf,
    cantRun: cantRunOf,
    pins,
    hints,
    walkthrough,
    recent,
    actionHotkey: (itemId) => actionHotkeys.press(itemId),
    // The app in front, which a tool opened now goes back to; the panel
    // never makes Offlane the active app, so it is still that one.
    cameFrom: () =>
      handBackName(deps.native()?.frontmostApp(), brand.appBundleId),
    pageToApp: deps.pageToApp,
  };

  // What is learnt of files an action's hotkey is pressed on.
  const hotkeyFacts = new Facts({
    ffmpeg: deps.ffmpegTools ?? (() => null),
    pdf: deps.readPdf,
    raw: deps.rawReader,
  });
  /** The files' sizes, added up; one that can't be read counts nothing. */
  const sizeOf = async (paths: readonly string[]) =>
    (
      await Promise.all(
        paths.map((file) =>
          stat(file).then(
            (info) => info.size,
            () => 0,
          ),
        ),
      )
    ).reduce((sum, size) => sum + size, 0);
  // Hotkeys on actions: run on Finder's selection, with no panel.
  const actionHotkeys = new ActionHotkeys({
    finderOn: () => store.getSettings().useFinderSelection,
    selected: async () => {
      const found = await finderSelection().catch(() => null);
      return Array.isArray(found) ? found : [];
    },
    kindsOf: lookedKinds,
    learn: (given) => {
      const signal = AbortSignal.timeout(LEARN_MS);
      return Promise.all(
        given.map((file, at) =>
          at < LOOKED_AT ? hotkeyFacts.of(file, signal) : undefined,
        ),
      ).finally(() => hotkeyFacts.clear());
    },
    rows: rowDeps,
    sizeOf,
    start: (start, then) => quickRuns.start(start, then),
    running: (id) => quickRuns.running(id),
    recordKind: (kind, toolId, choice) => {
      store.recordKind(kind, toolId, choice);
      walkthrough.tried('tool');
    },
    openTool: async (toolId, paths, kinds) => {
      const tool = toolsFor(
        kinds,
        paths.map((file) => path.basename(file)),
      ).find(({ id }) => id === toolId);
      return tool && paths.length > 0
        ? openFilesInTool(tool, paths, actionDeps, kinds)
        : openInMainWindow(`/${toolId}`, actionDeps);
    },
    ask: async (paths, kinds) => {
      await fx.now({ kind: 'show' });
      holding.hold(paths, 'finder', { kinds });
      return { kind: 'done', hide: false };
    },
    pill: (runId) => face.followRun(runId),
  });

  /** Says something when the panel isn't there to; clicked, shows `file`. If
   *  macOS won't show it, the panel says it when next opened. */
  const notify = (title: string | null, body: string, file?: string) =>
    deps.notifier.show(
      { title: title ?? brand.productName, body, ...(file && { file }) },
      () => {
        unsaid = title ?? body;
      },
    );

  /** A note for the panel: now, if it shows, or when it next does. */
  const say = (note: string) => {
    if (face.visible()) sendContext({ note });
    else unsaid = note;
  };

  /** What was searched lately, the newest first: memory only, and gone
   *  when the launcher is turned off or reset. */
  let pastSearches: string[] = [];

  /** Items whose hotkey was pressed, and which are still at it. */
  const running = new Set<string>();
  /** An item's hotkey was pressed. What it has to show, if anything, is the
   *  panel's; what went wrong, a notification's. */
  const pressed = async (
    itemId: string,
    run: () => Promise<RunResult> = () => runHotkey(itemId, actionDeps),
  ) => {
    if (running.has(itemId)) return;
    running.add(itemId);
    try {
      const { value: result, effects } = await fx.collect(run);
      if (result.kind === 'push') {
        const { viewId, view } = result;
        if (on) {
          effects.push({ kind: 'pushView', viewId, view });
          counts.pressed(itemId, result);
        }
      } else if (result.refused) notify(result.refused, OPEN_SETTINGS_HINT);
      // A note for the panel to show before hiding: with a hotkey there is
      // none to show it in, so the panel, if open, goes as it did.
      else if (result.thenHide) effects.push({ kind: 'hide' });
      await deps.carryOut(effects);
    } catch (error) {
      console.error(`[launcher] hotkey of ${itemId} failed:`, error);
      notify(
        bindings.nameOf(itemId),
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      running.delete(itemId);
    }
  };

  // Files dropped or pasted on the main window's Home or History: the
  // rows the launcher would offer for them, to open a tool with.
  const windowFacts = new Facts({
    ffmpeg: deps.ffmpegTools ?? (() => null),
    pdf: deps.readPdf,
    raw: deps.rawReader,
  });

  /** The app list: the cached one at once, scanned again in the
   *  background, and again whenever an app folder changes. */
  const startApps = () => {
    const index = new AppIndex(appsFile, {
      roots,
      scan:
        deps.finders?.apps ??
        ((scanRoots) =>
          scanApps(scanRoots, {
            extraApps: DEFAULT_EXTRA_APPS,
            excludeBundleIds: [brand.appBundleId],
          })),
    });
    face.afterFirstPaint(() => {
      void index.refresh();
      void usage.refresh();
      index.watch();
    });
    return index;
  };

  /** Has the screen take the panel's hotkey; whether it was given. A screen
   *  that couldn't be asked gave nothing. */
  const holdHotkey = async (accelerator: string): Promise<boolean> => {
    try {
      return await face.holdHotkey(accelerator);
    } catch (error) {
      console.error('[launcher] the hotkey couldn’t be asked for:', error);
      return false;
    }
  };

  /** Forgets what was found for the show before, so an old id can't be
   *  run: its page has cleared itself, or its place is no longer kept. */
  const forgetShow = () => {
    appSearch.clear();
    files.clear();
    outputs.clear();
    views.clear();
    clipboardView.clear();
    reshape.clear();
    contents.clear();
    snippets.clear();
    padRows.clear();
    scripts.clear();
    translate.clear();
    quickAddView?.clear();
    agendaRows?.clear();
    todayRows?.clear();
    characters.clear();
    screenshots.clear();
    menuSearch.clear();
    searchRecordings.clear();
    windowList.clear();
    travel.clear();
    phrases.clear();
    clearProcessLists();
  };
  // What only a typed query uses, made ready as the launcher turns on, so
  // the first letter typed isn't the one that pays for it: the Mac's
  // command phrases, each card on a turn of its own, then the matcher every
  // source ranks with, then the first keys' search itself, rehearsed in
  // its parts that only rank: what they find is dropped, nothing is handed
  // out, and nothing is read from the disk or the Mac. Once for as long as
  // the core runs, as what is made ready stays so.
  let typingReady: Promise<void> | null = null;
  const warmTyping = () =>
    (typingReady ??= (async () => {
      await phrases.warm();
      await nextTurn();
      warmMatcher();
      await nextTurn();
      const learnt = () => ({
        ...store.learnt(),
        aliases: bindings.aliases(),
        now: Date.now(),
      });
      for (let round = 0; round < 2; round++) {
        for (const text of ['s', 'sa']) {
          parseScope(text, {
            clipboard: store.getSettings().clipboardHistory.enabled,
          });
          appSearch.warm(text);
          searchCommonFolders(text, {
            home: deps.home,
            learnt: learnt(),
            ...pins.state(),
            // Every folder taken as there, so none is looked for.
            exists: () => true,
          });
          settingsOptions.search(text, learnt());
          readTravel(text);
        }
      }
    })().catch((error) =>
      console.error('[launcher] Typing couldn’t be made ready:', error),
    ));
  // Whether the panel keeps its place while hidden, and for how long.
  const place = new Place({
    after: () => store.getSettings().returnAfter,
    forget: forgetShow,
  });

  const turnOn = () => {
    if (deps.hidden || on) return;
    on = true;
    face.turnOn();
    // Nothing was told while it was off: what ⌘Z would undo is, afresh.
    undoWatch?.reset();
    undoWatch?.poke();
    void holdHotkey(store.getSettings().hotkey);
    bindings.sync();
    apps = startApps();
    face.syncMenuBar();
    pictureQueue.start();
    displays.start();
    idleCloser.start();
    workSessions.start();
    sound.start();
    speakToType.sync();
    gauges.sync();
    activity.sync();
    void syncClipboard();
    syncScreenshots().catch((error) =>
      console.error('[launcher] Screenshots couldn’t be looked for:', error),
    );
    syncFileIndex().catch((error) =>
      console.error('[launcher] The file index couldn’t be started:', error),
    );
    snippets
      .start()
      .catch((error) =>
        console.error('[launcher] Snippets couldn’t be read:', error),
      );
    // The recipes and projects kept are found from the first search,
    // however Offlane was started: `warm` runs only for a start at login.
    void recipeRows.refresh();
    void projectRows.refresh();
    settingsOptions.start();
    void pad.start();
    finderWarmUp.start();
    void warmTyping();
    copyClock.start();
    folderScripts
      .adopt()
      .catch((error) =>
        console.error('[launcher] The scripts folder couldn’t be read:', error),
      );
  };

  const turnOff = () => {
    apps?.close();
    apps = null;
    files.clear();
    outputs.clear();
    copiedLink.clear();
    finder.clear();
    finderWarmUp.stop();
    copiedFiles.stop();
    copyClock.stop();
    intake.stop();
    holding.release();
    pastSearches = [];
    // What ended lately, and what it made, isn't offered once it is off.
    quickRuns.forget();
    views.clear();
    system.clear();
    windows.forget();
    windowList.forget();
    clipboardView.clear();
    reshape.clear();
    contents.clear();
    snippets.stop();
    padRows.clear();
    pad.stop();
    recipes.stop();
    scripts.stop();
    translate.stop();
    quickAddView?.clear();
    agendaRows?.clear();
    todayRows?.clear();
    travel.clear();
    phrases.clear();
    screenText.stop();
    qrCodes.stop();
    readAloud.interrupt();
    clearProcessLists();
    screenshots.clear();
    // No place is kept for a panel that is gone, and the keyboard is put
    // back as it was.
    place.drop();
    inputSwitch.hid();
    // The displays aren't put back while it is off.
    displays.stop();
    // Nor are idle apps quit, nor apps kept away for a work session, nor
    // is a shelf being restored waited on.
    idleCloser.stop();
    workSessions.stop();
    shelf.stop();
    // Nor are sound devices watched, and the microphones are put back, as
    // no menu bar sign would say they are muted.
    sound.stop();
    void sound.release();
    // Its panel, hotkey and pill go for good, not just hidden.
    face.turnOff();
    // No panel shows from here on, so no time in view is counted.
    counts.hidden();
    on = false;
    undoWatch?.reset();
    // Nor is the key listened for, and nothing is heard.
    speakToType.sync();
    bindings.sync();
    face.syncMenuBar();
    // The gauges leave the menu bar, and nothing is read for alerts.
    gauges.sync();
    // Nothing is read for the Activity Board, and its history goes.
    activity.sync();
    pictureQueue.stop();
    void syncClipboard();
    syncScreenshots().catch((error) =>
      console.error('[launcher] Screenshots couldn’t be let go of:', error),
    );
    syncFileIndex().catch((error) =>
      console.error('[launcher] The file index couldn’t be stopped:', error),
    );
  };

  /** What can't be read, if anything, and what resetting it deletes: the
   *  whole database, or only the copies in it that can't be decrypted. */
  const databaseProblem = (): LauncherSettingsState['databaseProblem'] => {
    const whole = database.state();
    if (whole.state === 'failed') {
      return { message: whole.message, resets: 'all' };
    }
    const copies = history.state();
    return copies.state === 'failed'
      ? { message: copies.message, resets: 'clipboard' }
      : undefined;
  };

  const settingsState = (
    rejected?: string,
    confirmDelete = 0,
  ): LauncherSettingsState => {
    const problem = databaseProblem();
    return {
      ...store.getSettings(),
      hotkeyOk: face.hotkey()?.ok ?? true,
      openAtLogin: face.openAtLogin(),
      bindings: bindings.rows(),
      pins: pins.rows(),
      permissions: permissions.list(),
      scripts: {
        ...scripts.status(),
        ...(folderScripts.offered() && { moveOffered: true }),
      },
      screenshots: captures.counts(),
      fileIndexStatus: fileIndex.status(),
      noMatchChoices: noMatchChoices(
        [...fallbackItems, ...scripts.fallbacks()],
        store.getSettings().noMatchRows,
      ),
      inputSources: inputSwitch.list(),
      bluetoothAsleep: bluetoothSleep.status(),
      gaugesAvailable: gauges.available(),
      lastWindowQuits: lastWindow.status(),
      notificationDismissal: dismissal.status(),
      displayBrightness: displayBrightness.status(),
      speakToTypeStatus: speakToType.status(),
      ...(rejected && { rejected }),
      ...(confirmDelete > 0 && { confirmDelete }),
      ...(problem && { databaseProblem: problem }),
    };
  };

  /** Takes `hotkey` as the panel's, if it can be had; the hotkey refused,
   *  if not. */
  const changeHotkey = async (hotkey: string): Promise<string | undefined> => {
    if (hotkey === store.getSettings().hotkey) return undefined;
    // Speak to Type's key, chosen, is never the launcher's as well.
    const { speakToType: speaking, speakToTypeKey } = store.getSettings();
    if (speaking && speakToTypeKey === hotkey) return hotkey;
    // While the launcher is on, a new hotkey is tried at once; one that
    // can't be had is refused, and the one before is held again.
    if (bindings.hotkeyTaken(hotkey)) return hotkey;
    const held = face.hotkey();
    if (on && held) {
      if (await holdHotkey(hotkey)) store.setSettings({ hotkey });
      else {
        await holdHotkey(held.accelerator);
        return hotkey;
      }
    } else store.setSettings({ hotkey });
    return undefined;
  };

  const set = async (patch: unknown): Promise<LauncherSettingsState> => {
    const {
      enabled,
      hotkey,
      useFinderSelection,
      showInMenuBar,
      showOn,
      notifyRuns,
      clipboardHistory: clip,
      returnOnFile,
      saveResults,
      confirmSeconds,
      justNow,
      screenshotFinder,
      fileIndex: indexOn,
      moveKeys,
      decimalSeparator,
      returnAfter,
      escapeKey,
      interfaceSize,
      slimStart,
      matchStrictness,
      faviconSource,
      noMatchRows,
      inputSource,
      bluetoothOffAsleep,
      windowGap,
      screenEdgeGap,
      gridColumns,
      gridRows,
      installFromDiskImages,
      menuBarGauges,
      systemAlerts: alertsChange,
      closeLastWindowQuits,
      dismissNotifications,
      activityHistory,
      externalBrightness,
      speakToType: speaking,
      speakToTypeKey,
      speakToTypeMicrophone,
      speakToTypeEngine,
      speakToTypeVocabulary,
      speakToTypeHistory,
      speakToTypeSounds,
      ...rest
    } = checkPatch(patch);
    // Refused before anything is changed: an input source this Mac hasn't
    // turned on, or can't switch to, would never be switched to.
    if (typeof inputSource === 'string' && !inputSwitch.has(inputSource)) {
      throw new Error('That input source isn’t turned on in System Settings');
    }
    // Nor is Speak to Type's key ever the launcher's.
    if (
      typeof speakToTypeKey === 'string' &&
      speakToTypeKey === (hotkey ?? store.getSettings().hotkey)
    ) {
      throw new Error('That key opens the launcher');
    }
    // Refused, with nothing changed, where this Mac can't switch Bluetooth;
    // macOS is asked for it now, the first time, and never before.
    const bluetoothChange =
      bluetoothOffAsleep !== undefined &&
      bluetoothOffAsleep !== store.getSettings().bluetoothOffAsleep;
    if (bluetoothChange && bluetoothOffAsleep) bluetoothSleep.turningOn();
    // A gauge this Mac can't show is refused, with nothing changed.
    if (menuBarGauges !== undefined) {
      const can = gauges.available();
      const missing = menuBarGauges.find((id) => !can.includes(id));
      if (missing) {
        throw new Error(
          `This Mac can’t show the ${GAUGE_NAMES[missing]} gauge`,
        );
      }
    }
    // The same where this Mac can't watch windows or read Notification
    // Center; Accessibility is asked for as either is turned on.
    const lastWindowChange =
      closeLastWindowQuits !== undefined &&
      closeLastWindowQuits !== store.getSettings().closeLastWindowQuits;
    if (lastWindowChange && closeLastWindowQuits) lastWindow.turningOn();
    const dismissChange =
      dismissNotifications !== undefined &&
      dismissNotifications !== store.getSettings().dismissNotifications;
    if (dismissChange && dismissNotifications) dismissal.turningOn();
    // And where it can't reach the displays.
    const brightnessChange =
      externalBrightness !== undefined &&
      externalBrightness !== store.getSettings().externalBrightness;
    if (brightnessChange && externalBrightness) displayBrightness.turningOn();
    if (inputSource !== undefined) {
      // The keyboard is put back before the choice changes, should the
      // panel be showing.
      inputSwitch.hid();
      store.setSettings({ inputSource });
    }
    if (bluetoothChange) {
      store.setSettings({ bluetoothOffAsleep });
      // Turned off: Bluetooth turned off here is never left so.
      if (!bluetoothOffAsleep) bluetoothSleep.turnedOffInSettings();
    }
    if (installFromDiskImages !== undefined) {
      store.setSettings({ installFromDiskImages });
      // Off, nothing is watched, and an offer shown no longer installs.
      diskImages.sync();
    }
    // The gauges and alerts change at once: a gauge turned off leaves the
    // menu bar, and with nothing shown or on, nothing is read.
    if (menuBarGauges !== undefined || alertsChange !== undefined) {
      if (menuBarGauges !== undefined) store.setSettings({ menuBarGauges });
      if (alertsChange !== undefined) {
        store.setSettings({
          systemAlerts: {
            ...store.getSettings().systemAlerts,
            ...alertsChange,
          },
        });
      }
      gauges.sync();
    }
    if (lastWindowChange) {
      store.setSettings({ closeLastWindowQuits });
      // Watching starts now, or every observer is let go of.
      lastWindow.sync();
    }
    if (dismissChange) store.setSettings({ dismissNotifications });
    // Off, the history is let go of at once, and nothing more is kept.
    if (activityHistory !== undefined) {
      store.setSettings({ activityHistory });
      activity.sync();
    }
    if (brightnessChange) {
      store.setSettings({ externalBrightness });
      // Off, nothing read is kept and nothing waiting is sent; either way
      // the menu gains or loses its displays.
      if (!externalBrightness) displayBrightness.forget();
      face.syncMenuBar();
    }
    // Each as asked: a face is told on its next show, and draws by it.
    if (escapeKey !== undefined) store.setSettings({ escapeKey });
    if (interfaceSize !== undefined) store.setSettings({ interfaceSize });
    if (slimStart !== undefined) store.setSettings({ slimStart });
    // The next search is ranked by it, here and in the page.
    if (matchStrictness !== undefined) store.setSettings({ matchStrictness });
    if (noMatchRows !== undefined) {
      store.setSettings({
        noMatchRows: { ...store.getSettings().noMatchRows, ...noMatchRows },
      });
    }
    if (
      returnAfter !== undefined &&
      returnAfter !== store.getSettings().returnAfter
    ) {
      store.setSettings({ returnAfter });
      // A place kept by the old time isn't kept by the new one.
      place.drop();
    }
    if (
      faviconSource !== undefined &&
      faviconSource !== store.getSettings().faviconSource
    ) {
      store.setSettings({ faviconSource });
      // Icons had from the source before are deleted, all of them: turned
      // off, none is left, and another source starts with none.
      await favicons.clear();
    }
    if (moveKeys !== undefined) {
      // The page asks for its state each time it shows, so the next show
      // moves by the new sets.
      store.setSettings({
        moveKeys: { ...store.getSettings().moveKeys, ...moveKeys },
      });
    }
    // The page is told how numbers are written on its next show.
    if (decimalSeparator !== undefined) store.setSettings({ decimalSeparator });
    if (justNow !== undefined) {
      store.setSettings({ justNow });
      // Where screenshots go is read again, should it have moved.
      recentDirs = null;
    }
    if (
      screenshotFinder !== undefined &&
      screenshotFinder !== store.getSettings().screenshotFinder
    ) {
      if (screenshotFinder) {
        store.setSettings({ screenshotFinder });
        // On, its database is opened before Settings hears back, so a
        // problem with it is said at once.
        await syncScreenshots();
      } else {
        // Off only once what it kept is gone: if that can't be deleted it
        // stays on, and Settings is told why.
        await forgetScreenshots();
        store.setSettings({ screenshotFinder });
      }
    }
    if (indexOn !== undefined && indexOn !== store.getSettings().fileIndex) {
      if (indexOn) {
        store.setSettings({ fileIndex: indexOn });
        // On, its database is opened before Settings hears back, so a
        // problem with it is said at once. Looking goes on after.
        await syncFileIndex(true);
      } else {
        await eraseFileIndex();
      }
    }
    // Each as asked: the next ↵, run and second ↵ follow them, and the
    // next window laid out.
    if (windowGap !== undefined) store.setSettings({ windowGap });
    if (screenEdgeGap !== undefined) store.setSettings({ screenEdgeGap });
    if (gridColumns !== undefined) store.setSettings({ gridColumns });
    if (gridRows !== undefined) store.setSettings({ gridRows });
    if (returnOnFile !== undefined) store.setSettings({ returnOnFile });
    if (saveResults !== undefined) store.setSettings({ saveResults });
    if (confirmSeconds !== undefined) {
      store.setSettings({ confirmSeconds });
      setConfirmTime(confirmSeconds * 1000);
    }
    const rejected =
      hotkey === undefined ? undefined : await changeHotkey(hotkey);
    if (speakToTypeKey !== undefined) store.setSettings({ speakToTypeKey });
    if (speakToTypeMicrophone !== undefined) {
      store.setSettings({ speakToTypeMicrophone });
    }
    if (speakToTypeEngine !== undefined)
      store.setSettings({ speakToTypeEngine });
    if (speakToTypeVocabulary !== undefined) {
      store.setSettings({ speakToTypeVocabulary });
    }
    if (speakToTypeSounds !== undefined)
      store.setSettings({ speakToTypeSounds });
    // Off, nothing more is kept, and all that was is deleted before this
    // answers.
    if (speakToTypeHistory !== undefined) {
      store.setSettings({ speakToTypeHistory });
      if (!speakToTypeHistory) await speakHistory.clear();
    }
    const speakingChange =
      speaking !== undefined && speaking !== store.getSettings().speakToType;
    if (speakingChange) store.setSettings({ speakToType: speaking });
    // Turned on: macOS asks for what it needs now, and only now.
    if (speakingChange && speaking) {
      speakToType
        .turningOn()
        .catch((error) =>
          console.error('[launcher] Speak to Type couldn’t ask:', error),
        );
    }
    // Off, nothing is heard and the key goes back; a new key, or a new
    // launcher hotkey, is listened for at once.
    speakToType.sync();
    if (enabled !== undefined && enabled !== store.getSettings().enabled) {
      store.setSettings({ enabled });
      if (enabled) turnOn();
      else turnOff();
    }
    if (
      useFinderSelection !== undefined &&
      useFinderSelection !== store.getSettings().useFinderSelection
    ) {
      store.setSettings({ useFinderSelection });
      // Turned on: macOS asks now, with Settings there to say why.
      if (useFinderSelection) {
        void askForFinder();
        hints.done('finder');
      }
    }
    if (showInMenuBar !== undefined) {
      store.setSettings({ showInMenuBar });
      face.syncMenuBar();
    }
    if (showOn !== undefined) store.setSettings({ showOn });
    if (notifyRuns !== undefined) store.setSettings({ notifyRuns });
    if (rest.openAtLogin !== undefined) face.setOpenAtLogin(rest.openAtLogin);
    let confirmDelete = 0;
    if (clip) {
      const { deleteSaved, ...change } = clip;
      const before = store.getSettings().clipboardHistory;
      if (change.persist === 'memory' && before.persist !== 'memory') {
        // In memory only from now on: stopped meanwhile, so that no copy
        // lands on disk after those there are deleted.
        await clipboardFeature.sync(false);
        try {
          confirmDelete = await clipboardFeature.forgetSaved(
            deleteSaved === true,
          );
          // Not said that they may go: it stays as it was, to be asked.
          if (confirmDelete > 0) delete change.persist;
          // The pictures written out for tools, or to be read, go with them.
          else {
            await removeOldImageFiles(clipboardImages, Date.now(), true);
            await clipPictures.removeFiles();
          }
        } catch (error) {
          await syncClipboard();
          throw error;
        }
      }
      store.setSettings({ clipboardHistory: { ...before, ...change } });
      // On, its database is opened before Settings hears back, so a
      // problem with it is said at once.
      await syncClipboard();
      expiry.sync();
    }
    return settingsState(rejected, confirmDelete);
  };

  /** Deletes every copy clipboard history kept, and the pictures written out
   *  for tools, and starts afresh if it is on. The rest of the database, and
   *  its key, stay. */
  const clearClipboard = async () => {
    await clipboardFeature.sync(false);
    try {
      await history.clear();
      await removeOldImageFiles(clipboardImages, Date.now(), true);
      await clipPictures.removeFiles();
    } finally {
      await syncClipboard();
    }
  };

  /** Deletes the whole database, its key too, with everything any feature
   *  kept in it, and starts clipboard history afresh if it is on: for a
   *  database that can't be read, and resetting the launcher. */
  const eraseDatabase = async () => {
    await clipboardFeature.sync(false);
    try {
      await database.erase();
      // What the launcher learnt of snippets and Pad pages that are gone.
      store.forgetWhere(
        (itemId) => snippetIdOf(itemId) !== null || padIdOf(itemId) !== null,
      );
      await removeOldImageFiles(clipboardImages, Date.now(), true);
      await clipPictures.removeFiles();
      // The captures listed went with the database: no thumbnail of one
      // is kept either, and its index stops until it is started afresh.
      screenshots.forget();
      await captures.stop();
      // The tray's file went with it.
      edgeTray.forgotten();
    } finally {
      await syncClipboard();
      await syncScreenshots();
    }
  };

  const reset = async () => {
    // Nothing held is kept through a reset, nor runs that ended, nor a
    // folder still being looked in.
    intake.stop();
    holding.release();
    quickRuns.forget();
    pastSearches = [];
    // The microphones are put back as they were before what says how
    // they were is forgotten.
    await sound.release();
    store.reset();
    // The person's schemes went with the rest: the launcher is drawn by
    // its own colours again.
    schemes.forgotten();
    // The displays' arrangement went too: they are watched no more.
    displays.sync();
    // So did the apps quit when idle: none is watched or quit.
    idleCloser.sync();
    // And any work session, with its job and its watch on apps.
    workSessions.settle();
    // And what sound kept: no device is watched or changed.
    sound.sync();
    // Speak to Type is off again: nothing is heard, and its key goes back.
    speakToType.sync();
    setConfirmTime(store.getSettings().confirmSeconds * 1000);
    // The settings are the defaults now, so they are put into effect.
    const { enabled, hotkey } = store.getSettings();
    bindings.sync();
    scheduler.arm();
    if (!deps.hidden) clipboardFeature.keepSweep();
    // The Mac is kept awake no longer: nothing asked for before is left.
    system.stop();
    // Bluetooth is left alone at sleep again, and is on if it was put off.
    bluetoothSleep.turnedOffInSettings();
    // Apps on disk images are offered no more.
    diskImages.sync();
    // No display is read or set, and nothing read of one is kept.
    displayBrightness.forget();
    // No gauge is shown, every alert is on again, and the public address
    // and the last connection test are forgotten.
    gauges.forget();
    gauges.sync();
    // The Activity Board's history starts again empty.
    activity.forget();
    activity.sync();
    // No app's windows are watched any more.
    lastWindow.sync();
    // Script commands are off again, and nothing of theirs is left running.
    scripts.stop();
    // Clipboard history is off again, and the database is deleted with all
    // that was kept in it.
    await eraseDatabase();
    // The file index is off again, and what it listed is deleted.
    await eraseFileIndex();
    // The automatic backups hold what was just forgotten: they go too, and
    // none is made any more.
    await backups.reset();
    if (!enabled) turnOff();
    else if (on) {
      if (face.hotkey()?.accelerator !== hotkey) void holdHotkey(hotkey);
    } else turnOn();
    face.syncMenuBar();
    place.drop();
    inputSwitch.hid();
    await favicons.clear();
    await rates.clear();
    await icons.clear();
    if (apps) await apps.rebuild();
    else await rm(appsFile, { force: true });
    if (face.openAtLogin() === 'on') face.setOpenAtLogin(false);
  };

  // Every short name and hotkey in one list, each changed through its owner.
  const keysAndNames = new KeysAndNames({
    store,
    quicklinks: () => (shown ?? store).quicklinks(),
    bindings,
    snippets,
    system: new SystemHotkeys(deps.systemShortcuts),
    nameOf: (itemId) => nameOf(itemId),
    off: (itemId) => pins.isOff(itemId),
    settingsKnown: () => settingsOptions.current(),
    launcherHotkeyOk: () => face.hotkey()?.ok ?? true,
    setLauncherHotkey: async (hotkey) =>
      (await changeHotkey(hotkey)) === undefined,
  });

  const settings: LauncherSettingsService = {
    get: () => store.getSettings(),
    keys: (from) => keysAndNames.page(from),
    setKeys: (change) => keysAndNames.set(change),
    state: () => settingsState(),
    set,
    resetLearning: () => store.clearLearning(),
    removeBinding: (itemId) => {
      bindings.remove(itemId);
      return settingsState();
    },
    removePin: (id) => {
      pins.remove(id);
      return settingsState();
    },
    addExcludedApp: async () => {
      const chosen = await chooseApp(await face.choose('app'));
      if (chosen) {
        const clip = store.getSettings().clipboardHistory;
        const others = clip.excludedApps.filter(
          ({ bundleId }) => bundleId !== chosen.bundleId,
        );
        if (others.length >= MAX_EXCLUDED) {
          throw new Error(`There can be ${MAX_EXCLUDED} apps at most`);
        }
        store.setSettings({
          clipboardHistory: { ...clip, excludedApps: [...others, chosen] },
        });
      }
      return settingsState();
    },
    removeExcludedApp: (bundleId) => {
      const clip = store.getSettings().clipboardHistory;
      store.setSettings({
        clipboardHistory: {
          ...clip,
          excludedApps: clip.excludedApps.filter(
            (one) => one.bundleId !== bundleId,
          ),
        },
      });
      return settingsState();
    },
    addLastWindowApp: async () => {
      const chosen = await chooseApp(await face.choose('app'));
      if (chosen) {
        const others = store
          .getSettings()
          .lastWindowKeep.filter(
            ({ bundleId }) => bundleId !== chosen.bundleId,
          );
        if (others.length >= MAX_EXCLUDED) {
          throw new Error(`There can be ${MAX_EXCLUDED} apps at most`);
        }
        store.setSettings({ lastWindowKeep: [...others, chosen] });
        // Left alone from now: it is no longer watched.
        lastWindow.sync();
      }
      return settingsState();
    },
    removeLastWindowApp: (bundleId) => {
      store.setSettings({
        lastWindowKeep: store
          .getSettings()
          .lastWindowKeep.filter((one) => one.bundleId !== bundleId),
      });
      lastWindow.sync();
      return settingsState();
    },
    requestPermission: (name) => fx.collect(() => permissions.request(name)),
    openScriptsFolder: () =>
      fx.collect(async () => {
        let folder = store.getSettings().scriptsFolder;
        if (!folder) {
          // Offlane's own, made now that it is asked for: only the person
          // may read it or change what is in it. The Offlane folder's,
          // while one is in use, which is made with it.
          const inFolder = folderScripts.inFolder();
          folder = inFolder ?? folderScripts.defaultFolder();
          // The Offlane folder's own folders are made with it, never here.
          await mkdir(folder, {
            recursive: inFolder === null,
            mode: 0o700,
          }).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error;
          });
          await useScriptsFolder(folder);
        }
        await fx.now({ kind: 'open', path: folder });
        return settingsState();
      }),
    chooseScriptsFolder: async () => {
      const chosen = await chooseOne('scripts-folder');
      if (chosen) await useScriptsFolder(chosen);
      return settingsState();
    },
    turnOffScripts: async () => {
      await useScriptsFolder(null);
      return settingsState();
    },
    moveScriptsToFolder: async () => {
      await folderScripts.moveOffered();
      return settingsState();
    },
    addIndexFolder: async () => {
      const chosen = await chooseOne('index-folder');
      const folders = store.getSettings().fileIndexFolders;
      const added = addIndexFolder(folders, chosen);
      if (added.length !== folders.length) {
        store.setSettings({ fileIndexFolders: added });
        // Looked through at once, while the index is on.
        fileIndex.foldersChanged();
      }
      return settingsState();
    },
    removeIndexFolder: (folder) => {
      const folders = store.getSettings().fileIndexFolders;
      const kept = folders.filter((one) => one !== folder);
      if (kept.length !== folders.length) {
        store.setSettings({ fileIndexFolders: kept });
        // What it listed there is forgotten at once.
        fileIndex.foldersChanged();
      }
      return settingsState();
    },
    lookAgainForFiles: async () => {
      await fileIndex.lookAgain();
      return settingsState();
    },
    deleteFileIndex: async () => {
      // As turning it off: the next Search in Files asks again.
      await eraseFileIndex();
      return settingsState();
    },
    resetDatabase: async () => {
      // Only what can't be read goes, and only while it can't be.
      const problem = databaseProblem();
      if (!problem) throw new Error('There is nothing to reset');
      if (problem.resets === 'clipboard') await clearClipboard();
      else await eraseDatabase();
      return settingsState();
    },
  };

  /** Turns on, if it is, and starts what is to be done at a time. */
  const start = () => {
    if (store.getSettings().enabled) turnOn();
    // What was pinned or hidden that is no longer there is let go of.
    pins.prune((itemId) => {
      const name = pinName(itemId);
      return name === undefined ? undefined : name !== null;
    });
    if (!deps.hidden) {
      scheduler.arm();
      clipboardFeature.keepSweep();
      backups
        .keepJob()
        .catch((error) =>
          console.error('[launcher] Backups couldn’t be scheduled:', error),
        );
      // Pictures written out for tools a day or more ago.
      void removeOldImageFiles(clipboardImages);
      // Any written out to be read when the launcher last ended.
      void clipPictures.removeFiles();
      // Its wait stands still while the Mac sleeps.
      // Files that arrived while the core was stopped are taken now.
      folderRules
        .start()
        .catch((error) => console.error('[rules] couldn’t start:', error));
      deps.onWake(() => {
        folderRules.lookAgain();
        scheduler.arm();
        expiry.woke();
        bluetoothSleep.woke();
      });
      deps.onAway?.(() => expiry.away());
      deps.onSleep?.(() => bluetoothSleep.sleeping());
      // Apps on disk images, offered as their images open.
      diskImages.sync();
      // Apps' windows, watched from the start if that is turned on.
      lastWindow.sync();
    }
  };

  /** A screen joined: what the first was told as the launcher turned on,
   *  this one is told now. */
  const screenJoined = () => {
    if (on) {
      face.turnOn();
      void holdHotkey(store.getSettings().hotkey);
      bindings.retake();
    }
    face.syncMenuBar();
  };

  /**
   * Main search for a checked request: apps matching what was typed (or,
   * for nothing typed, those used most), ranked as the page ranks its
   * tools; each is kept in the item cache. In the files view, files take
   * longer, and follow with `launcher:results`. Each part is timed by
   * `trace`. Its steps stop between sources (see turns.ts), so a search
   * that a later one took the place of ends there. What it does to files
   * (a files search begun, or the one under way ended) is done by
   * `lookForFiles`, at once or with the answer: a search that never
   * answers touches no files search, and what one finds always follows
   * the answer, as it did when nothing stopped. `owner` is the connection
   * that asked, if any, whose files search it begins.
   */
  function* mainSearch(
    { requestId, query, kinds }: SearchRequest,
    trace: SearchTrace,
    lookForFiles: (begin: () => void) => void,
    owner?: string,
  ): Steps<SearchResponse> {
    // For a tool picked first: its files only, those Offlane made lately
    // first, and no apps.
    if (kinds) {
      lookForFiles(() =>
        trace.time('files', () =>
          files.search({ requestId, query, kinds }, false, owner),
        ),
      );
      return {
        requestId,
        items: [],
        outputs: trace.time('outputs', () => outputs.search(query, kinds)),
      };
    }
    const { scope, text } = parseScope(query, {
      clipboard: store.getSettings().clipboardHistory.enabled,
    });
    const only = (one: typeof scope) => scope === null || scope === one;
    // Files are looked for only in the files view ("f "), where filters
    // narrow the search, and with nothing typed the files opened lately
    // are listed. Main search never looks for them: it ends a files search
    // under way, and says at once that there are none, so a launcher that
    // waits for files before offering the rows for what was typed offers
    // them with the first answer.
    const access = scope === 'files' ? fileAccess.view() : null;
    lookForFiles(() => {
      if (access) {
        // Until the person has said whether Offlane may list their files,
        // the view that asks is shown in place of the files view, and
        // nothing is looked for.
        files.cancel();
        publish(LAUNCHER_IPC.results, {
          requestId,
          source: 'file',
          items: [],
          done: true,
          access,
        } satisfies ResultsChunk);
      } else if (scope === 'files') {
        trace.time('files', () =>
          files.search({ requestId, query: text }, true, owner),
        );
      } else {
        files.cancel();
        publish(LAUNCHER_IPC.results, {
          requestId,
          source: 'file',
          items: [],
          done: true,
        } satisfies ResultsChunk);
      }
    });
    // Not those a run that ended lately made: its own row offers them.
    const madeFiles = query.trim()
      ? new Set<string>()
      : quickRuns.finishedFiles();
    yield;
    const found = trace.time('outputs', () =>
      scope === 'outputs'
        ? outputs.search(text)
        : query.trim()
          ? []
          : outputs
              .suggested()
              .filter(({ id }) => !madeFiles.has(id.slice('output:'.length))),
    );
    if (scope === 'clipboard') {
      return {
        requestId,
        items: [],
        clips: trace.time('clipboard', () => clipboardView.search(text)),
      };
    }
    if (!only('apps')) return { requestId, items: [], outputs: found };
    yield;
    const appsFound = yield* timedSteps(
      trace,
      'apps',
      appSearch.searchSteps({ requestId, query: text }),
    );
    // Snippets and scripts too, ranked as the rest; not under "a ". And
    // the Offlane Account command, while sign-in is on. Each is a source
    // of its own, with a stop before it.
    const sources: [string, () => ScoredItem[]][] =
      scope === null
        ? [
            ['snippets', () => snippets.search(text)],
            ['pad', () => padRows.search(text)],
            ['scripts', () => scripts.search(text)],
            ['translate', () => translate.search(text)],
            ['windows', () => windows.search(text)],
            ['travel', () => travel.search(text)],
            ['agenda', () => agendaRows?.search(text) ?? []],
            ['recipes', () => recipeRows.search(text)],
            ['projects', () => projectRows.search(text)],
            [
              'account',
              () =>
                accountRows(text, {
                  on: deps.accounts?.() ?? false,
                  learnt: { ...store.learnt(), aliases: bindings.aliases() },
                  pins: pins.state(),
                  now: Date.now(),
                }),
            ],
          ]
        : [];
    const more: ScoredItem[] = [];
    for (const [name, source] of sources) {
      yield;
      more.push(...trace.time(name, source));
    }
    yield;
    // The folders everyone has, by name, ranked among the rest; with
    // nothing typed, only those pinned, for the Pinned section.
    const folders =
      scope === null
        ? trace.time('folders', () =>
            searchCommonFolders(text, {
              home: deps.home,
              learnt: {
                ...store.learnt(),
                aliases: bindings.aliases(),
                now: Date.now(),
              },
              ...pins.state(),
              exists: folderListed,
            }),
          )
        : [];
    // The person's scripts that take whatever is typed, after the rest.
    const typed = scope === null && text.trim() ? scripts.fallbacks() : [];
    yield;
    // Options inside System Settings' panes, from memory, in a section of
    // their own after the rest.
    const settingRows =
      scope === null && text.trim()
        ? trace.time('settings', () =>
            settingsOptions
              .search(text, {
                ...store.learnt(),
                aliases: bindings.aliases(),
                now: Date.now(),
              })
              // Hidden from the launcher, an option is listed nowhere.
              .filter(({ id }) => !pins.isOff(id)),
          )
        : [];
    // With nothing typed, the options pinned that are held now, for the
    // Pinned section; never as suggestions. One not held yet, as while the
    // options are read at start, or gone with a macOS update, waits.
    const pinnedSettings: ScoredItem[] =
      scope === null && !text.trim()
        ? settingsOptions
            .pinned(pins.state().pinned)
            .map((item) => ({ item, score: 0 }))
        : [];
    // While the index looks through the person's files for the first
    // time, or as they asked, main search says so above the rest. Not in
    // the files view, which has its own line, nor in the other views.
    const preparing = scope === null ? fileIndex.preparing() : null;
    // Back in the main search: no list of processes is seen any more, so
    // none reads the Mac again.
    stopLiveLists();
    yield;
    // A phrase that names one of the Mac's commands: its rows, above the
    // rest. Only read, never run, as it is typed.
    const phrase =
      scope === null && text.trim()
        ? trace.time('phrase', () => phrases.search(text))
        : null;
    return {
      ...appsFound,
      // A folder listed by name isn't listed again by its path. While a
      // project is open, its rows come first.
      items: openProjectFirst(
        [
          ...withoutSameFolders(
            [...appsFound.items, ...more],
            folders.map(({ item }) => item),
            deps.home,
          ),
          ...folders,
          ...pinnedSettings,
        ].sort(byScore),
        projectRows.firstIds(),
      ),
      outputs: found,
      ...(typed.length > 0 && { fallbacks: typed }),
      ...(settingRows.length > 0 && { settings: settingRows }),
      ...(preparing && { preparing }),
      ...(phrase && { phrase }),
    };
  }

  /** How many searches have begun as the launcher asks them: each one's
   *  number, never used again. */
  let searchesBegun = 0;
  /** The number of the last search each connection began, while it is
   *  under way: one of that connection's that isn't it is no longer
   *  wanted. Another connection's searches are never touched. */
  const latestSearch = new Map<string, number>();

  /** Told each time the panel has hidden (see onHidden). */
  const hiddenListeners = new Set<() => void>();

  return {
    start,
    screenJoined,
    store,
    listFrom: (next, guard = null) => {
      shown = next;
      folderGuard = guard;
    },
    apps: () => apps,
    isOn: () => on,
    pad,
    recipes,
    recipeRuns,
    projects,
    projectOpener,
    folderRules,
    recordingWords,
    offlaneFolderChanged: () => {
      fileIndex.offlaneChanged();
      folderScripts
        .adopt()
        .catch((error) =>
          console.error(
            '[launcher] The scripts folder couldn’t be read:',
            error,
          ),
        );
    },
    finderActions,
    expansions,
    tidy,
    displays,
    layouts: windows,
    overlays: {
      show: (view, onPress) => face.showOverlay?.(view, onPress) ?? false,
      hide: (id) => face.hideOverlay?.(id),
    },
    windows: windowList,
    characterNames: {
      find: (name, limit) => characters.find(name, limit),
      used: (character) => characters.usedByName(character),
      pasteReady: () => face.pasteReady(),
      secureInput: () => deps.native()?.secureInput() ?? true,
      carryOut: (effect) => fx.now(effect),
    },
    permissions: () => permissions.list(),
    warm: async () => {
      if (!on) return;
      // The database is opened once for every feature using it: snippets
      // open it as they read, and clipboard history as it starts watching.
      await Promise.all([
        apps?.refresh(),
        snippets.start(),
        syncClipboard(),
        recipeRows.refresh(),
        projectRows.refresh(),
        // Started as it turned on; ready before the first show.
        warmTyping(),
      ]);
    },
    // Asked on every show: which hidden-until-enabled tools to list, what
    // use has taught the launcher, for ranking, and how to write numbers.
    state: (): LauncherState => {
      // The page has asked how things stand: it listens by now.
      holding.retell();
      const { frecency, affinity } = store.snapshot();
      const money = rates.current();
      const subtitles = folderCommands?.subtitles() ?? {};
      return {
        enabledExternal: enabledExternal(deps.externalTools),
        ready: [...ready],
        cantRun: Object.fromEntries(
          [...ready].flatMap((id) => {
            const why = cantRunOf(id);
            return why ? [[id, why]] : [];
          }),
        ),
        frecency,
        affinity,
        aliases: bindings.aliases(),
        quicklinks: quicklinks.summaries(),
        locale: deps.locale(),
        numbers: numberStyle(
          store.getSettings().decimalSeparator,
          deps.locale(),
        ),
        ...(money && { rates: money }),
        clipboardHistory: store.getSettings().clipboardHistory.enabled,
        ...(Object.keys(subtitles).length > 0 && {
          commandSubtitles: subtitles,
        }),
        pins: pins.state(),
        returnOnFile: store.getSettings().returnOnFile,
        confirmMs: confirmTime(),
        moveKeys: store.getSettings().moveKeys,
        escapeKey: store.getSettings().escapeKey,
        interfaceSize: store.getSettings().interfaceSize,
        slimStart: store.getSettings().slimStart,
        matchStrictness: store.getSettings().matchStrictness,
        noMatchRows: store.getSettings().noMatchRows,
        past: [...pastSearches],
        hints: hints.state(),
        walkthrough: walkthrough.state(),
        comboKey: deps.comboKey?.() ?? null,
        settingPanes: [...settingsOptions.panes()],
      };
    },
    shown: () => {
      // Whether it shows what it had: asked first, as what was found for a
      // place not kept is forgotten before anything new is found.
      const kept = place.shown();
      counts.shown();
      inputSwitch.shown();
      // The menus of the app in front, once Menu Search has been used:
      // ready by the time they are searched. Never waited for.
      menuSearch.shown();
      // Accessibility may have been allowed since: apps' windows are
      // watched from now, if that is turned on.
      lastWindow.sync();
      // A link deleted since leaves no icon of its site behind.
      void favicons
        .prune()
        .catch((error) =>
          console.warn('[launcher] Old site icons couldn’t be deleted:', error),
        );
      // Today's exchange rates, if those held are a day old: at most one
      // request a day. Never waited for: the next show has them.
      void rates
        .refresh()
        .catch((error) =>
          console.warn('[launcher] The exchange rates couldn’t be had:', error),
        );
      const front = deps.native()?.frontmostApp()?.name;
      if (front) sendContext({ frontApp: front });
      // Counted towards the hints' going.
      hints.opened();
      // Never waited for: a row that comes in time is said.
      void recent.look().then((item) => item && sendContext({ justNow: item }));
      outputs.refresh();
      scripts.refresh();
      scripts.shown();
      void copiedLink.look();
      // What was kept from a moment ago comes back, and wins over what is
      // selected in Finder now.
      holding.resume();
      if (holding.asksFinder()) void copiedFiles.look(finder.look());
      void copied.look();
      // One note a show: what a notification couldn't say first, and what
      // the Offlane folder needs at a later show.
      const note = unsaid ?? folderCommands?.lineOnShow() ?? null;
      if (note) sendContext({ note });
      unsaid = null;
      jobsThrottle.flush();
      // A hide or a run ⌘Z undoes only while the panel shows.
      undoWatch?.poke();
      return kept;
    },
    // The panel has hidden. What it was told as it showed is forgotten, and
    // nothing goes on running for it. What was found for it this show is
    // forgotten too, so an old id can't be run, unless Settings › Launcher
    // keeps its place a while: then that goes when the time is up (see
    // forgetShow).
    hidden: () => {
      counts.hidden();
      inputSwitch.hid();
      copiedLink.clear();
      copied.clear();
      finder.clear();
      copiedFiles.clear();
      recent.clear();
      edgeTray.hidden();
      permissionCheck?.hidden();
      // Waiting for Full Disk Access ends: the view asks again next time.
      fileAccess.hidden();
      // A folder being looked in is held with what was found so far.
      intake.hurry();
      // Kept a minute, but nothing handed out for it can be run meanwhile.
      holding.suspend();
      system.clear();
      if (place.hidden()) {
        // Its place is kept, but nothing is looked for, and no script runs
        // to keep a row fresh, while nobody sees it.
        files.cancel();
        contents.cancel();
        scripts.rest();
      }
      jobsThrottle.cancel();
      quickRuns.closed();
      undoWatch?.poke();
      // For the next show, if it's been a while.
      if (on) void usage.refresh();
      // Told last, once the panel's own clearing is done.
      for (const listener of hiddenListeners) {
        try {
          listener();
        } catch (error) {
          console.warn(
            '[launcher] A listener for the panel hiding failed:',
            error,
          );
        }
      }
    },
    visible: () => face.visible(),
    onHidden: (listener) => {
      hiddenListeners.add(listener);
      return () => void hiddenListeners.delete(listener);
    },
    listening: () => speakToType.isListening(),
    // Runs what the page picked, named only by item id and action; checked
    // before anything is done (see actions.ts).
    run: (request) =>
      fx.collect(async () => {
        const result = await runItem(request, actionDeps, 'panel');
        // Only what was done is counted: a refused request threw above.
        counts.ran(request, result);
        return result;
      }),
    // Every action for the selected item, for the ⌘K panel; checked the
    // same.
    actions: (request) => {
      const actions = listActions(request, actionDeps);
      counts.actions(request);
      return actions;
    },
    // Main search (see mainSearch), timed while the trace is on.
    search: (request, given) => {
      const checked = checkSearch(request);
      const trace = given ?? tracer.start(checked.query, checked.traceId);
      try {
        return runThrough(mainSearch(checked, trace, (begin) => begin()));
      } finally {
        // A search's own trace ends as it answers, or as it fails.
        if (!given) trace.sent();
      }
    },
    // Main search as the launcher asks it, a new one for each key: the
    // newest takes the place of any under way, which ends at its next stop
    // and answers nothing.
    searchLatest: async (
      request,
      answer,
      { trace: given, signal, connection = '' } = {},
    ) => {
      const checked = checkSearch(request);
      const mine = ++searchesBegun;
      latestSearch.set(connection, mine);
      // Files this connection's earlier search is still looking for are
      // for a query no longer typed; another connection's go on.
      files.cancel(connection);
      const trace = given ?? tracer.start(checked.query, checked.traceId);
      // Files are looked for, or a files search ended, only once this
      // search is the one answered, just before its answer.
      let lookForFiles = () => {};
      function* steps() {
        const found = yield* mainSearch(
          checked,
          trace,
          (begin) => {
            lookForFiles = begin;
          },
          connection,
        );
        yield;
        lookForFiles();
        return answer(found);
      }
      try {
        return await runInTurns(
          steps(),
          () =>
            latestSearch.get(connection) !== mine || signal?.aborted === true,
        );
      } finally {
        if (latestSearch.get(connection) === mine) {
          latestSearch.delete(connection);
        }
        if (!given) trace.sent();
      }
    },
    traceSearch: (query, traceId) => tracer.start(query, traceId),
    cancelSearch: (connection) => {
      // This connection's main search under way ends too, at its next
      // stop; without one named, every search does.
      if (connection === undefined) latestSearch.clear();
      else latestSearch.delete(connection);
      files.cancel(connection);
    },
    dropViews: () => {
      files.cancel();
      contents.clear();
      views.clear();
      translate.clear();
      characters.clear();
      screenshots.clear();
      menuSearch.clear();
      searchRecordings.clear();
      windowList.clear();
      travel.clear();
      phrases.clear();
      clearProcessLists();
    },
    // What was searched lately, for ↑ in the empty field: memory only.
    searched: (text) => {
      pastSearches = addSearch(pastSearches, text);
    },
    // Holds the files behind rows listed this show (⇥), by their ids.
    holdItems: (request) => holdItems(request, actionDeps),
    // Lets go of what is held: all of it, or the file added last.
    release: (request) => {
      if (checkRelease(request)) holding.dropLast();
      else {
        // Nor is what was still being looked at held after all.
        intake.stop();
        holding.release();
      }
      // Let go of entirely: Finder's selection, should it answer late,
      // isn't held again this show.
      if (!holding.state()) finder.drop();
    },
    holdFiles: async (paths, add, via, show = false) => {
      // Shown first, as a hotkey's ask does, so the hold is told to a panel
      // that is there; a screen that says it showed only after the hold is
      // told it as it says so. With no screen to show it, nothing is held:
      // the caller gives the files somewhere else, and a hold nobody saw
      // would only turn up later, unasked.
      if (show && !(await fx.now({ kind: 'show' }))) return { shown: false };
      const state = await intake.files(paths, via, add);
      // Only where they came from, for why the panel shows next.
      counts.given(via);
      // Learnt: its hint goes.
      if (via === 'drop') hints.done('drop');
      return show ? { ...state, shown: true } : state;
    },
    holdLink: (url) => {
      intake.link(url, 'drop');
      hints.done('drop');
    },
    paste: async () => {
      const pasted = await readPasted(deps.pasteboard, pastedImages, {
        home: deps.home,
        exists: (file) =>
          stat(file).then(
            () => true,
            () => false,
          ),
      });
      if (pasted.kind === 'text') return { held: false };
      if (pasted.kind === 'none') return { held: false, note: pasted.note };
      if (pasted.kind === 'link') intake.link(pasted.url, 'paste');
      else await intake.files(pasted.paths, 'paste', true);
      copied.pasted();
      hints.done('paste');
      return { held: true };
    },
    chooseFiles,
    dragOut: (id) => ({
      value: undefined,
      effects: [{ kind: 'dragOut', files: filesToDrag(id, actionDeps) }],
    }),
    // Asked of the same queue and runner a run from the row starts on, so
    // the answer can't differ from where the run saves.
    heldSaveTargets: (row, elsewhere) =>
      heldSaveTargets(row, elsewhere, {
        held: holding,
        elsewhere: otherPlace(actionDeps),
        toolSavesTo: (paths, toolId, place) =>
          deps.tools.savesTo(paths, toolId, place && { place }),
        // Refused as runFiles refuses a recipe that is no longer listed,
        // then as a run refuses one that can't run as it is now.
        recipeSavesTo: async (recipeId, paths) => {
          if (!recipeRows.has(recipeItemId(recipeId))) {
            throw new Error('That recipe isn’t there any more');
          }
          return recipeRuns.savesTo(await recipes.runnable(recipeId), paths);
        },
      }),
    // The rows a hold of the file would start with, from what the hold
    // itself works them out from, and the same queue.
    listedSaveTargets: (tool, file, elsewhere) =>
      listedSaveTargets(tool, file, elsewhere, {
        fileOf: (itemId) => listedFile(itemId, actionDeps),
        kindsOf: lookedKinds,
        rows: rowDeps,
        elsewhere: otherPlace(actionDeps),
        toolSavesTo: (paths, toolId, place) =>
          deps.tools.savesTo(paths, toolId, place && { place }),
      }),
    // Rows for a view the service searches; only one opened this show.
    viewSearch: (viewId, query, filter) => views.search(viewId, query, filter),
    // Cells for a grid the service searches; only one opened this show.
    gridSearch: (viewId, query, filter) =>
      views.searchGrid(viewId, query, filter),
    // A form filled in; only one opened this show.
    formSubmit: (viewId, values) => views.submit(viewId, values),
    formResolve: (viewId, text) => views.resolveForm(viewId, text),
    formTool: (viewId, tool) => views.formTool(viewId, tool),
    // What is typed while files are held, read as settings: rows for this
    // hold and this text alone, whose values the service keeps.
    typed: (request) => {
      const { requestId, text } = checkTypedRequest(request);
      const holdId = holding.state()?.id ?? null;
      const { rows, note } = holding.typed(text);
      return {
        requestId,
        holdId,
        text,
        rows: rows.map(({ row, replaces, yields }) => ({
          item: heldItem(row),
          ...(replaces && { replaces }),
          ...(yields && { yields }),
        })),
        ...(note && { note }),
      };
    },
    // ⌘Z with nothing typed: the first of undoSteps with something takes
    // it back. What it would take back next is told once it has.
    undo: async () => {
      try {
        return await undoFirst(undoSteps, (line) =>
          console.info(`[launcher] ${line}`),
        );
      } finally {
        undoWatch?.poke();
      }
    },
    undoNext: () => undoNext(undoSteps),
    // A link opened from outside ("offlane://run/<id>"): run as a hotkey
    // is, with what goes wrong said in a notification. Nothing runs while
    // the launcher is off.
    deepLink: async (link) => {
      const itemId = deepLinkItem(link, actionDeps);
      if (!on || itemId === null) {
        throw new Error('That link doesn’t run anything');
      }
      await pressed(itemId, () => runDeepLink(link, actionDeps));
    },
    // A button of a quick conversion's card.
    jobAction: (id, action) =>
      fx.collect(() => runJobAction(id, action, actionDeps)),
    // Icons for the rows on screen, at most 30 a call, each an app in the
    // index (see providers/icons.ts).
    // A quicklink's site's icon is asked for with them, by its own key.
    icons: async (keys) => {
      if (!Array.isArray(keys) || keys.length > MAX_ICON_KEYS) {
        throw new Error('Not a list of icons');
      }
      const sites = keys.filter((key) => Favicons.owns(key));
      // A thumbnail of Screenshot Finder's grid is asked for with them
      // too, by a key of its own.
      const shots = keys.filter((key) => ScreenshotFinder.owns(key));
      // And a picture of a window in Window List's grid.
      const windowShots = keys.filter((key) => WindowList.owns(key));
      const [ofApps, ofSites, ofShots, ofWindows] = await Promise.all([
        icons.get(
          keys.filter(
            (key) =>
              !Favicons.owns(key) &&
              !ScreenshotFinder.owns(key) &&
              !WindowList.owns(key),
          ),
        ),
        favicons.get(sites),
        screenshots.thumbnailsFor(shots),
        windowList.thumbnailsFor(windowShots),
      ]);
      return { ...ofApps, ...ofSites, ...ofShots, ...ofWindows };
    },
    pillOf: (runId) => {
      const job = quickRuns.job(runId);
      return job ? pillView(job) : null;
    },
    windowActions: (given) =>
      actionsFor(given, {
        rows: rowDeps,
        filePath: (token) => deps.sessions.filePath(token),
        // What a run or a download made, by main's own records.
        outputPath: (ref) =>
          resolveOutputs([ref], {
            toolOutputs: (id) => deps.tools.outputsOf(id),
            download: (id) => deps.manager.get(id),
          })[0],
        valuesOf: (row, known) => valuesOf(row, known, { quickRuns, launches }),
        // What the run that made a file offers next, from the queue's own
        // record of it: none for a download.
        nextOf: (ref) => {
          if (ref.source !== 'tool') return [];
          const ran = deps.tools.ranWith(ref.jobId);
          const next = ran && launches.get(ran.toolId)?.next;
          return next ? next(ran.values as Values) : [];
        },
        learn: (given2, signal) =>
          Promise.all(
            given2.map((file, at) =>
              at < LOOKED_AT ? windowFacts.of(file, signal) : undefined,
            ),
          ),
      }).finally(() => windowFacts.clear()),
    launcherPaths: (request) =>
      launcherPaths(request, {
        filePath: (token) => deps.sessions.filePath(token),
        jobOutputs: (id) => deps.tools.outputsOf(id),
      }),
    menu: (hotkey) => ({
      // Only while the Mac is kept awake.
      ...awakeOf(system.awakeLine()),
      // Only while the microphones are muted.
      ...(sound.micsMuted() && { micsMuted: true as const }),
      // Only while a work session runs.
      ...workSessionOf(workSessions.menuLine()),
      // Only while a project is open.
      ...projectOf(projectRows.menuLine()),
      // Only while the displays' brightness can be set.
      ...(displayBrightness.shown() && { brightness: true as const }),
      // Only while something is read aloud, or paused.
      ...readingOf(readAloud.menuLine()),
      hotkey,
      downloads: deps.manager.list(),
      runs: quickRuns
        .list()
        .filter(({ state }) => state === 'running')
        .map(({ title, detail }) => ({ title, detail })),
      timers: timers.list().map((timer) => ({
        id: timer.id,
        name: timer.name,
        ends: timers.endsAt(timer),
      })),
      clipboard: clipboardFeature.menuState(),
    }),
    nextTimer: () => timers.list()[0]?.at ?? null,
    gauges: () => gauges.lines(),
    gaugeMenu: (id) => {
      if (!isGaugeId(id)) throw new Error('Not a gauge');
      return gauges.menu(id);
    },
    testConnection: () => gauges.testConnection(),
    activityWatch: (connection, watching) =>
      activity.watch(connection, watching),
    activityHistory: (after, limit) => activity.history(after, limit),
    forgetActivity: (connection) => activity.forgetConnection(connection),
    brightness: () => displayBrightness.lines(),
    microphones: () => speakToType.microphones(),
    setBrightness: (id, change) => displayBrightness.set(id, change),
    cancelTimer: (id) => void timers.cancel(id),
    clipboardState: () => clipboardFeature.menuState(),
    pauseClipboard: () => clipboardFeature.pause(),
    resumeClipboard: () => clipboardFeature.resume(),
    openPage: (route) =>
      fx.collect(() => {
        openInMainWindow(route, actionDeps);
      }),
    // Shown on the launcher's screen, whoever asks: the effects go to it,
    // not back with the answer, as a hotkey's do.
    showItem: async (itemId, chooseFolder) => {
      if (!on) throw new Error('The launcher is off');
      const effects = showItemEffects(itemId, chooseFolder, {
        scriptRow: (id) => scripts.row(id),
        quicklinkRow: (id) => {
          const link = quicklinks.summaries().find((one) => one.id === id);
          return link ? quicklinkItem(link) : null;
        },
        quicklinkForm: (id) => quicklinks.form(id),
        folderButton: FOLDER_BUTTON,
        push: (view) => views.push(view),
      });
      return { shown: await deps.carryOut(effects) };
    },
    sendCapture: (how, file) =>
      fx.collect(async (): Promise<RunResult | void> => {
        if (how.to === 'tool') {
          await intake.files([file], 'drop', false);
          fx.add({ kind: 'show' });
          return;
        }
        const kinds = await lookedKinds([file]);
        if (how.to === 'recipe') {
          return recipeRows.runFiles(how.recipe, [file], kinds, false);
        }
        const tool = toolsFor(kinds, [path.basename(file)]).find(
          ({ id }) => id === MARK_UP_TOOL,
        );
        if (!tool) throw new Error('That isn’t offered');
        return openFilesInTool(tool, [file], actionDeps, kinds);
      }),
    holdHistory: (holdOn) => watcher.hold(holdOn),
    walkthroughNext: (from) => walkthrough.next(from),
    walkthroughSkip: () => walkthrough.skip(),
    schemes,
    speakHistory,
    workSessions,
    edgeTray,
    settings,
    reset,
    interruptReading: () => readAloud.interrupt(),
    readAloud: async (text) => {
      const done = await readAloud.read(text);
      return { note: (done.kind === 'done' && done.toast) || null };
    },
    clearClipboard,
    stopScripts: () => scripts.killAll(),
    copyScriptsBack: () => folderScripts.copyBack(),
    stillNeeded: () =>
      launcherStillNeeded({
        unapproved: (max) => scripts.unapproved(max),
        // No folder for script commands is how they are off.
        scriptsOff: () => store.getSettings().scriptsFolder === null,
        bindings: () => bindings.rows(),
        pinned: () => store.pins().items,
        // Known only once the apps have been read.
        installed: () => {
          const listed = apps?.list() ?? [];
          return listed.length > 0
            ? new Set(listed.map((app) => app.bundleId))
            : null;
        },
        appAt: (where) =>
          lstat(where).then(
            (info) => info.isDirectory(),
            () => false,
          ),
        // As the list has them, so one being taken in isn't said yet.
        quicklinks: () => (shown ?? store).quicklinks(),
        targetOf: (template) => {
          const where = targetPath(template, {
            home: deps.home,
            folder: deps.offlaneFolder?.now()?.root ?? null,
          });
          if (typeof where === 'string') return null;
          // Cut inside a name: what is filled in finishes it, so only the
          // folder it is in can be looked for.
          return where.partial ? path.dirname(where.path) : where.path;
        },
        recipes: () => recipes.all(),
        rules: () => folderRules.list(),
      }),
    scriptsInFolder: {
      read: async () => (on ? scripts.readFolder() : null),
      ids: () => scripts.ids(),
    },
    folderParts: {
      snippets,
      setLauncherSetting: (name, value) => backups.applySetting(name, value),
    },
    stop: () => {
      scheduler.stop();
      // Nothing paused or slowed by Offlane stays so once it has gone.
      holds.letGoNow();
      // No folder is watched, and what the rules saw is written: waited for
      // through lastWrites.
      folderRules
        .stop()
        .catch((error) => console.error('[rules] couldn’t stop:', error));
      recordingWords.stop();
      system.stop();
      // An area being picked is let go of, and its picture deleted.
      screenText.stop();
      // Nothing goes on speaking for a core that is going.
      readAloud.interrupt();
      displays.stop();
      // Not left off by a core that won't be there to turn it back on.
      bluetoothSleep.stop();
      idleCloser.stop();
      workSessions.stop();
      shelf.stop();
      // The microphones stay muted, if they are, for when it starts again.
      sound.stop();
      diskImages.stop();
      // Nothing waiting is sent to a display.
      displayBrightness.forget();
      // Nothing is heard, and no key is taken from the apps; nothing still
      // being written is typed, and no sound is left on disk.
      speakToType.stop();
      speakTypist
        ?.stop()
        .catch((error) =>
          console.error('[launcher] Speak to Type couldn’t tidy up:', error),
        );
      // The keys are given back at once.
      wipeLock.stop();
      // Nothing is left waiting to be pasted, and Esc isn't listened for.
      inOrder.turnedOff();
      // No double tap is listened for.
      doubleTaps.stop();
      // One the core shares keeps the tweaks' rules: each launcher feature
      // took its own away as it stopped.
      if (!deps.input) inputMonitor.stop();
      // Nothing more is read, and a connection test is stopped.
      gauges.stop();
      // Nothing more is read for the Activity Board, and nothing is kept.
      activity.stop();
      lastWindow.stop();
      intake.stop();
      apps?.close();
      apps = null;
      // Nothing more is read from System Settings' files, nor written.
      settingsOptions.stop();
      snippets.stop();
      pad.stop();
      speakHistory.stop();
      scripts.killAll();
      // No more waiting for Full Disk Access.
      fileAccess.stop();
      // Its database is closed whole, with nothing left half-written.
      fileIndex
        .stop()
        .catch((error) =>
          console.error('[launcher] stopping the file index failed:', error),
        );
      clipboardFeature
        .sync(false)
        .catch((error) =>
          console.error('[launcher] stopping the clipboard failed:', error),
        );
    },
    lastWrites: () => ({
      'folder rules': () => folderRules.written(),
      projects: () => projects.written(),
      'the tray': () => edgeTray.written(),
      'the shelf': () => shelfFile.written(),
      'automatic backups': () => backups.written(),
      'recording search': () => recordingWords.written(),
      ...(finderActions && {
        'Finder’s menu': () => finderActions.written(),
      }),
    }),
    macChanged: () => holding.redim(),
    say,
    fileAccess: (choice) =>
      fx.collect(() => {
        const checked = checkFileAccessChoice(choice);
        if (!checked) throw new Error('Not one of its buttons');
        return fileAccess.choose(checked);
      }),
  };
}

/** The menu's line for a Mac kept awake, where there is one. */
const awakeOf = (awake: string | null) => (awake === null ? {} : { awake });
const readingOf = (reading: ReadingLine | null) =>
  reading === null ? {} : { reading };

/** The menu's open project, only while one is. */
const projectOf = (line: ProjectMenuLine | null) =>
  line === null ? {} : { project: line };

/** The menu's work session, only while one runs. */
const workSessionOf = (line: WorkSessionLine | null) =>
  line === null ? {} : { workSession: line };

/** An app chosen, by its bundle id and name; null if none was chosen. */
async function chooseApp(
  chosen: readonly string[],
): Promise<{ bundleId: string; name: string } | null> {
  const [appPath] = chosen;
  if (!appPath) return null;
  const bundleId = await new Promise<string>((resolve) =>
    execFile(
      '/usr/bin/plutil',
      [
        '-extract',
        'CFBundleIdentifier',
        'raw',
        '-o',
        '-',
        path.join(appPath, 'Contents', 'Info.plist'),
      ],
      { timeout: 5000 },
      (error, stdout) => resolve(error ? '' : stdout.trim()),
    ),
  );
  if (!isBundleId(bundleId)) throw new Error('That isn’t an app');
  return { bundleId, name: path.basename(appPath, '.app') };
}

/** Where macOS is set to save screenshots, as `defaults` says; null where
 *  it says nothing (the Desktop). Reads a preference, never a folder. */
function readScreenshotsFolder(): Promise<string | null> {
  return new Promise((resolve) =>
    execFile(
      '/usr/bin/defaults',
      ['read', 'com.apple.screencapture', 'location'],
      { timeout: 400 },
      (error, stdout) => resolve(error ? null : String(stdout)),
    ),
  );
}

/** A settings change from the Settings page, which is untrusted: only
 *  known fields, of the right type, are taken. */
export function checkPatch(patch: unknown): LauncherSettingsPatch {
  if (!patch || typeof patch !== 'object')
    throw new Error('Not a settings change');
  const {
    enabled,
    hotkey,
    useFinderSelection,
    showInMenuBar,
    openAtLogin: login,
    showOn,
    notifyRuns,
    clipboardHistory,
    returnOnFile,
    saveResults,
    confirmSeconds,
    justNow,
    screenshotFinder,
    fileIndex,
    moveKeys,
    decimalSeparator,
    returnAfter,
    escapeKey,
    interfaceSize,
    slimStart,
    matchStrictness,
    faviconSource,
    noMatchRows,
    inputSource,
    bluetoothOffAsleep,
    windowGap,
    screenEdgeGap,
    gridColumns,
    gridRows,
    installFromDiskImages,
    menuBarGauges,
    systemAlerts,
    closeLastWindowQuits,
    dismissNotifications,
    activityHistory,
    externalBrightness,
    speakToType,
    speakToTypeKey,
    speakToTypeMicrophone,
    speakToTypeEngine,
    speakToTypeVocabulary,
    speakToTypeHistory,
    speakToTypeSounds,
  } = patch as Record<string, unknown>;
  const checked: LauncherSettingsPatch = {};
  if (windowGap !== undefined) {
    if (!isGap(windowGap)) throw new Error('Not a gap between windows');
    checked.windowGap = windowGap;
  }
  if (screenEdgeGap !== undefined) {
    if (!isGap(screenEdgeGap)) throw new Error('Not a gap at the edges');
    checked.screenEdgeGap = screenEdgeGap;
  }
  if (gridColumns !== undefined) {
    if (!isGridSide(gridColumns)) throw new Error('Not a number of columns');
    checked.gridColumns = gridColumns;
  }
  if (gridRows !== undefined) {
    if (!isGridSide(gridRows)) throw new Error('Not a number of rows');
    checked.gridRows = gridRows;
  }
  if (returnAfter !== undefined) {
    if (!isReturnAfter(returnAfter))
      throw new Error('Not a time to return to main search after');
    checked.returnAfter = returnAfter;
  }
  if (escapeKey !== undefined) {
    if (!isEscapeKey(escapeKey)) throw new Error('Not something Escape can do');
    checked.escapeKey = escapeKey;
  }
  if (interfaceSize !== undefined) {
    if (!isInterfaceSize(interfaceSize))
      throw new Error('Not a size the launcher can be');
    checked.interfaceSize = interfaceSize;
  }
  if (slimStart !== undefined) {
    if (typeof slimStart !== 'boolean')
      throw new Error('slimStart is not on or off');
    checked.slimStart = slimStart;
  }
  if (matchStrictness !== undefined) {
    if (!isStrictness(matchStrictness))
      throw new Error('Not a way to match what is typed');
    checked.matchStrictness = matchStrictness;
  }
  if (faviconSource !== undefined) {
    if (!isFaviconSource(faviconSource))
      throw new Error('Not a place site icons can come from');
    checked.faviconSource = faviconSource;
  }
  if (noMatchRows !== undefined) {
    checked.noMatchRows = checkNoMatchRows(noMatchRows);
  }
  if (inputSource !== undefined) {
    if (inputSource !== null && !isInputSourceId(inputSource))
      throw new Error('Not an input source');
    checked.inputSource = inputSource;
  }
  if (bluetoothOffAsleep !== undefined) {
    if (typeof bluetoothOffAsleep !== 'boolean')
      throw new Error('bluetoothOffAsleep is not on or off');
    checked.bluetoothOffAsleep = bluetoothOffAsleep;
  }
  if (installFromDiskImages !== undefined) {
    if (typeof installFromDiskImages !== 'boolean')
      throw new Error('installFromDiskImages is not on or off');
    checked.installFromDiskImages = installFromDiskImages;
  }
  if (closeLastWindowQuits !== undefined) {
    if (typeof closeLastWindowQuits !== 'boolean')
      throw new Error('closeLastWindowQuits is not on or off');
    checked.closeLastWindowQuits = closeLastWindowQuits;
  }
  if (dismissNotifications !== undefined) {
    if (typeof dismissNotifications !== 'boolean')
      throw new Error('dismissNotifications is not on or off');
    checked.dismissNotifications = dismissNotifications;
  }
  if (activityHistory !== undefined) {
    if (typeof activityHistory !== 'boolean')
      throw new Error('activityHistory is not on or off');
    checked.activityHistory = activityHistory;
  }
  if (externalBrightness !== undefined) {
    if (typeof externalBrightness !== 'boolean')
      throw new Error('externalBrightness is not on or off');
    checked.externalBrightness = externalBrightness;
  }
  if (speakToType !== undefined) {
    if (typeof speakToType !== 'boolean')
      throw new Error('speakToType is not on or off');
    checked.speakToType = speakToType;
  }
  if (speakToTypeKey !== undefined) {
    if (speakToTypeKey !== null && !isSpeakKey(speakToTypeKey))
      throw new Error('That key can’t be used for Speak to Type');
    checked.speakToTypeKey = speakToTypeKey;
  }
  if (speakToTypeMicrophone !== undefined) {
    if (
      speakToTypeMicrophone !== null &&
      !isMicrophoneUid(speakToTypeMicrophone)
    )
      throw new Error('Not a microphone');
    checked.speakToTypeMicrophone = speakToTypeMicrophone;
  }
  if (speakToTypeEngine !== undefined) {
    if (speakToTypeEngine !== null && !isSpeakEngineId(speakToTypeEngine))
      throw new Error('Not a speech engine');
    checked.speakToTypeEngine = speakToTypeEngine;
  }
  if (speakToTypeVocabulary !== undefined) {
    if (!isVocabulary(speakToTypeVocabulary))
      throw new Error('That vocabulary can’t be kept');
    checked.speakToTypeVocabulary = vocabularyWords(speakToTypeVocabulary);
  }
  if (speakToTypeHistory !== undefined) {
    if (typeof speakToTypeHistory !== 'boolean')
      throw new Error('speakToTypeHistory is not on or off');
    checked.speakToTypeHistory = speakToTypeHistory;
  }
  if (speakToTypeSounds !== undefined) {
    if (typeof speakToTypeSounds !== 'boolean')
      throw new Error('speakToTypeSounds is not on or off');
    checked.speakToTypeSounds = speakToTypeSounds;
  }
  if (moveKeys !== undefined) checked.moveKeys = checkMoveKeys(moveKeys);
  if (decimalSeparator !== undefined) {
    if (!isDecimalSetting(decimalSeparator))
      throw new Error('Not a decimal separator');
    checked.decimalSeparator = decimalSeparator;
  }
  if (menuBarGauges !== undefined) {
    if (
      !Array.isArray(menuBarGauges) ||
      menuBarGauges.length > GAUGES.length ||
      !menuBarGauges.every(isGaugeId)
    ) {
      throw new Error('Not a list of gauges');
    }
    checked.menuBarGauges = gaugesOf(menuBarGauges);
  }
  if (systemAlerts !== undefined) {
    checked.systemAlerts = checkAlertsPatch(systemAlerts);
  }
  if (justNow !== undefined) {
    if (typeof justNow !== 'boolean')
      throw new Error('justNow is not on or off');
    checked.justNow = justNow;
  }
  if (screenshotFinder !== undefined) {
    if (typeof screenshotFinder !== 'boolean')
      throw new Error('screenshotFinder is not on or off');
    checked.screenshotFinder = screenshotFinder;
  }
  if (fileIndex !== undefined) {
    if (typeof fileIndex !== 'boolean')
      throw new Error('fileIndex is not on or off');
    checked.fileIndex = fileIndex;
  }
  if (returnOnFile !== undefined) {
    if (returnOnFile !== 'open' && returnOnFile !== 'actions')
      throw new Error('Not something ↵ can do on a file');
    checked.returnOnFile = returnOnFile;
  }
  if (saveResults !== undefined) {
    if (saveResults !== 'folder' && saveResults !== 'beside')
      throw new Error('Not a place to save results');
    checked.saveResults = saveResults;
  }
  if (confirmSeconds !== undefined) {
    if (confirmSeconds !== 2 && confirmSeconds !== 5)
      throw new Error('Not a time to confirm in');
    checked.confirmSeconds = confirmSeconds;
  }
  if (enabled !== undefined) {
    if (typeof enabled !== 'boolean')
      throw new Error('enabled is not on or off');
    checked.enabled = enabled;
  }
  if (useFinderSelection !== undefined) {
    if (typeof useFinderSelection !== 'boolean')
      throw new Error('useFinderSelection is not on or off');
    checked.useFinderSelection = useFinderSelection;
  }
  if (showOn !== undefined) {
    if (!isShowOn(showOn)) throw new Error('Not a display to show on');
    checked.showOn = showOn;
  }
  if (notifyRuns !== undefined) {
    if (typeof notifyRuns !== 'boolean')
      throw new Error('notifyRuns is not on or off');
    checked.notifyRuns = notifyRuns;
  }
  if (login !== undefined) {
    if (typeof login !== 'boolean')
      throw new Error('openAtLogin is not on or off');
    checked.openAtLogin = login;
  }
  if (showInMenuBar !== undefined) {
    if (typeof showInMenuBar !== 'boolean')
      throw new Error('showInMenuBar is not on or off');
    checked.showInMenuBar = showInMenuBar;
  }
  if (hotkey !== undefined) {
    if (!isValidAccelerator(hotkey))
      throw new Error('Not a hotkey the launcher can use');
    checked.hotkey = hotkey;
  }
  if (clipboardHistory !== undefined) {
    checked.clipboardHistory = checkClipboard(clipboardHistory);
  }
  return checked;
}

/** A change to clipboard history's settings: on or off, and for how long. */
function checkClipboard(
  value: unknown,
): NonNullable<LauncherSettingsPatch['clipboardHistory']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Not a clipboard history setting');
  }
  const {
    enabled,
    retentionDays,
    tidyLinks,
    clearAfterMinutes,
    clearOnLock,
    persist,
    deleteSaved,
  } = value as Record<string, unknown>;
  const checked: NonNullable<LauncherSettingsPatch['clipboardHistory']> = {};
  if (clearAfterMinutes !== undefined) {
    if (!isExpiryMinutes(clearAfterMinutes)) {
      throw new Error('Not a time the clipboard can be emptied after');
    }
    checked.clearAfterMinutes = clearAfterMinutes;
  }
  if (clearOnLock !== undefined) {
    if (typeof clearOnLock !== 'boolean') {
      throw new Error('clipboardHistory.clearOnLock is not on or off');
    }
    checked.clearOnLock = clearOnLock;
  }
  if (persist !== undefined) {
    if (!isClipPersist(persist)) {
      throw new Error('Not a place clipboard history can be kept');
    }
    checked.persist = persist;
  }
  if (deleteSaved !== undefined) {
    if (typeof deleteSaved !== 'boolean') {
      throw new Error('clipboardHistory.deleteSaved is not yes or no');
    }
    checked.deleteSaved = deleteSaved;
  }
  if (tidyLinks !== undefined) {
    if (typeof tidyLinks !== 'boolean') {
      throw new Error('clipboardHistory.tidyLinks is not on or off');
    }
    checked.tidyLinks = tidyLinks;
  }
  if (enabled !== undefined) {
    if (typeof enabled !== 'boolean') {
      throw new Error('clipboardHistory.enabled is not on or off');
    }
    checked.enabled = enabled;
  }
  if (retentionDays !== undefined) {
    if (!isRetention(retentionDays)) {
      throw new Error('Not a time clipboard history can be kept for');
    }
    checked.retentionDays = retentionDays;
  }
  return checked;
}

/** A change to which System Alerts are on: only those named, each on or
 *  off. */
function checkAlertsPatch(value: unknown): Partial<AlertSettings> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Not a change to the alerts');
  }
  const checked: Partial<AlertSettings> = {};
  for (const [id, on] of Object.entries(value)) {
    if (!(ALERTS as readonly string[]).includes(id)) {
      throw new Error('Not an alert');
    }
    if (typeof on !== 'boolean') throw new Error('An alert is on or off');
    checked[id as keyof AlertSettings] = on;
  }
  return checked;
}
