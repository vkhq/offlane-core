// A stand-in for the launcher's service, for the tests of its methods and
// of the channels that call them.
import type {
  LauncherMethodsService,
  LauncherScreenMethods,
} from '../../../src/methods/launcher';
import { type FilesFound, NO_CONTEXT } from '../../../src/launcher/ordered';
import { NO_TRACE } from '../../../src/launcher/trace';
import type { SearchResponse } from '../../../shared/launcher/types';

/** A service that answers each call with something plain, and keeps what
 *  it was asked, in order. */
export function fakeLauncherService() {
  const calls: { name: string; args: unknown[] }[] = [];
  const answer =
    (name: string, value: unknown = undefined) =>
    (...args: unknown[]) => {
      calls.push({ name, args });
      return typeof value === 'function' ? value(...args) : value;
    };
  const acted = (value: unknown) => ({
    value,
    effects: [{ kind: 'toast', text: 'Done' }],
  });
  const state = { enabled: true };
  const keysPage = { rows: [], total: 0, suggestions: [], systemKnown: true };
  const schemes = { schemes: [], chosen: 'offlane', appearance: 'dark' };
  const saved = { view: schemes, id: 'custom-1' };
  const none = { sessions: 0, completed: 0, worked: 0 };
  const nothingSpoken = { words: 0, goes: 0, ms: 0 };
  const speakStats = {
    today: nothingSpoken,
    week: nothingSpoken,
    all: nothingSpoken,
    days: [],
    perMinute: null,
  };
  const work = {
    running: null,
    lists: [],
    totals: { today: none, week: none, all: none },
  };
  const tray = { items: [], full: false };
  const service = {
    state: answer('state', {
      enabledExternal: [],
      ready: ['compress-video'],
      cantRun: {},
      frecency: {},
      affinity: {},
      aliases: {},
      quicklinks: [],
      locale: 'en-GB',
      numbers: { decimal: '.', group: ',', locale: 'en-GB' },
      clipboardHistory: false,
      pins: { pinned: [], hidden: [] },
      returnOnFile: 'open',
      confirmMs: 2000,
      moveKeys: { ctrlNP: true, ctrlJK: false },
      past: [],
      hints: [],
      walkthrough: null,
    }),
    // Kept as a search, with the trace it was handed; never superseded.
    searchLatest: async <T>(
      request: unknown,
      then: (found: SearchResponse) => T,
      options: { trace?: unknown } = {},
    ) => {
      const args = options.trace ? [request, options.trace] : [request];
      calls.push({ name: 'search', args });
      return then({
        requestId: (request as { requestId: number }).requestId,
        items: [],
      });
    },
    // Not kept among the calls: the trace is off in tests.
    traceSearch: () => NO_TRACE,
    cancelSearch: answer('cancelSearch'),
    dropViews: answer('dropViews'),
    searched: answer('searched'),
    shown: answer('shown'),
    hidden: answer('hidden'),
    actions: answer('actions', []),
    run: answer('run', async () => acted({ kind: 'done', hide: true })),
    undo: answer('undo', async () => 'Moved 1 file to the Trash'),
    undoNext: answer('undoNext', () => ({
      what: 'run',
      runId: 'r1',
      until: 1_000_000,
    })),
    deepLink: answer('deepLink', async () => {}),
    icons: answer('icons', async () => ({ a: 'data:image/png;base64,AA==' })),
    viewSearch: answer('viewSearch', async () => []),
    gridSearch: answer('gridSearch', async () => []),
    formResolve: answer('formResolve', async () => ({})),
    formSubmit: answer('formSubmit', async () => ({ kind: 'done' })),
    formTool: answer('formTool', async () => ({ kind: 'done' })),
    holdItems: answer('holdItems', async () => null),
    holdFiles: answer('holdFiles', async () => null),
    holdLink: answer('holdLink'),
    paste: answer('paste', async () => ({ held: false })),
    chooseFiles: answer('chooseFiles', async () => {}),
    release: answer('release'),
    dragOut: answer('dragOut', () => ({
      value: undefined,
      effects: [{ kind: 'dragOut', files: ['/Users/someone/a.mp4'] }],
    })),
    heldSaveTargets: answer('heldSaveTargets', async () => ({
      items: [{ input: { held: 0, name: 'a.mp4' }, to: 'beside' as const }],
      summary: 'beside' as const,
    })),
    listedSaveTargets: answer('listedSaveTargets', async () => ({
      items: [{ input: { held: 0, name: 'a.mp4' }, to: 'beside' as const }],
      summary: 'beside' as const,
    })),
    typed: answer('typed', (request: { requestId: number; text: string }) => ({
      ...request,
      holdId: null,
      rows: [],
    })),
    jobAction: answer('jobAction', async () => acted({})),
    menu: answer('menu', (hotkey: string | null) => ({
      hotkey,
      outputs: [],
      downloads: [],
      timers: [],
      clipboard: 'off',
    })),
    nextTimer: answer('nextTimer', null),
    gauges: answer('gauges', () => []),
    gaugeMenu: answer('gaugeMenu', async (id: string) => ({
      id,
      title: 'CPU',
      lines: [],
      apps: [],
    })),
    testConnection: answer('testConnection'),
    activityWatch: answer('activityWatch', null),
    activityHistory: answer('activityHistory', () => ({
      samples: [],
      next: null,
    })),
    brightness: answer('brightness', () => []),
    microphones: answer('microphones', () => [{ uid: 'mic', name: 'Mic' }]),
    setBrightness: answer('setBrightness'),
    cancelTimer: answer('cancelTimer'),
    readAloud: answer('readAloud', async () => ({ note: null })),
    pauseClipboard: answer('pauseClipboard'),
    resumeClipboard: answer('resumeClipboard'),
    holdHistory: answer('holdHistory'),
    pillOf: answer('pillOf', null),
    windowActions: answer('windowActions', async () => ({ rows: [] })),
    launcherPaths: answer('launcherPaths', async () => []),
    say: answer('say'),
    fileAccess: answer('fileAccess', async () => acted({ next: 'files' })),
    openPage: answer('openPage', async () => acted(undefined)),
    showItem: answer('showItem', async () => ({ shown: true })),
    walkthroughNext: answer('walkthroughNext', null),
    walkthroughSkip: answer('walkthroughSkip'),
    schemes: {
      view: answer('schemes.view', schemes),
      save: answer('schemes.save', saved),
      remove: answer('schemes.remove', schemes),
      importFrom: answer('schemes.importFrom', saved),
      switchTo: answer('schemes.switchTo', schemes),
    },
    speakHistory: {
      page: answer('speakHistory.page', { entries: [], more: false }),
      remove: answer('speakHistory.remove', true),
      clear: answer('speakHistory.clear'),
      stats: answer('speakHistory.stats', speakStats),
      clearStats: answer('speakHistory.clearStats', speakStats),
    },
    workSessions: {
      state: answer('workSessions.state', work),
      saveList: answer('workSessions.saveList'),
      deleteList: answer('workSessions.deleteList'),
      history: answer('workSessions.history', { sessions: [], more: false }),
      forgetHistory: answer('workSessions.forgetHistory'),
    },
    edgeTray: {
      state: answer('edgeTray.state', async () => tray),
      add: answer('edgeTray.add', async () => tray),
      remove: answer('edgeTray.remove', async () => tray),
      clear: answer('edgeTray.clear', async () => tray),
      act: answer('edgeTray.act', async () => acted(undefined)),
      zones: answer('edgeTray.zones', []),
    },
    settings: {
      state: answer('settings.state', state),
      set: answer('settings.set', async () => state),
      resetLearning: answer('settings.resetLearning'),
      resetDatabase: answer('settings.resetDatabase', async () => state),
      removeBinding: answer('settings.removeBinding', state),
      keys: answer('settings.keys', async () => keysPage),
      setKeys: answer('settings.setKeys', async () => ({ page: keysPage })),
      removePin: answer('settings.removePin', state),
      addExcludedApp: answer('settings.addExcludedApp', async () => state),
      removeExcludedApp: answer('settings.removeExcludedApp', state),
      addLastWindowApp: answer('settings.addLastWindowApp', async () => state),
      removeLastWindowApp: answer('settings.removeLastWindowApp', state),
      requestPermission: answer('settings.requestPermission', async () =>
        acted(undefined),
      ),
      openScriptsFolder: answer('settings.openScriptsFolder', async () =>
        acted(state),
      ),
      chooseScriptsFolder: answer(
        'settings.chooseScriptsFolder',
        async () => state,
      ),
      turnOffScripts: answer('settings.turnOffScripts', async () => state),
      moveScriptsToFolder: answer(
        'settings.moveScriptsToFolder',
        async () => state,
      ),
      addIndexFolder: answer('settings.addIndexFolder', async () => state),
      removeIndexFolder: answer('settings.removeIndexFolder', state),
      lookAgainForFiles: answer(
        'settings.lookAgainForFiles',
        async () => state,
      ),
      deleteFileIndex: answer('settings.deleteFileIndex', async () => state),
    },
  } as unknown as LauncherMethodsService;
  const screens: LauncherScreenMethods = {
    attachConnection: answer('screens.attachConnection'),
    detachConnection: answer('screens.detachConnection'),
    shown: answer('screens.shown'),
    hotkeyResult: answer('screens.hotkeyResult'),
    hotkeyPressed: answer('screens.hotkeyPressed'),
    overlayPressed: answer('screens.overlayPressed'),
    overlayInput: answer('screens.overlayInput'),
    chosen: answer('screens.chosen'),
    context: answer('screens.context'),
    carriedOut: answer('screens.carriedOut'),
    settingsChanged: answer('screens.settingsChanged'),
    usesViews: answer('screens.usesViews'),
    told: answer('screens.told', () => ({
      shown: { ...NO_CONTEXT },
      held: null,
    })),
    forgetShow: answer('screens.forgetShow'),
    refused: answer('screens.refused'),
    // Read, not told: kept out of the calls, as it changes nothing.
    rowContext: () => ({ frontApp: null, returnOnFile: 'open' as const }),
    // A run is the service's own call, as the method made it.
    runFor: <T>(_connection: string, fn: () => T) => fn(),
    ordered: answer(
      'screens.ordered',
      (
        _connection: string,
        seq: number,
        _requestId: number,
        answer: (files: FilesFound) => object,
      ) => ({ seq, part: 0, ...answer({ items: [], done: true }) }),
    ),
  } as LauncherScreenMethods;
  return { service, screens, calls };
}
