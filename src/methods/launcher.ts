// The launcher's service, as methods: what its page and Settings › Launcher
// ask of it, each by name (see shared/core/launcherApi.ts). Every one needs
// `launcher`, which only Offlane's own app holds and no grant ever may: the
// launcher keeps clipboard history, snippets and scripts. What a call asks
// the screen to do comes back as effects beside its answer, for whoever
// shows the launcher to carry out. A page's arguments are untrusted: each
// is checked here for its shape, with the checks the service already had,
// and checked again by the service, which alone knows what was listed this
// show. This file imports no Electron, so the core can carry it as it is.
//
// The launcher's screen is a connection that called `launcher.attach`. What
// the core asks of it goes out as events to it alone (see
// src/launcher/screen.ts), and it answers here, by method: only the screen
// may, and only to what was asked of it.
//
// `launcher.native.search` answers a search as a face draws it, for a face
// that decides nothing itself: the service's own answers put in order (see
// src/launcher/ordered.ts), with what the panel was told this show.
import path from 'node:path';

import {
  type LauncherKeys,
  launcherKeys,
  launcherKeysMax,
  type LauncherMethodName,
  type LauncherMethods,
  type LauncherScreenContext,
  type NativeSearchAnswer,
  SUPERSEDED_ID,
} from '../../shared/core/launcherApi';
import { connectionOf, LOCAL_CONNECTION } from '../../shared/core/owner';
import type {
  ActionDescriptor,
  LauncherSettingsState,
  RunResult,
  SearchResponse,
} from '../../shared/launcher/types';
import { foldActions } from '../../shared/launcher/actionMenu';
import { checkFileAccessChoice } from '../../shared/launcher/fileAccess';
import {
  checkHoldItems,
  checkRelease,
  parseHeldRowId,
} from '../../shared/launcher/held';
import { MAX_READ_CHARS } from '../../shared/launcher/readAloud';
import { isValidAccelerator } from '../../shared/launcher/hotkey';
import { checkFrom } from '../../shared/launcher/keysPage';
import { checkTypedRequest } from '../../shared/launcher/params';
import { overlayIdOf } from '../../shared/launcher/overlay';
import { readGridInput } from '../../shared/windows/grid';
import {
  PERMISSIONS,
  type Permission,
} from '../../shared/launcher/permissions';
import {
  isAppearance,
  isSchemeId,
  MAX_SCHEME_TEXT,
} from '../../shared/launcher/scheme';
import { isWalkStep } from '../../shared/launcher/walkthrough';
import {
  isSpokenId,
  SPOKEN_PAGE_MAX,
  SPOKEN_QUERY_MAX,
} from '../../shared/launcher/speakHistory';
import { HISTORY_PAGE_MAX } from '../../shared/system/activity';
import { isGaugeId } from '../../shared/system/gauges';
import { isDisplayId, isPercent } from '../../shared/launcher/brightness';
import {
  isTrayAction,
  isTrayItemId,
  MAX_TRAY_ITEMS,
} from '../../shared/launcher/edgeTray';
import { isRecipeId } from '../../shared/recipes/types';
import { type CallContext, defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { LauncherService, LauncherSettingsService } from '../launcher';
import { checkPatch } from '../launcher';
import { checkPaths } from '../launcher/intake';
import {
  filterActions,
  orderedAnswer,
  type FooterContext,
  type ToolRow,
  withRowKeys,
} from '../launcher/ordered';
import {
  type LauncherScreens,
  MAX_SELECTION,
  viewWithRowKeys,
} from '../launcher/screen';
import { checkSearch } from '../launcher/search';
import type { LauncherNative } from '../native/launcher';
import { type Clock, TokenBucket } from '../transport/limits';

/** What the methods call: the service's own answers, nothing of its store. */
export type LauncherMethodsService = Pick<
  LauncherService,
  | 'state'
  | 'searchLatest'
  | 'traceSearch'
  | 'cancelSearch'
  | 'searched'
  | 'shown'
  | 'hidden'
  | 'fileAccess'
  | 'actions'
  | 'run'
  | 'undo'
  | 'undoNext'
  | 'deepLink'
  | 'icons'
  | 'viewSearch'
  | 'gridSearch'
  | 'formResolve'
  | 'formSubmit'
  | 'formTool'
  | 'holdItems'
  | 'holdFiles'
  | 'holdLink'
  | 'paste'
  | 'chooseFiles'
  | 'release'
  | 'dragOut'
  | 'heldSaveTargets'
  | 'listedSaveTargets'
  | 'typed'
  | 'jobAction'
  | 'menu'
  | 'nextTimer'
  | 'gauges'
  | 'gaugeMenu'
  | 'testConnection'
  | 'activityWatch'
  | 'activityHistory'
  | 'brightness'
  | 'microphones'
  | 'setBrightness'
  | 'cancelTimer'
  | 'readAloud'
  | 'pauseClipboard'
  | 'resumeClipboard'
  | 'holdHistory'
  | 'pillOf'
  | 'windowActions'
  | 'launcherPaths'
  | 'say'
  | 'openPage'
  | 'showItem'
  | 'walkthroughNext'
  | 'walkthroughSkip'
  | 'schemes'
  | 'speakHistory'
  | 'workSessions'
  | 'edgeTray'
> & {
  settings: Pick<
    LauncherSettingsService,
    | 'state'
    | 'set'
    | 'resetLearning'
    | 'resetDatabase'
    | 'removeBinding'
    | 'keys'
    | 'setKeys'
    | 'removePin'
    | 'addExcludedApp'
    | 'removeExcludedApp'
    | 'addLastWindowApp'
    | 'removeLastWindowApp'
    | 'requestPermission'
    | 'openScriptsFolder'
    | 'chooseScriptsFolder'
    | 'turnOffScripts'
    | 'moveScriptsToFolder'
    | 'addIndexFolder'
    | 'removeIndexFolder'
    | 'lookAgainForFiles'
    | 'deleteFileIndex'
  >;
};

/** What the methods tell, and ask, of the launcher's screen. */
export type LauncherScreenMethods = Pick<
  LauncherScreens,
  | 'attachConnection'
  | 'detachConnection'
  | 'shown'
  | 'hotkeyResult'
  | 'hotkeyPressed'
  | 'overlayPressed'
  | 'overlayInput'
  | 'chosen'
  | 'context'
  | 'carriedOut'
  | 'settingsChanged'
  | 'usesViews'
  | 'told'
  | 'forgetShow'
  | 'refused'
  | 'ordered'
  | 'rowContext'
  | 'runFor'
>;

/** What the search answered in order needs beside the service: the tools
 *  as the launcher lists them, and each tool's own word for what ↵ does
 *  with what is held ("Compress"). */
export type LauncherOrderedDeps = {
  tools: () => readonly ToolRow[];
  toolAction: (toolId: string) => string | undefined;
  /** For tests: the time use is weighed at. */
  now?: () => number;
};

/** What the methods that need Accessibility use: the launcher's native
 *  part, which is null where it doesn't load, and a way to open System
 *  Settings. */
export type LauncherAccessDeps = {
  native: () => LauncherNative | null;
  openUrl: (url: string) => Promise<void>;
  /** For tests: the time, from a clock that never goes back. */
  now?: Clock;
  /** For tests: how long macOS may take to answer whether it asked. */
  askMs?: number;
};

export type LauncherMethodsDeps = {
  service: LauncherMethodsService;
  screens: LauncherScreenMethods;
  ordered?: LauncherOrderedDeps;
  /** Without it, keys are never posted, nothing selected is read, and
   *  Offlane is said not to be allowed. */
  access?: LauncherAccessDeps;
};

/** Where System Settings lists the apps allowed Accessibility. */
const ACCESSIBILITY_PANE =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';

/** How long macOS may take to say what the person was asked. Accessibility
 *  is answered at once: the prompt doesn't wait for the person. */
const ASK_MS = 5_000;

/** Calls that post keys or read a selection that each caller may make in a
 *  second, and at once after a quiet spell. A typed expansion takes back a
 *  keyword with a key for each letter, so the burst is generous; a launcher
 *  gone wrong still can't type into the person's apps without end. */
const ACCESS_CALLS_PER_SECOND = 50;
const ACCESS_CALL_BURST = 120;

/** The largest process id macOS gives. */
const MAX_PID = 2 ** 31 - 1;

/** Only Offlane's own app and its launcher may borrow Offlane's
 *  Accessibility: anything else could type into the person's apps, or read
 *  what is selected in them. The scope already says so; this says it again
 *  where the keys are posted, so that no change to scopes can undo it. */
function mayUseAccess(ctx: CallContext): boolean {
  return ctx.principal.kind === 'app' || ctx.principal.kind === 'launcher';
}

/** One of the keys that may be posted; anything else is refused. */
function keysOf(value: unknown): LauncherKeys {
  const known = launcherKeys.find((keys) => keys === value);
  if (known === undefined) throw new Error('Not a key that may be pressed');
  return known;
}

/** One key, or a list of between one and `launcherKeysMax` of them. */
function keyListOf(value: unknown): LauncherKeys | LauncherKeys[] {
  if (!Array.isArray(value)) return keysOf(value);
  if (value.length === 0) throw new Error('No keys to press');
  if (value.length > launcherKeysMax) throw new Error('Too many keys');
  return value.map(keysOf);
}

/** A process id: a whole number macOS could have given. */
function pidOf(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_PID
  ) {
    throw new Error('Not a process');
  }
  return value;
}

/** The methods that use Offlane's Accessibility for a launcher, so that
 *  the launcher needs none of its own. Each answers false or null, never an
 *  error, where it can't be done: a launcher takes that as a paste that
 *  failed. */
function accessMethods(
  access: LauncherAccessDeps | undefined,
): Method<unknown, unknown>[] {
  const native = () => {
    try {
      return access?.native() ?? null;
    } catch {
      return null;
    }
  };
  // One allowance for each kind of caller, so a launcher that connects
  // again doesn't get a full one, and there are only ever two.
  const buckets = new Map<string, TokenBucket>();
  const allowed = (ctx: CallContext) => {
    let bucket = buckets.get(ctx.principal.kind);
    if (!bucket) {
      bucket = new TokenBucket(
        ACCESS_CALLS_PER_SECOND,
        ACCESS_CALL_BURST,
        access?.now,
      );
      buckets.set(ctx.principal.kind, bucket);
    }
    return bucket.take();
  };
  /** Whether macOS lets Offlane use Accessibility now; it isn't asked. */
  const trusted = (part: LauncherNative | null) => {
    try {
      return part?.probeStatus?.('accessibility') === 'granted';
    } catch {
      return false;
    }
  };
  /** Has macOS ask the person, the first time; whether it is allowed. */
  const ask = (part: LauncherNative) =>
    new Promise<boolean>((resolve) => {
      let done = false;
      const end = (granted: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(granted);
      };
      // Not unref'd: the call waits on it, and it is cleared on an answer.
      const timer = setTimeout(() => end(false), access?.askMs ?? ASK_MS);
      try {
        const asking = part.probeAsk?.('accessibility', (answer) =>
          end(answer === 'granted'),
        );
        if (asking !== true) end(false);
      } catch {
        end(false);
      }
    });
  return [
    launcherMethod(
      'launcher.postKeys',
      (raw) => ({ keys: keyListOf(only(raw, ['keys']).keys) }),
      ({ keys }, ctx) => {
        // A list answers how many of its keys were pressed; one key, whether
        // it was.
        const list = Array.isArray(keys) ? keys : null;
        const none = { posted: list ? 0 : false };
        // A list counts as one call, so a long expansion fits the allowance
        // while a launcher gone wrong is still held to its cap.
        if (!mayUseAccess(ctx) || !allowed(ctx)) return none;
        const part = native();
        if (!part) return none;
        let posted = 0;
        try {
          for (const one of list ?? [keys as LauncherKeys]) {
            // Never while a password field has the keyboard, whatever the
            // launcher thinks: the keys would go nowhere the person meant.
            // Asked before each key, as one may take the keyboard part way.
            // The native part checks again as it posts.
            if (part.secureInput() !== false) break;
            if (part.postKeys(one) !== true) break;
            posted++;
          }
        } catch {
          // A key that throws has failed: those before it were pressed.
        }
        return { posted: list ? posted : posted === 1 };
      },
    ),
    launcherMethod(
      'launcher.selectedText',
      (raw) => ({ pid: pidOf(only(raw, ['pid']).pid) }),
      ({ pid }, ctx) => {
        if (!mayUseAccess(ctx) || !allowed(ctx)) return { text: null };
        try {
          const selected = native()?.selectedText(pid);
          return {
            text:
              typeof selected === 'string' && selected.length <= MAX_SELECTION
                ? selected
                : null,
          };
        } catch {
          return { text: null };
        }
      },
    ),
    launcherMethod(
      'launcher.accessibility',
      (raw) => {
        const { ask: wanted } = only(raw ?? {}, ['ask']);
        return wanted === undefined ? {} : { ask: yes(wanted) };
      },
      async ({ ask: wanted }, ctx) => {
        if (!mayUseAccess(ctx)) return { trusted: false };
        const part = native();
        if (trusted(part)) return { trusted: true };
        // Asking shows a prompt and opens System Settings, so it is
        // counted, as posting is; only looking is free.
        if (!wanted || !part || !allowed(ctx)) return { trusted: false };
        // The first time macOS asks; after that only Settings can change
        // it, so its pane opens if Offlane still isn't allowed.
        if ((await ask(part)) || trusted(part)) return { trusted: true };
        await access?.openUrl(ACCESSIBILITY_PANE).catch(() => {});
        return { trusted: false };
      },
    ),
  ];
}

/** The longest of a page's short ids (a view's, a run's, a pin's), and of
 *  anything else it sends as text: an item id may hold a file's path. */
const MAX_ID = 1100;
const MAX_TEXT = 4000;

/** A tool's id; which tools there are is the service's to know. */
const TOOL_ID = /^[a-z0-9-]{1,64}$/;

/** The id of a row of a file found, or of one Offlane made: the rows
 *  listed for a tool picked first. */
const LISTED_FILE_ID = /^(?:file|output):./s;

/** The longest id of something the core asked its screen. */
const MAX_REQUEST_ID = 64;

/** The longest note the panel is asked to show. */
const MAX_NOTE = 500;

/** A route of the main window's page: a path, with a query perhaps, and no
 *  scheme, host or anything that could be taken for one. */
const ROUTE = /^\/(?!\/)[A-Za-z0-9._~\-/?=&%+]{0,500}$/;

/** What a screen may say opens at login. */
const OPEN_AT_LOGIN: readonly unknown[] = ['on', 'off', 'needs-approval', null];

/** Where files given to the launcher came from. */
const VIAS: readonly unknown[] = ['drop', 'dock', 'app'];

/** Methods that take nothing still refuse anything but nothing or `{}`,
 *  so a caller can't hide data in a call that ignores it. */
const none = (raw: unknown): undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    Object.keys(raw).length > 0
  ) {
    throw new Error('Invalid request');
  }
  return undefined;
};

/** A plain object, as a request must be; anything else is refused. */
function object(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Invalid request');
  }
  return raw as Record<string, unknown>;
}

/** A plain object with only these fields, each optional. */
function only(raw: unknown, names: readonly string[]) {
  const given = object(raw);
  if (Object.keys(given).some((name) => !names.includes(name))) {
    throw new Error('Invalid request');
  }
  return given;
}

/** A string of sane length; anything else is refused. */
function text(value: unknown, max = MAX_TEXT): string {
  if (typeof value !== 'string' || value.length > max) {
    throw new Error('Invalid request');
  }
  return value;
}

/** A view's or form's id; the service knows whether one is open. */
const viewIdOf = (value: unknown) => text(value, MAX_ID);

/** A yes or no; anything else is refused. */
function yes(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('Invalid request');
  return value;
}

/** The id of something the core asked its screen. */
const requestIdOf = (value: unknown) => text(value, MAX_REQUEST_ID);

/** A colour scheme's id; which schemes there are is the service's to
 *  know. */
function schemeIdOf(value: unknown): string {
  if (!isSchemeId(value)) throw new Error('Invalid request');
  return value;
}

/** A scheme to save. Only that it is an object is looked at here: the
 *  service checks it whole, and says what is wrong with it. */
function checkSchemeSave(raw: unknown): Params<'launcher.schemes.save'> {
  const { id, scheme } = only(raw, ['id', 'scheme']);
  return {
    ...(id !== undefined && { id: schemeIdOf(id) }),
    scheme: object(
      scheme,
    ) as unknown as Params<'launcher.schemes.save'>['scheme'],
  };
}

/** A scheme to bring in: a file's text or a link, and never both. One a
 *  little too long is still passed on, for the service to say so. */
function checkSchemeImport(raw: unknown): Params<'launcher.schemes.import'> {
  const { text: fileText, link } = only(raw, ['text', 'link']);
  if ((fileText === undefined) === (link === undefined)) {
    throw new Error('Invalid request');
  }
  return link !== undefined
    ? { link: text(link, MAX_SCHEME_TEXT * 2) }
    : { text: text(fileText, MAX_SCHEME_TEXT * 2) };
}

/** A scheme to put in use, which of its sets to use, or both. */
function checkSchemeSwitch(raw: unknown): Params<'launcher.schemes.switch'> {
  const { id, appearance } = only(raw, ['id', 'appearance']);
  if (id === undefined && appearance === undefined) {
    throw new Error('Invalid request');
  }
  if (appearance !== undefined && !isAppearance(appearance)) {
    throw new Error('Invalid request');
  }
  return {
    ...(id !== undefined && { id: schemeIdOf(id) }),
    ...(appearance !== undefined && { appearance }),
  };
}

/** A work session list to save: an object with only a list's fields,
 *  each of sane size. What they hold is checked whole by the service. */
function checkWorkList(raw: unknown): Params<'launcher.workSessions.saveList'> {
  const list = only(only(raw, ['list']).list, [
    'name',
    'mode',
    'apps',
    'sites',
  ]);
  const { apps, sites } = list;
  if (apps !== undefined && (!Array.isArray(apps) || apps.length > 500)) {
    throw new Error('Invalid request');
  }
  if (sites !== undefined && (!Array.isArray(sites) || sites.length > 500)) {
    throw new Error('Invalid request');
  }
  if (JSON.stringify(list).length > MAX_WORK_LIST) {
    throw new Error('Invalid request');
  }
  return {
    list: list as unknown as Params<'launcher.workSessions.saveList'>['list'],
  };
}

/** The ids of files in the tray: each one the core could have made, and
 *  no more than it holds. */
function trayIds(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_TRAY_ITEMS ||
    !value.every(isTrayItemId)
  ) {
    throw new Error('Invalid request');
  }
  return value as string[];
}

/** Something to do with the tray's files, and which, if not all. */
function checkTrayAct(raw: unknown): Params<'launcher.edgeTray.act'> {
  const { action, ids, recipe } = only(raw, ['action', 'ids', 'recipe']);
  if (!isTrayAction(action)) throw new Error('Invalid request');
  // A recipe is named only to run it, and only by its id.
  if ((action === 'recipe') !== (recipe !== undefined)) {
    throw new Error('Invalid request');
  }
  if (recipe !== undefined && !isRecipeId(recipe)) {
    throw new Error('Invalid request');
  }
  return {
    action,
    ...(ids !== undefined && { ids: trayIds(ids) }),
    ...(recipe !== undefined && { recipe }),
  };
}

/** The most a list to save may hold, as JSON. */
const MAX_WORK_LIST = 200_000;

/** A page of Speak to Type's history: before an entry, matching a search,
 *  and no more than a page may hold. */
function checkSpokenPage(raw: unknown): Params<'launcher.speakToType.history'> {
  const { before, query, limit } = only(raw ?? {}, [
    'before',
    'query',
    'limit',
  ]);
  const checked: Params<'launcher.speakToType.history'> = {};
  if (before !== undefined) {
    if (!isSpokenId(before)) throw new Error('Invalid request');
    checked.before = before;
  }
  if (query !== undefined) checked.query = text(query, SPOKEN_QUERY_MAX);
  if (limit !== undefined) {
    if (
      typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > SPOKEN_PAGE_MAX
    ) {
      throw new Error('Invalid request');
    }
    checked.limit = limit;
  }
  return checked;
}

/** A page of the Activity Board's history: after a time, as the page
 *  before said, and at most so many. */
function checkActivityHistory(
  raw: unknown,
): Params<'launcher.activity.history'> {
  const { after, limit } = only(raw ?? {}, ['after', 'limit']);
  if (
    after !== undefined &&
    (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0)
  ) {
    throw new Error('Invalid request');
  }
  if (
    limit !== undefined &&
    (typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > HISTORY_PAGE_MAX)
  ) {
    throw new Error('Invalid request');
  }
  return {
    ...(after !== undefined && { after }),
    ...(limit !== undefined && { limit }),
  };
}

/** The connection a call came on. */
const connection = (ctx: CallContext) => connectionOf(ctx.owner);

/** A search to answer in order: what is typed, and which search this is,
 *  counted up by the face. */
function checkNativeSearch(raw: unknown): Params<'launcher.native.search'> {
  const {
    text: typed,
    seq,
    traceId: sentId,
  } = only(raw, ['text', 'seq', 'traceId']);
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    throw new Error('Invalid request');
  }
  // The service's own check of a search, length and all.
  const { query, traceId } = checkSearch({
    requestId: seq,
    query: typed,
    ...(sentId !== undefined && { traceId: sentId }),
  });
  return { text: query, seq, ...(traceId !== undefined && { traceId }) };
}

/** The answer to a search a later one took the place of: nothing, done,
 *  with a `seq` lower than any a face sends, so that a face that doesn't
 *  know `superseded` drops it as older than what it asked last, even when
 *  it was the face's own `launcher.cancel` that ended it. */
const SUPERSEDED_ANSWER: NativeSearchAnswer = {
  seq: SUPERSEDED_ID,
  part: 0,
  done: true,
  sections: [],
  notes: [],
  aliases: {},
  footers: {},
  secondary: {},
  superseded: true,
};

/** The page's answer to a search a later one took the place of: nothing,
 *  with a `requestId` none of its requests has, for the same reason. */
const SUPERSEDED_SEARCH: SearchResponse = {
  requestId: SUPERSEDED_ID,
  items: [],
  superseded: true,
};

/** What comes of a run, with what ⌘↵ runs on a pushed list's rows and what
 *  their footers say. */
function withViewRows<T extends RunResult | null | { kind: string }>(
  result: T,
  context: FooterContext,
): T {
  if (result && result.kind === 'push' && 'view' in result) {
    return { ...result, view: viewWithRowKeys(result.view, context) };
  }
  return result;
}

/** What a screen chose: the paths, or null for nothing. One answer only. */
function checkChosen(raw: unknown): Params<'launcher.chosen'> {
  const given = only(raw, ['id', 'paths', 'app', 'cancelled']);
  const id = requestIdOf(given.id);
  const answers = ['paths', 'app', 'cancelled'].filter(
    (name) => given[name] !== undefined,
  );
  if (answers.length !== 1) throw new Error('Invalid request');
  if (given.cancelled !== undefined) {
    if (given.cancelled !== true) throw new Error('Invalid request');
    return { id, cancelled: true };
  }
  if (given.app !== undefined) {
    const [app] = checkPaths([given.app]);
    if (path.extname(app) !== '.app') throw new Error('That isn’t an app');
    return { id, app };
  }
  return { id, paths: checkPaths(given.paths) };
}

/** What a screen says of itself: only these, each of its own type. */
function checkContext(raw: unknown): LauncherScreenContext {
  const given = only(raw, [
    'visible',
    'canPaste',
    'pasteReady',
    'trusted',
    'openAtLogin',
    'menuBar',
    'firstPaint',
    'selection',
  ]);
  const context: LauncherScreenContext = {};
  for (const name of [
    'visible',
    'canPaste',
    'pasteReady',
    'trusted',
    'menuBar',
  ] as const) {
    if (given[name] !== undefined) context[name] = yes(given[name]);
  }
  if (given.openAtLogin !== undefined) {
    if (!OPEN_AT_LOGIN.includes(given.openAtLogin)) {
      throw new Error('Invalid request');
    }
    context.openAtLogin =
      given.openAtLogin as LauncherScreenContext['openAtLogin'];
  }
  if (given.firstPaint !== undefined) {
    if (given.firstPaint !== true) throw new Error('Invalid request');
    context.firstPaint = true;
  }
  if (given.selection !== undefined) {
    const { id, text: selected } = only(given.selection, ['id', 'text']);
    context.selection = {
      id: requestIdOf(id),
      text: selected === null ? null : text(selected, MAX_SELECTION),
    };
  }
  return context;
}

type Params<N extends LauncherMethodName> = LauncherMethods[N]['params'];
type Result<N extends LauncherMethodName> = LauncherMethods[N]['result'];

/** One of the contract's methods, typed by it, under `launcher`. */
function launcherMethod<N extends LauncherMethodName>(
  name: N,
  params: (raw: unknown) => Params<N>,
  run: (params: Params<N>, ctx: CallContext) => Result<N> | Promise<Result<N>>,
): Method<unknown, unknown> {
  return defineMethod({
    name,
    scope: 'launcher',
    params,
    run: (ctx, checked) => run(checked, ctx),
  }) as Method<unknown, unknown>;
}

/** Every method of the launcher's service. */
export function launcherMethods({
  service,
  screens,
  ordered = { tools: () => [], toolAction: () => undefined },
  access,
}: LauncherMethodsDeps): Method<unknown, unknown>[] {
  const { settings } = service;
  const now = ordered.now ?? Date.now;
  /** Settings › Launcher as a change left it, told to the screen too. */
  const told = <T extends LauncherSettingsState>(state: T): T => {
    screens.settingsChanged(state);
    return state;
  };
  const toldAsync = async <T extends LauncherSettingsState>(
    state: Promise<T>,
  ): Promise<T> => told(await state);
  /** The service keeps one set of views and one search: a call that uses
   *  them makes them its connection's, and they go when it closes. */
  const views = (ctx: CallContext) => screens.usesViews(connection(ctx));
  const methods = [
    launcherMethod('launcher.state', none, () => service.state()),
    // Each key brings a new search, which takes the place of the one under
    // way: that one stops at once and answers that it was superseded.
    launcherMethod('launcher.search', checkSearch, async (request, ctx) => {
      views(ctx);
      const found = await service.searchLatest(request, (main) => main, {
        signal: ctx.signal,
        connection: connection(ctx),
      });
      return found ?? SUPERSEDED_SEARCH;
    }),
    launcherMethod(
      'launcher.native.search',
      checkNativeSearch,
      async ({ text: query, seq, traceId }, ctx) => {
        views(ctx);
        // Timed from here to the first answer, while the trace is on.
        const trace = service.traceSearch(query, traceId);
        try {
          // Asked of the service as the page asks it; the files it finds
          // later come with its own request's id, which is this search's.
          // While something is held nothing is searched for: only what
          // can be done with it is listed. Put in order only if no later
          // search has taken its place by then.
          const state = service.state();
          const { shown, held } = screens.told();
          const answer = await service.searchLatest(
            { requestId: seq, query: held ? '' : query },
            (main) => {
              const typed =
                held && held.what === 'files' && query.trim()
                  ? service.typed({ requestId: seq, text: query })
                  : null;
              const tools = ordered.tools();
              const at = now();
              return trace.time('order', () =>
                screens.ordered(connection(ctx), seq, seq, (files) =>
                  orderedAnswer({
                    query,
                    now: at,
                    state,
                    tools,
                    main,
                    files,
                    shown,
                    held,
                    typed,
                    toolAction: ordered.toolAction,
                  }),
                ),
              );
            },
            { trace, signal: ctx.signal, connection: connection(ctx) },
          );
          return answer ?? SUPERSEDED_ANSWER;
        } finally {
          trace.sent();
        }
      },
    ),
    launcherMethod('launcher.cancel', none, (_, ctx) => {
      views(ctx);
      service.cancelSearch(connection(ctx));
    }),
    launcherMethod(
      'launcher.searched',
      (raw) => ({ text: text(only(raw, ['text']).text) }),
      ({ text: searched }) => service.searched(searched),
    ),
    // Said by the screen, whose panel it is: it shows or hides.
    launcherMethod('launcher.shown', none, (_, ctx) => {
      views(ctx);
      screens.shown(connection(ctx), true);
      // What the last show was told is gone before this one is told more.
      screens.forgetShow();
      return { kept: service.shown() };
    }),
    launcherMethod('launcher.hidden', none, (_, ctx) => {
      screens.shown(connection(ctx), false);
      screens.forgetShow();
      service.hidden();
    }),
    launcherMethod(
      'launcher.actions',
      (raw) => {
        const request = object(raw);
        text(request.itemId);
        if (request.filter !== undefined) text(request.filter, MAX_ID);
        if (request.submenus !== undefined) yes(request.submenus);
        return request as Params<'launcher.actions'>;
      },
      // Checked again against what was listed this show. The filter is
      // ours: the service is asked for the row's actions alone.
      ({ itemId, filter, submenus, calc }, ctx) => {
        views(ctx);
        const actions: ActionDescriptor[] = service.actions({ itemId, calc });
        // Typing searches every action as one list; sub-menus are for a
        // face that draws them, while nothing is typed.
        if (filter?.trim()) return filterActions(actions, filter);
        return submenus ? foldActions(actions) : actions;
      },
    ),
    launcherMethod(
      'launcher.run',
      (raw) => {
        const request = object(raw);
        text(request.itemId);
        text(request.query);
        return request as unknown as Params<'launcher.run'>;
      },
      // Named only by item id and action; checked again before anything is
      // done (see src/launcher/actions.ts).
      async (request, ctx) => {
        views(ctx);
        const acted = await service.run(request);
        const result = acted.value;
        // What macOS wouldn't let Offlane do is listed first this show.
        if (result.kind === 'done' && result.refused) {
          screens.refused(result.refused);
        }
        return {
          ...acted,
          value: withViewRows(result, screens.rowContext()),
        };
      },
    ),
    launcherMethod('launcher.undo', none, () => service.undo()),
    launcherMethod('launcher.undoNext', none, () => service.undoNext()),
    launcherMethod(
      'launcher.deepLink',
      (raw) => ({ url: text(only(raw, ['url']).url, MAX_ID) }),
      // Read again by the service: anything may have opened it.
      ({ url }) => service.deepLink(url),
    ),
    launcherMethod(
      'launcher.icons',
      (raw) => {
        const { keys } = only(raw, ['keys']);
        if (!Array.isArray(keys)) throw new Error('Not a list of icons');
        return { keys: keys as string[] };
      },
      // Each must be an app in the index (see providers/icons.ts).
      ({ keys }) => service.icons(keys),
    ),
    launcherMethod(
      'launcher.viewSearch',
      (raw) => {
        const { viewId, query, filter } = only(raw, [
          'viewId',
          'query',
          'filter',
        ]);
        return {
          viewId: viewIdOf(viewId),
          query: text(query),
          ...(filter !== undefined && { filter: text(filter, MAX_ID) }),
        };
      },
      async ({ viewId, query, filter }, ctx) => {
        views(ctx);
        return withRowKeys(
          await (service.viewSearch(viewId, query, filter) as
            | Result<'launcher.viewSearch'>
            | Promise<Result<'launcher.viewSearch'>>),
          screens.rowContext(),
        );
      },
    ),
    launcherMethod(
      'launcher.gridSearch',
      (raw) => {
        const { viewId, query, filter } = only(raw, [
          'viewId',
          'query',
          'filter',
        ]);
        return {
          viewId: viewIdOf(viewId),
          query: text(query),
          ...(filter !== undefined && { filter: text(filter, MAX_ID) }),
        };
      },
      async ({ viewId, query, filter }, ctx) => {
        views(ctx);
        return (await service.gridSearch(
          viewId,
          query,
          filter,
        )) as Result<'launcher.gridSearch'>;
      },
    ),
    launcherMethod(
      'launcher.resolveForm',
      (raw) => {
        const { viewId, text: typed } = only(raw, ['viewId', 'text']);
        return { viewId: viewIdOf(viewId), text: text(typed) };
      },
      ({ viewId, text: typed }, ctx) => {
        views(ctx);
        return service.formResolve(viewId, typed) as Promise<
          Result<'launcher.resolveForm'>
        >;
      },
    ),
    launcherMethod(
      'launcher.submitForm',
      (raw) => {
        const { viewId, values } = only(raw, ['viewId', 'values']);
        // What each field may hold is the form's, checked by the service.
        return {
          viewId: viewIdOf(viewId),
          values: object(values) as Params<'launcher.submitForm'>['values'],
        };
      },
      async ({ viewId, values }, ctx) => {
        views(ctx);
        return withViewRows(
          await (service.formSubmit(viewId, values) as Promise<
            Result<'launcher.submitForm'>
          >),
          screens.rowContext(),
        );
      },
    ),
    launcherMethod(
      'launcher.formTool',
      (raw) => {
        const { viewId, tool } = only(raw, ['viewId', 'tool']);
        return { viewId: viewIdOf(viewId), tool: text(tool, MAX_ID) };
      },
      async ({ viewId, tool }, ctx) => {
        views(ctx);
        return withViewRows(
          await (service.formTool(viewId, tool) as Promise<
            Result<'launcher.formTool'>
          >),
          screens.rowContext(),
        );
      },
    ),
    launcherMethod(
      'launcher.hold',
      (raw) => {
        checkHoldItems(raw);
        return raw as Params<'launcher.hold'>;
      },
      // By the ids of rows listed this show, which the service knows.
      (request) => service.holdItems(request),
    ),
    launcherMethod(
      'launcher.holdFiles',
      (raw) => {
        const { paths, add, via, show } = only(raw, [
          'paths',
          'add',
          'via',
          'show',
        ]);
        if (via !== undefined && !VIAS.includes(via)) {
          throw new Error('Invalid request');
        }
        return {
          paths: checkPaths(paths),
          add: yes(add),
          ...(via !== undefined && {
            via: via as NonNullable<Params<'launcher.holdFiles'>['via']>,
          }),
          ...(show !== undefined && { show: yes(show) }),
        };
      },
      // Shown first, the panel is the launcher's screen of the moment, not
      // the caller's: the app gives the Dock's files to whichever it is.
      ({ paths, add, via, show }) =>
        service.holdFiles(paths, add, via ?? 'drop', show ?? false),
    ),
    launcherMethod(
      'launcher.holdLink',
      (raw) => ({ url: text(only(raw, ['url']).url) }),
      // Only a web link is held (see service/intake.ts).
      ({ url }) => service.holdLink(url),
    ),
    launcherMethod('launcher.paste', none, () => service.paste()),
    launcherMethod('launcher.choose', none, () => service.chooseFiles()),
    launcherMethod(
      'launcher.release',
      (raw) => {
        checkRelease(raw);
        return raw as Params<'launcher.release'>;
      },
      (request) => service.release(request),
    ),
    launcherMethod(
      'launcher.dragOut',
      (raw) => ({ id: text(only(raw, ['id']).id) }),
      // A row listed this show, or the hold, by id: never a path.
      ({ id }) => service.dragOut(id),
    ),
    launcherMethod(
      'launcher.saveTargets',
      (raw) => {
        const { row, tool, file, elsewhere } = only(raw, [
          'row',
          'tool',
          'file',
          'elsewhere',
        ]);
        const once = elsewhere !== undefined && { elsewhere: yes(elsewhere) };
        // A file listed for a tool picked first: the tool's id and the
        // listed row's, both together and never with a held row. Whether
        // the row is listed and the tool takes it, the service alone knows.
        if (row === undefined) {
          const toolId = text(tool, MAX_ID);
          const itemId = text(file, MAX_ID);
          if (!TOOL_ID.test(toolId) || !LISTED_FILE_ID.test(itemId)) {
            throw new Error('Invalid request');
          }
          return { tool: toolId, file: itemId, ...once };
        }
        // Only a held row's id; whether it is one of this hold's, the
        // service alone knows.
        if (
          tool !== undefined ||
          file !== undefined ||
          typeof row !== 'string' ||
          !parseHeldRowId(row)
        ) {
          throw new Error('Invalid request');
        }
        return { row, ...once };
      },
      // Only asked: the row isn't claimed, and nothing is held or let go.
      (asked) =>
        'row' in asked
          ? service.heldSaveTargets(asked.row, asked.elsewhere ?? false)
          : service.listedSaveTargets(
              asked.tool,
              asked.file,
              asked.elsewhere ?? false,
            ),
    ),
    launcherMethod('launcher.typed', checkTypedRequest, (request) =>
      service.typed(request),
    ),
    launcherMethod(
      'launcher.jobAction',
      (raw) => {
        const { id, action } = only(raw, ['id', 'action']);
        return {
          id: text(id, MAX_ID),
          action: text(
            action,
            MAX_ID,
          ) as Params<'launcher.jobAction'>['action'],
        };
      },
      // Which runs and actions there are is the service's to check.
      ({ id, action }) => service.jobAction(id, action),
    ),
    launcherMethod(
      'launcher.menu',
      (raw) => {
        const { hotkey } = only(raw, ['hotkey']);
        if (hotkey !== null && !isValidAccelerator(hotkey)) {
          throw new Error('Not a hotkey');
        }
        return { hotkey };
      },
      ({ hotkey }) => service.menu(hotkey),
    ),
    launcherMethod('launcher.nextTimer', none, () => service.nextTimer()),
    launcherMethod('launcher.gauges', none, () => service.gauges()),
    launcherMethod(
      'launcher.gaugeMenu',
      (raw) => {
        const { id } = only(raw, ['id']);
        if (!isGaugeId(id)) throw new Error('Not a gauge');
        return { id };
      },
      // Only a gauge this Mac can show has a menu: the service checks.
      ({ id }) => service.gaugeMenu(id),
    ),
    launcherMethod('launcher.testConnection', none, () =>
      service.testConnection(),
    ),
    launcherMethod('launcher.brightness', none, () => service.brightness()),
    launcherMethod('launcher.microphones', none, () => service.microphones()),
    launcherMethod(
      'launcher.setBrightness',
      (raw) => {
        const { id, brightness, contrast } = only(raw, [
          'id',
          'brightness',
          'contrast',
        ]);
        if (!isDisplayId(id)) throw new Error('Not a display');
        if (brightness === undefined && contrast === undefined) {
          throw new Error('Invalid request');
        }
        if (brightness !== undefined && !isPercent(brightness)) {
          throw new Error('Not a brightness');
        }
        if (contrast !== undefined && !isPercent(contrast)) {
          throw new Error('Not a contrast');
        }
        return {
          id,
          ...(brightness !== undefined && { brightness }),
          ...(contrast !== undefined && { contrast }),
        };
      },
      // Only a display connected and answering is set: the service checks.
      ({ id, ...change }) => service.setBrightness(id, change),
    ),
    launcherMethod(
      'launcher.activity.watch',
      (raw) => ({ on: yes(only(raw, ['on']).on) }),
      // The board is its connection's, and closes when it does.
      ({ on }, ctx) => service.activityWatch(connection(ctx), on),
    ),
    launcherMethod(
      'launcher.activity.history',
      checkActivityHistory,
      ({ after, limit }) => service.activityHistory(after, limit),
    ),
    launcherMethod(
      'launcher.cancelTimer',
      (raw) => ({ id: text(only(raw, ['id']).id, MAX_ID) }),
      // Only a timer the scheduler has is cancelled.
      ({ id }) => service.cancelTimer(id),
    ),
    launcherMethod(
      'launcher.readAloud',
      (raw) => ({ text: text(only(raw, ['text']).text, MAX_READ_CHARS) }),
      ({ text: given }) => service.readAloud(given),
    ),
    launcherMethod('launcher.pauseClipboard', none, () =>
      service.pauseClipboard(),
    ),
    launcherMethod('launcher.resumeClipboard', none, () =>
      service.resumeClipboard(),
    ),
    launcherMethod(
      'launcher.holdHistory',
      (raw) => ({ on: yes(only(raw, ['on']).on) }),
      ({ on }) => service.holdHistory(on),
    ),

    // The launcher's screen: it says it is one, and answers what it is asked.
    launcherMethod('launcher.attach', none, (_, ctx) => {
      const from = connection(ctx);
      // The app's own screen in its process attaches directly, and is told
      // by its face, never by events the hub would hand to the app whole.
      if (from === LOCAL_CONNECTION) {
        throw new Error('This screen attaches in its own process.');
      }
      // Which launcher it is follows from who connected, never from what
      // it says of itself.
      screens.attachConnection(
        from,
        ctx.principal.kind === 'launcher' ? 'native' : 'classic',
      );
    }),
    // The connection stops being a screen and stays open. The screen in the
    // app's own process never attached by method, so it has nothing here to
    // let go of.
    launcherMethod('launcher.detach', none, (_, ctx) =>
      screens.detachConnection(connection(ctx)),
    ),
    launcherMethod(
      'launcher.hotkeyResult',
      (raw) => {
        const { id, ok } = only(raw, ['id', 'ok']);
        return { id: requestIdOf(id), ok: yes(ok) };
      },
      ({ id, ok }, ctx) => screens.hotkeyResult(connection(ctx), id, ok),
    ),
    launcherMethod(
      'launcher.hotkeyPressed',
      (raw) => {
        const { accelerator } = only(raw, ['accelerator']);
        if (!isValidAccelerator(accelerator)) throw new Error('Not a hotkey');
        return { accelerator };
      },
      // Only one the screen was asked to take, and was given, runs.
      ({ accelerator }, ctx) =>
        screens.hotkeyPressed(connection(ctx), accelerator),
    ),
    launcherMethod(
      'launcher.overlayPressed',
      (raw) => {
        const { id, itemId } = only(raw, ['id', 'itemId']);
        const overlay = overlayIdOf(id);
        if (overlay === null) throw new Error('Not an overlay');
        if (itemId === null) return { id: overlay, itemId: null };
        const row = overlayIdOf(itemId);
        if (row === null) throw new Error('Not a row of an overlay');
        return { id: overlay, itemId: row };
      },
      // Only one the screen was asked to show, that takes clicks, and on a
      // row it lists, does anything.
      ({ id, itemId }, ctx) =>
        screens.overlayPressed(connection(ctx), id, itemId),
    ),
    launcherMethod(
      'launcher.overlayInput',
      (raw) => {
        const { id, input } = only(raw, ['id', 'input']);
        const overlay = overlayIdOf(id);
        if (overlay === null) throw new Error('Not an overlay');
        const read = readGridInput(input);
        if (read === null) throw new Error('Not a key or a drag on a grid');
        return { id: overlay, input: read };
      },
      // Only a grid the screen was asked to show takes it.
      ({ id, input }, ctx) => screens.overlayInput(connection(ctx), id, input),
    ),
    launcherMethod('launcher.chosen', checkChosen, (chosen, ctx) =>
      screens.chosen(
        connection(ctx),
        chosen.id,
        chosen.paths ?? (chosen.app !== undefined ? [chosen.app] : null),
      ),
    ),
    launcherMethod('launcher.context', checkContext, (context, ctx) =>
      screens.context(connection(ctx), context),
    ),
    launcherMethod(
      'launcher.carriedOut',
      (raw) => {
        const { id, ok } = only(raw, ['id', 'ok']);
        return { id: requestIdOf(id), ok: yes(ok) };
      },
      ({ id, ok }, ctx) => screens.carriedOut(connection(ctx), id, ok),
    ),
    launcherMethod(
      'launcher.pillOf',
      (raw) => ({ runId: text(only(raw, ['runId']).runId, MAX_ID) }),
      ({ runId }) => service.pillOf(runId),
    ),
    launcherMethod(
      'launcher.windowActions',
      (raw) => {
        const { given } = only(raw, ['given']);
        if (!Array.isArray(given)) throw new Error('Nothing was given');
        return { given };
      },
      // Each file is checked by the service: a path, a token it handed
      // out, or a run's output by its own records.
      ({ given }) => service.windowActions(given),
    ),
    launcherMethod(
      'launcher.launcherPaths',
      (raw) => only(raw, ['files', 'jobs']) as Params<'launcher.launcherPaths'>,
      // Checked as windowActions' files are, and runs by their ids.
      (request) => service.launcherPaths(request),
    ),
    launcherMethod(
      'launcher.say',
      (raw) => ({ note: text(only(raw, ['note']).note, MAX_NOTE) }),
      ({ note }) => service.say(note),
    ),
    launcherMethod(
      'launcher.fileAccess',
      (raw) => {
        const choice = checkFileAccessChoice(only(raw, ['choice']).choice);
        if (!choice) throw new Error('Not one of its buttons');
        return { choice };
      },
      ({ choice }) => service.fileAccess(choice),
    ),
    launcherMethod(
      'launcher.openPage',
      (raw) => {
        const { route } = only(raw, ['route']);
        if (typeof route !== 'string' || !ROUTE.test(route)) {
          throw new Error('Not a page of Offlane');
        }
        return { route };
      },
      ({ route }) => service.openPage(route),
    ),
    launcherMethod(
      'launcher.showItem',
      (raw) => {
        const { itemId, chooseFolder } = only(raw, ['itemId', 'chooseFolder']);
        return {
          itemId: text(itemId, MAX_ID),
          ...(chooseFolder !== undefined && {
            chooseFolder: yes(chooseFolder),
          }),
        };
      },
      // Whose item it is, and whether it is there, is the service's to
      // know. Shown on the launcher's screen, never with this call's views:
      // the caller may be another of the app's pages.
      ({ itemId, chooseFolder }) =>
        service.showItem(itemId, chooseFolder === true),
    ),

    launcherMethod('launcher.settings.get', none, () => settings.state()),
    launcherMethod('launcher.settings.set', checkPatch, (patch) =>
      toldAsync(settings.set(patch)),
    ),
    launcherMethod('launcher.settings.resetLearning', none, () =>
      settings.resetLearning(),
    ),
    launcherMethod('launcher.settings.resetDatabase', none, () =>
      toldAsync(settings.resetDatabase()),
    ),
    launcherMethod(
      'launcher.bindings.remove',
      (raw) => ({ itemId: text(only(raw, ['itemId']).itemId) }),
      ({ itemId }) => told(settings.removeBinding(itemId)),
    ),
    launcherMethod(
      'launcher.keys.get',
      (raw) => {
        const from = checkFrom(only(raw ?? {}, ['from']).from);
        if (from === null) throw new Error('Invalid request');
        return { from };
      },
      ({ from }) => settings.keys(from),
    ),
    launcherMethod(
      'launcher.keys.set',
      (raw) => {
        const { itemId, alias, hotkey } = only(raw, [
          'itemId',
          'alias',
          'hotkey',
        ]);
        /** A part to change: left out, null to remove it, or text. */
        const part = (value: unknown) =>
          value === undefined || value === null ? value : text(value, 100);
        return {
          itemId: text(itemId, MAX_ID),
          alias: part(alias),
          hotkey: part(hotkey),
        };
      },
      async (change) => {
        const changed = await settings.setKeys(change);
        // The launcher's own hotkey may be another now.
        screens.settingsChanged(settings.state());
        return changed;
      },
    ),
    launcherMethod(
      'launcher.pins.remove',
      (raw) => ({ id: text(only(raw, ['id']).id, MAX_ID) }),
      ({ id }) => told(settings.removePin(id)),
    ),
    launcherMethod('launcher.excludedApps.add', none, () =>
      toldAsync(settings.addExcludedApp()),
    ),
    launcherMethod(
      'launcher.excludedApps.remove',
      (raw) => ({ bundleId: text(only(raw, ['bundleId']).bundleId, 255) }),
      ({ bundleId }) => told(settings.removeExcludedApp(bundleId)),
    ),
    launcherMethod('launcher.lastWindowApps.add', none, () =>
      toldAsync(settings.addLastWindowApp()),
    ),
    launcherMethod(
      'launcher.lastWindowApps.remove',
      (raw) => ({ bundleId: text(only(raw, ['bundleId']).bundleId, 255) }),
      ({ bundleId }) => told(settings.removeLastWindowApp(bundleId)),
    ),
    launcherMethod(
      'launcher.permissions.request',
      (raw) => {
        const { name } = only(raw, ['name']);
        const known = PERMISSIONS.find((one) => one === name);
        if (!known) throw new Error('Not a permission');
        return { name: known as Permission };
      },
      ({ name }) => settings.requestPermission(name),
    ),
    launcherMethod(
      'launcher.walkthrough.next',
      (raw) => {
        const { from } = only(raw, ['from']);
        if (!isWalkStep(from)) throw new Error('Not a step');
        return { from };
      },
      ({ from }) => service.walkthroughNext(from),
    ),
    launcherMethod('launcher.walkthrough.skip', none, () =>
      service.walkthroughSkip(),
    ),
    launcherMethod('launcher.schemes.list', none, () => service.schemes.view()),
    launcherMethod('launcher.schemes.save', checkSchemeSave, ({ id, scheme }) =>
      service.schemes.save(id, scheme),
    ),
    launcherMethod(
      'launcher.schemes.delete',
      (raw) => ({ id: schemeIdOf(only(raw, ['id']).id) }),
      // Only one of the person's own goes, which the service knows.
      ({ id }) => service.schemes.remove(id),
    ),
    launcherMethod('launcher.schemes.import', checkSchemeImport, (from) =>
      // Read whole by the service: anything may have made it.
      service.schemes.importFrom(
        from.link !== undefined ? { link: from.link } : { text: from.text },
      ),
    ),
    launcherMethod('launcher.schemes.switch', checkSchemeSwitch, (to) =>
      service.schemes.switchTo(to),
    ),
    launcherMethod('launcher.scripts.openFolder', none, async () => {
      const opened = await settings.openScriptsFolder();
      told(opened.value);
      return opened;
    }),
    launcherMethod('launcher.scripts.chooseFolder', none, () =>
      toldAsync(settings.chooseScriptsFolder()),
    ),
    launcherMethod('launcher.scripts.turnOff', none, () =>
      toldAsync(settings.turnOffScripts()),
    ),
    launcherMethod('launcher.scripts.moveToFolder', none, () =>
      toldAsync(settings.moveScriptsToFolder()),
    ),
    launcherMethod('launcher.fileIndex.addFolder', none, () =>
      toldAsync(settings.addIndexFolder()),
    ),
    launcherMethod(
      'launcher.fileIndex.removeFolder',
      (raw) => ({ folder: text(only(raw, ['folder']).folder, 1024) }),
      ({ folder }) => told(settings.removeIndexFolder(folder)),
    ),
    launcherMethod('launcher.fileIndex.lookAgain', none, () =>
      toldAsync(settings.lookAgainForFiles()),
    ),
    launcherMethod('launcher.fileIndex.delete', none, () =>
      toldAsync(settings.deleteFileIndex()),
    ),
    launcherMethod('launcher.speakToType.history', checkSpokenPage, (page) =>
      service.speakHistory.page(page),
    ),
    launcherMethod(
      'launcher.speakToType.remove',
      (raw) => {
        const { id } = only(raw, ['id']);
        if (!isSpokenId(id)) throw new Error('Invalid request');
        return { id };
      },
      async ({ id }) => ({ removed: await service.speakHistory.remove(id) }),
    ),
    launcherMethod('launcher.speakToType.clearHistory', none, () =>
      service.speakHistory.clear(),
    ),
    launcherMethod('launcher.speakToType.stats', none, () =>
      service.speakHistory.stats(),
    ),
    launcherMethod('launcher.speakToType.clearStats', none, () =>
      service.speakHistory.clearStats(),
    ),
    launcherMethod('launcher.workSessions.state', none, () =>
      service.workSessions.state(),
    ),
    launcherMethod(
      'launcher.workSessions.saveList',
      checkWorkList,
      ({ list }) => {
        // Read whole by the service: anything may have made it.
        service.workSessions.saveList(list);
        return service.workSessions.state();
      },
    ),
    launcherMethod(
      'launcher.workSessions.deleteList',
      (raw) => ({ name: text(only(raw, ['name']).name, 200) }),
      ({ name }) => {
        service.workSessions.deleteList(name);
        return service.workSessions.state();
      },
    ),
    launcherMethod(
      'launcher.workSessions.history',
      (raw) => {
        const { before } = only(raw ?? {}, ['before']);
        if (
          before !== undefined &&
          (!Number.isSafeInteger(before) || (before as number) < 0)
        ) {
          throw new Error('Invalid request');
        }
        return before === undefined ? {} : { before: before as number };
      },
      ({ before }) => service.workSessions.history(before),
    ),
    launcherMethod('launcher.workSessions.clearHistory', none, () => {
      service.workSessions.forgetHistory();
      return service.workSessions.state();
    }),
    launcherMethod('launcher.edgeTray.state', none, () =>
      service.edgeTray.state(),
    ),
    launcherMethod(
      'launcher.edgeTray.add',
      // Whole paths, checked again by the tray, which looks at each.
      (raw) => ({ paths: checkPaths(only(raw, ['paths']).paths) }),
      ({ paths }) => service.edgeTray.add(paths),
    ),
    launcherMethod(
      'launcher.edgeTray.remove',
      (raw) => ({ ids: trayIds(only(raw, ['ids']).ids) }),
      ({ ids }) => service.edgeTray.remove(ids),
    ),
    launcherMethod('launcher.edgeTray.clear', none, () =>
      service.edgeTray.clear(),
    ),
    launcherMethod(
      'launcher.edgeTray.act',
      checkTrayAct,
      // A recipe is passed on only where one is named.
      ({ action, ids, recipe }) =>
        recipe === undefined
          ? service.edgeTray.act(action, ids)
          : service.edgeTray.act(action, ids, recipe),
    ),
    launcherMethod('launcher.edgeTray.zones', none, () =>
      service.edgeTray.zones(),
    ),
    ...accessMethods(access),
  ];
  // Each call is a run of the connection it came on: what it asks of a
  // screen goes to that connection's own, if it is one, never to another
  // attached since. Attaching and detaching are the exceptions: they make
  // the screen and unmake it.
  return methods.map((method) =>
    method.name === 'launcher.attach' || method.name === 'launcher.detach'
      ? method
      : defineMethod({
          ...method,
          run: (ctx, params) =>
            screens.runFor(connection(ctx), () => method.run(ctx, params)),
        }),
  );
}

/** Adds the launcher's methods to `registry`. */
export function addLauncherMethods(
  registry: Registry,
  deps: LauncherMethodsDeps,
): void {
  for (const method of launcherMethods(deps)) registry.add(method);
}
