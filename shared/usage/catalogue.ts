// SPDX-License-Identifier: GPL-3.0-or-later
// Everything Offlane may tell Google Analytics once a person has agreed to
// share anonymous usage data, and nothing else: the name of each event and,
// for each value it carries, the whole list of what that value may be. It
// is kept here, in the open, so that anyone can read what is sent.
//
// Every value is a name from a fixed list: a tool, a command, a choice.
// There is no value made of text, so a file's name, a path, a link, what
// was searched for or copied, and an error's words have nowhere to go.
// check.ts drops whatever isn't listed here.
//
// No Electron, Node or React imports, so the app's pages and the unit tests
// load it.
import { ENGINES } from '../engines';
import { APP_COMMANDS } from '../launcher/commands';
import { settingItems } from '../launcher/settingsPanes';
import { toolkitIds } from '../toolkits';
import { catalog } from '../tools/catalog';
import { DURATIONS } from './buckets';

/** The catalogue's version: raised when an event or a value changes what it
 *  means, so that reports can tell the old from the new. */
export const CATALOGUE_VERSION = 1;

/** One value of an event, and all it may be. */
export type ParamSpec = {
  values: readonly string[];
  /** It may be left out. */
  optional?: true;
  /** What a value off the list becomes, where the event is still worth
   *  counting without it. Without this, such a value drops the event. */
  otherwise?: string;
};

/** One event: when it happens, who may report it, and what it carries. */
export type EventSpec = {
  when: string;
  /** `app` for what only the desktop app sees, which it reports to the
   *  core; `core` for what the core sees itself, which no client may
   *  report. */
  from: 'app' | 'core';
  params: Readonly<Record<string, ParamSpec>>;
};

/** A value that is one of these. The list is kept as it is written, so the
 *  types name each choice. */
const oneOf = <const T extends readonly string[]>(...values: T) => ({ values });

/** A value that is one of a list made elsewhere, such as the tools' ids. */
const listed = (values: readonly string[]) => ({ values });

/** Which launcher a person uses: the one drawn by the app, or the native
 *  one. */
export const LAUNCHER_KINDS = ['classic', 'native'] as const;

/**
 * Where an event came from: the main window, one of the two launchers, or
 * the core itself (a run finishing with nothing on screen). The core works
 * it out from who is connected; a caller can't say it.
 */
export const FACES = ['window', ...LAUNCHER_KINDS, 'core'] as const;

export type Face = (typeof FACES)[number];

/**
 * What the core adds to every event: the session it belongs to, the time
 * the person spent since the one before, and the face. They are numbers the
 * core counts and a name from the list above, so they aren't in the lists
 * below, and an event that arrives carrying one is dropped.
 */
export const COMMON_PARAMS = [
  'session_id',
  'engagement_time_msec',
  'face',
] as const;

/** Every tool's id, from the tools themselves. */
export const TOOL_IDS: readonly string[] = catalog.map(
  ({ manifest }) => manifest.id,
);

/** How a run ended. Why one failed is never sent. */
const OUTCOMES = ['done', 'failed', 'cancelled'] as const;

/** The kinds of row the launcher runs. Only the kind is sent for a row the
 *  person made or that names something of theirs. */
export const ITEM_KINDS = [
  'tool',
  'command',
  'app',
  'setting',
  'quicklink',
  'script',
  'file',
  'clip',
  'other',
] as const;

export type ItemKind = (typeof ITEM_KINDS)[number];

/**
 * The launcher rows whose id may be sent, each with its kind: Offlane's
 * tools and commands and macOS's settings panes, which are the same on
 * every Mac. An app, a file, a quicklink, a script, a snippet or a copy is
 * the person's own, so it has no id here and only its kind is sent.
 */
export const ITEM_IDS: ReadonlyMap<string, ItemKind> = new Map<
  string,
  ItemKind
>([
  ...TOOL_IDS.map((id) => [`tool:${id}`, 'tool'] as const),
  ...APP_COMMANDS.map(({ id }) => [id, 'command'] as const),
  ...settingItems.map(({ id }) => [id, 'setting'] as const),
]);

/** The scheme and host every screen's address begins with. It names no
 *  website: nothing is fetched from it. */
export const PAGE_ORIGIN = 'app://offlane';

/** The main window's screens that aren't a tool, each with its fixed name.
 *  An address never has a part taken from a file, a job or a search. */
const SCREENS: readonly (readonly [path: string, title: string])[] = [
  ['/', 'Home'],
  ['/history', 'History'],
  ['/settings', 'Settings'],
  ['/settings/launcher', 'Settings › Launcher'],
  ['/settings/toolkits', 'Settings › Toolkits'],
  ['/settings/storage', 'Settings › Storage'],
  ['/settings/background', 'Settings › Background'],
  ['/settings/connected', 'Settings › Connected Apps'],
  ['/settings/privacy', 'Settings › Privacy'],
];

/** Every screen of the main window: its address, and the name that goes
 *  with it. A tool's screen is named as the tool is. */
export const PAGES: ReadonlyMap<string, string> = new Map<string, string>([
  ...SCREENS.map(([path, title]) => [PAGE_ORIGIN + path, title] as const),
  ...catalog.map(
    ({ manifest }) =>
      [`${PAGE_ORIGIN}/tools/${manifest.id}`, manifest.name] as const,
  ),
]);

const ON_OFF = ['true', 'false'] as const;

/** What is sent for a value that isn't one of a setting's choices: that it
 *  changed, and not what to. */
export const CHANGED = 'changed';

/**
 * The settings whose changes are counted, each with the values that may be
 * sent. A setting that holds something of the person's (a folder, a proxy,
 * the browser signed in with, a hotkey's keys, the apps left alone) either
 * isn't here or has no values, so only that it changed is sent.
 */
export const TRACKED_SETTINGS = {
  prefer_compatible: ON_OFF,
  embed_metadata: ON_OFF,
  max_concurrent: [],
  launcher_enabled: ON_OFF,
  launcher_kind: LAUNCHER_KINDS,
  launcher_hotkey: [],
  launcher_open_at_login: ON_OFF,
  launcher_show_in_menu_bar: ON_OFF,
  launcher_show_on: ['cursor', 'main', 'key-window'],
  launcher_use_finder_selection: ON_OFF,
  launcher_notify_runs: ON_OFF,
  launcher_return_on_file: ['open', 'actions'],
  launcher_save_results: ['folder', 'beside'],
  launcher_confirm_seconds: ['2', '5'],
  launcher_clipboard_history: ON_OFF,
} as const satisfies Record<string, readonly string[]>;

export type TrackedSetting = keyof typeof TRACKED_SETTINGS;

const settingNames = Object.keys(TRACKED_SETTINGS) as TrackedSetting[];

/** Toolkits and the engines that are downloaded: what can be installed,
 *  removed or updated. macOS's own engines are never any of those. */
const INSTALLABLE_IDS: readonly string[] = [
  ...toolkitIds,
  ...ENGINES.filter(({ kind }) => kind === 'download').map(({ id }) => id),
];

/** Every event, with every value it may carry. */
export const EVENTS = {
  usage_on: {
    when: 'The person turns on sharing anonymous usage data.',
    from: 'core',
    params: {},
  },
  desktop_loaded: {
    when: 'The app has started.',
    from: 'app',
    params: {
      start: oneOf('user', 'login', 'link', 'files'),
      launcher_kind: oneOf(...LAUNCHER_KINDS),
    },
  },
  core_started: {
    when: 'The core has started.',
    from: 'core',
    params: { start: oneOf('login', 'app', 'restart') },
  },
  window_shown: {
    when: 'The main window opens or comes forward.',
    from: 'app',
    params: { via: oneOf('dock', 'menu_bar', 'launcher', 'link', 'start') },
  },
  page_view: {
    when: 'A screen of the main window shows.',
    from: 'app',
    params: {
      page_location: listed([...PAGES.keys()]),
      page_title: listed([...new Set(PAGES.values())]),
    },
  },
  tool_opened: {
    when: 'A tool opens in the main window.',
    from: 'app',
    params: {
      tool_id: listed(TOOL_IDS),
      via: oneOf(
        'home',
        'sidebar',
        'search',
        'launcher',
        'link',
        'drop',
        'history',
      ),
    },
  },
  tool_run: {
    when: 'A tool run ends.',
    from: 'core',
    params: {
      tool_id: listed(TOOL_IDS),
      source: oneOf(
        'window',
        'launcher',
        'hotkey',
        'finder',
        'link',
        'mcp',
        'cli',
      ),
      outcome: oneOf(...OUTCOMES),
      duration: oneOf(...DURATIONS),
    },
  },
  launcher_shown: {
    when: 'The launcher panel shows.',
    from: 'core',
    params: { via: oneOf('hotkey', 'menu_bar', 'dock', 'window') },
  },
  launcher_item_run: {
    when: 'A row is run from the launcher.',
    from: 'core',
    params: {
      item_kind: oneOf(...ITEM_KINDS),
      item_id: { ...listed([...ITEM_IDS.keys()]), optional: true },
    },
  },
  launcher_view_opened: {
    when: 'A view opens inside the launcher.',
    from: 'core',
    params: {
      view: oneOf(
        'clipboard-history',
        'snippets',
        'quicklinks',
        'timers',
        'calc-history',
      ),
    },
  },
  launcher_actions_opened: {
    when: 'The launcher’s list of actions opens (⌘K).',
    from: 'core',
    params: { item_kind: oneOf(...ITEM_KINDS) },
  },
  setting_changed: {
    when: 'One of the settings listed above changes.',
    from: 'app',
    params: {
      setting: oneOf(...settingNames),
      value: {
        values: [
          ...new Set<string>([
            CHANGED,
            ...settingNames.flatMap((name) => TRACKED_SETTINGS[name]),
          ]),
        ],
        otherwise: CHANGED,
      },
    },
  },
  toolkit_action: {
    when: 'A toolkit or an engine is installed, removed or updated.',
    from: 'core',
    params: {
      id: listed(INSTALLABLE_IDS),
      action: oneOf('install', 'remove', 'update'),
      outcome: oneOf(...OUTCOMES),
    },
  },
} as const satisfies Record<string, EventSpec>;

export type UsageEventName = keyof typeof EVENTS;

type ParamsOf<N extends UsageEventName> = (typeof EVENTS)[N]['params'];

type OptionalKeys<P> = {
  [K in keyof P]: P[K] extends { optional: true } ? K : never;
}[keyof P];

/** A setting's value is given as it is, and becomes one of the listed
 *  choices or `changed` on the way through the check. */
type ValueOf<S> = S extends { otherwise: string }
  ? string | number | boolean
  : S extends { values: readonly (infer V)[] }
    ? V
    : never;

/** What an event is given when it is reported: each value the event has,
 *  and no other. */
export type UsageParams<N extends UsageEventName> = {
  -readonly [K in Exclude<
    keyof ParamsOf<N>,
    OptionalKeys<ParamsOf<N>>
  >]: ValueOf<ParamsOf<N>[K]>;
} & {
  -readonly [K in OptionalKeys<ParamsOf<N>>]?: ValueOf<ParamsOf<N>[K]>;
};

/** Whether the desktop app may report an event. The rest are the core's
 *  own, and one that arrives from a client is dropped. */
export const isAppEvent = (name: UsageEventName): boolean =>
  (EVENTS[name] as EventSpec).from === 'app';

/** What may be said of an install: a name from a list, or a few characters
 *  of one shape. */
export type PropertySpec = { values: readonly string[] } | { shape: RegExp };

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[a-z0-9.]{1,16})?$/;

/**
 * What is sent about the install as a whole, with every batch: Offlane's
 * versions, which launcher is used, and the Mac's macOS version (the first
 * number only), chip and language. Nothing here names the Mac or the
 * person.
 */
export const USER_PROPERTIES = {
  app_version: { shape: VERSION },
  core_version: { shape: VERSION },
  launcher_kind: { values: LAUNCHER_KINDS },
  macos: { shape: /^\d{1,3}$/ },
  arch: { values: ['arm64', 'x64'] },
  // A language, then a script and a region where there is one: en, en-GB,
  // zh-Hant-TW. Nothing longer, so no other words fit.
  locale: { shape: /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/ },
} as const satisfies Record<string, PropertySpec>;

export type UserProperty = keyof typeof USER_PROPERTIES;
