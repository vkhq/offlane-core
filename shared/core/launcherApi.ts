// What a launcher face may ask of the launcher's service, and what it is
// told: every method's name, params and result, and every topic's payload,
// typed in one place. Its shape follows what the launcher's page already
// asks for, so the page reaches the service through these without knowing.
// A face never gets the launcher's stores: only items, views and effects,
// which it shows or carries out. Every method and topic here needs the
// `launcher` scope, which no grant may hold. Types and names only: no
// Electron, Node or React.
import type { Acted } from '../launcher/effects';
import type { HeldState } from '../launcher/held';
import type { TypedAnswer, TypedRequest } from '../launcher/params';
import type { Permission } from '../launcher/permissions';
import type { QuickJob, QuickJobAction } from '../launcher/quickJobs';
import type {
  ActionDescriptor,
  LauncherContext,
  LauncherItem,
  LauncherSettingsPatch,
  LauncherSettingsState,
  LauncherState,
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
  LauncherView,
  ViewPatch,
  ViewSection,
} from '../launcher/views';
import type { JobStatus } from '../types';

/** What the menu bar item's menu lists, as the service says it. */
export interface LauncherMenu {
  /** The launcher's hotkey; null if macOS didn't give it. */
  hotkey: string | null;
  /** The files Offlane made lately, the newest first. */
  outputs: readonly string[];
  downloads: readonly { status: JobStatus }[];
  /** The launcher's runs under way, as their cards say them. */
  runs?: readonly { title: string; detail: string }[];
  /** Timers running. */
  timers: readonly { id: string; name: string; ends: string }[];
  /** Whether clipboard history is recording, paused, or neither. */
  clipboard: 'off' | 'on' | 'paused';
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

/** Each method's params and result. A method with no params takes nothing
 *  or `{}`. */
export interface LauncherMethods {
  // What the page asks each time it shows, and as it is used.
  'launcher.state': { params: undefined; result: LauncherState };
  'launcher.search': { params: SearchRequest; result: SearchResponse };
  /** Stops the file search under way. */
  'launcher.cancel': { params: undefined; result: void };
  /** Something typed was searched and used, kept for ↑. */
  'launcher.searched': { params: { text: string }; result: void };
  /** The panel is about to show. */
  'launcher.shown': { params: undefined; result: void };
  /** The panel has hidden and its page cleared itself: what was found for
   *  that show is forgotten. */
  'launcher.hidden': { params: undefined; result: void };
  'launcher.actions': {
    params: { itemId: string };
    result: ActionDescriptor[];
  };
  /** Runs an item's action: what is done, and what the face must do. */
  'launcher.run': { params: RunRequest; result: Acted<RunResult> };
  /** Undoes the newest run, if it has just ended; what was done, to say. */
  'launcher.undo': { params: undefined; result: string };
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
  /** Holds files dropped on the face, by where they are. */
  'launcher.holdFiles': {
    params: { paths: string[]; add: boolean };
    result: HeldState | null;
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
  /** What is typed while files are held, read as settings. */
  'launcher.typed': { params: TypedRequest; result: TypedAnswer };
  /** A button of a quick conversion's card. */
  'launcher.jobAction': {
    params: { id: string; action: QuickJobAction };
    result: Acted<{ ask?: string; job?: string }>;
  };

  // The menu bar item's menu.
  'launcher.menu': { params: { hotkey: string | null }; result: LauncherMenu };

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
  /** Asks macOS for a permission, or shows where it can be changed. */
  'launcher.permissions.request': {
    params: { name: Permission };
    result: Acted<void>;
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
}

export type LauncherMethodName = keyof LauncherMethods;

/** Every method, written once so the list can't miss one of the types. */
const methodSet: Record<LauncherMethodName, true> = {
  'launcher.state': true,
  'launcher.search': true,
  'launcher.cancel': true,
  'launcher.searched': true,
  'launcher.shown': true,
  'launcher.hidden': true,
  'launcher.actions': true,
  'launcher.run': true,
  'launcher.undo': true,
  'launcher.icons': true,
  'launcher.viewSearch': true,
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
  'launcher.typed': true,
  'launcher.jobAction': true,
  'launcher.menu': true,
  'launcher.settings.get': true,
  'launcher.settings.set': true,
  'launcher.settings.resetLearning': true,
  'launcher.settings.resetDatabase': true,
  'launcher.bindings.remove': true,
  'launcher.pins.remove': true,
  'launcher.excludedApps.add': true,
  'launcher.excludedApps.remove': true,
  'launcher.permissions.request': true,
  'launcher.scripts.openFolder': true,
  'launcher.scripts.chooseFolder': true,
  'launcher.scripts.turnOff': true,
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
  /** The quick conversions to show. */
  'launcher:jobs': QuickJob[];
  /** The rows of runs that ended lately. */
  'launcher:finished': LauncherItem[];
  /** What was noticed as the panel showed (a copied link, the front app). */
  'launcher:context': LauncherContext;
}

export type LauncherTopic = keyof LauncherTopics;

const topicSet: Record<LauncherTopic, true> = {
  'launcher:results': true,
  'launcher:view-patch': true,
  'launcher:push-view': true,
  'launcher:held': true,
  'launcher:jobs': true,
  'launcher:finished': true,
  'launcher:context': true,
};

export const launcherTopicNames = Object.freeze(
  Object.keys(topicSet) as LauncherTopic[],
);
