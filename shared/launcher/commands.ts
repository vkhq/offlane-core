// The launcher's app commands, as data, and the check every run request
// passes before main acts on it. No Electron, Node or React imports, so the
// launcher page, main and the unit tests all load it.
import { isFallbackLink } from './fallbacks';
import { FINDER_FILES_ID, FINDER_REFUSED_ID, finderToolOf } from './finder';
import { isSettingId } from './settingsPanes';
import type { ActionDescriptor, ActionId, RunRequest, Source } from './types';

/** App commands: items that do something in Offlane rather than open a tool. */
export const APP_COMMANDS = [
  {
    id: 'command:open-offlane',
    title: 'Open Offlane',
    keywords: ['home', 'main window', 'show'],
  },
  { id: 'command:history', title: 'History', keywords: ['recent', 'past'] },
  {
    id: 'command:settings',
    title: 'Settings',
    keywords: ['preferences', 'options'],
  },
  {
    id: 'command:show-save-folder',
    title: 'Show Save Folder',
    keywords: ['downloads', 'output', 'finder', 'reveal'],
  },
  {
    id: 'command:pause-downloads',
    title: 'Pause All Downloads',
    keywords: ['stop', 'hold'],
  },
  {
    id: 'command:resume-downloads',
    title: 'Resume All Downloads',
    keywords: ['continue', 'start', 'unpause'],
  },
] as const;

export type CommandId = (typeof APP_COMMANDS)[number]['id'];

/** What can be done to each kind of item, the first being what ↵ does. */
export const ITEM_ACTIONS = {
  tool: ['open', 'open-background', 'reset-ranking'],
  command: ['run', 'reset-ranking'],
  app: ['open', 'reveal', 'copy-path', 'reset-ranking'],
  file: ['open', 'reveal', 'quick-look', 'copy-path', 'copy-name', 'trash'],
  output: ['open', 'reveal', 'quick-look', 'copy-path', 'copy-name', 'trash'],
  setting: ['open', 'reset-ranking'],
  fallback: ['open'],
  context: ['open'],
} as const satisfies Record<Source, readonly ActionId[]>;

/**
 * What ⌘↵ does to each kind of item, if anything. Not simply the second
 * action: for a command that would be Reset Ranking, which a shortcut
 * shouldn't do by surprise.
 */
export const SECONDARY_ACTION: Record<Source, ActionId | null> = {
  tool: 'open-background',
  command: null,
  app: 'reveal',
  file: 'reveal',
  output: 'reveal',
  setting: null,
  fallback: null,
  context: null,
};

const ACTION_TITLES: Record<ActionId, string> = {
  open: 'Open Tool',
  'open-background': 'Open in Background Tab',
  run: 'Run Command',
  reveal: 'Reveal in Finder',
  'copy-path': 'Copy Path',
  'copy-name': 'Copy Name',
  'quick-look': 'Quick Look',
  'open-in-tool': 'Open in Tool',
  trash: 'Move to Trash',
  'reset-ranking': 'Reset Ranking',
};

/** An action's name, as the footer and the ⌘K panel show it: Open is
 *  "Open Application" on an app, just that on a file, and what it opens on a
 *  row offered for what was noticed. */
export const actionTitle = (action: ActionId, source?: Source, itemId = '') => {
  if (action === 'open' && source === 'app') return 'Open Application';
  if (action === 'open' && (source === 'file' || source === 'output')) {
    return 'Open';
  }
  if (action === 'open' && source === 'setting') return 'Open Settings';
  if (action === 'open' && source === 'fallback') return 'Open';
  if (action === 'open' && source === 'context') {
    if (itemId === FINDER_REFUSED_ID) return 'Open System Settings';
    if (finderToolOf(itemId)) return 'Open with Selection';
    return 'Open in Download Video';
  }
  return ACTION_TITLES[action];
};

/** The longest query a run request may carry. */
const MAX_QUERY = 1000;

/** An item id that passed the checks, with what it names. */
export type CheckedItem =
  | { kind: 'tool'; itemId: string; toolId: string }
  | { kind: 'command'; itemId: CommandId; id: CommandId }
  | { kind: 'app'; itemId: string }
  | { kind: 'file'; itemId: string }
  | { kind: 'setting'; itemId: string }
  | { kind: 'fallback'; itemId: string }
  | { kind: 'context'; itemId: string };

/** A run request that passed the checks. */
export type CheckedRun = CheckedItem & {
  action: ActionId;
  query: string;
  /** For a file's open-in-tool: the tool, one main knows. */
  inTool?: string;
};

const TOOL_ID = /^tool:([a-z0-9-]{1,64})$/;
const commandIds = new Set<string>(APP_COMMANDS.map((command) => command.id));

/** Which app and file items main has handed the page (its item cache). */
export type KnownIds = Pick<ReadonlySet<string>, 'has'>;

const nothing: KnownIds = { has: () => false };

/**
 * Checks an item id from the launcher page, which is untrusted: it must
 * name a tool main knows (`toolIds`), a known command, or an app or file
 * main itself returned to the page this show (`known`). Anything else, such as
 * a forged "command:rm-rf" or "app:/bin/sh", gives null.
 */
export function checkItemId(
  itemId: unknown,
  toolIds: ReadonlySet<string>,
  known: KnownIds = nothing,
): CheckedItem | null {
  if (typeof itemId !== 'string') return null;
  if (itemId.startsWith('app:')) {
    return known.has(itemId) ? { kind: 'app', itemId } : null;
  }
  // An output of Offlane's is a file in every way that matters here.
  if (itemId.startsWith('file:') || itemId.startsWith('output:')) {
    return known.has(itemId) ? { kind: 'file', itemId } : null;
  }
  if (isSettingId(itemId)) return { kind: 'setting', itemId };
  if (isFallbackLink(itemId)) return { kind: 'fallback', itemId };
  if (itemId.startsWith('context:')) {
    return known.has(itemId) ? { kind: 'context', itemId } : null;
  }
  const tool = TOOL_ID.exec(itemId);
  if (tool) {
    return toolIds.has(tool[1])
      ? { kind: 'tool', itemId, toolId: tool[1] }
      : null;
  }
  if (commandIds.has(itemId)) {
    const id = itemId as CommandId;
    return { kind: 'command', itemId: id, id };
  }
  return null;
}

/**
 * Checks a run request from the launcher page: a known item (checkItemId),
 * an action that kind of item has, and a query that is a string of sane
 * length. Anything else gives null and is refused.
 */
export function checkRunRequest(
  request: unknown,
  toolIds: ReadonlySet<string>,
  known: KnownIds = nothing,
): CheckedRun | null {
  if (!request || typeof request !== 'object') return null;
  const { itemId, action, query, toolId } = request as Partial<
    Record<keyof RunRequest, unknown>
  >;
  if (typeof query !== 'string' || query.length > MAX_QUERY) return null;
  const item = checkItemId(itemId, toolIds, known);
  if (!item) return null;
  // Not among a file's fixed actions: there is one per tool that takes it.
  if (item.kind === 'file' && action === 'open-in-tool') {
    if (typeof toolId !== 'string' || !toolIds.has(toolId)) return null;
    return { ...item, action, query, inTool: toolId };
  }
  // The attached files aren't a row: they can only be previewed.
  if (item.itemId === FINDER_FILES_ID) {
    return action === 'quick-look' ? { ...item, action, query } : null;
  }
  const allowed: readonly string[] = ITEM_ACTIONS[item.kind];
  if (typeof action !== 'string' || !allowed.includes(action)) return null;
  return { ...item, action: action as ActionId, query };
}

/** Every action for a checked item, as the ⌘K panel lists them; for a file,
 *  with the tools it can be opened in after Open. */
export function describeActions(
  item: CheckedItem,
  tools: readonly { id: string; name: string }[] = [],
): ActionDescriptor[] {
  const secondary = SECONDARY_ACTION[item.kind];
  const actions = ITEM_ACTIONS[item.kind].map(
    (id, index): ActionDescriptor => ({
      id,
      title: actionTitle(id, item.kind, item.itemId),
      shortcut:
        index === 0
          ? '↵'
          : id === secondary
            ? '⌘↵'
            : id === 'quick-look'
              ? '⌘Y'
              : undefined,
      ...(id === 'trash' && { destructive: true }),
      ...(item.kind === 'tool' &&
        id !== 'reset-ranking' && { toolId: item.toolId }),
    }),
  );
  if (item.kind === 'file') {
    const inTools = tools.map(
      ({ id, name }): ActionDescriptor => ({
        id: 'open-in-tool',
        title: `Open in ${name}`,
        toolId: id,
      }),
    );
    actions.splice(1, 0, ...inTools);
  }
  return actions;
}
