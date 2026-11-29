// The launcher's app commands, as data, and the check every run request
// passes before main acts on it. No Electron, Node or React imports, so the
// launcher page, main and the unit tests all load it.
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
  { id: 'command:quit', title: 'Quit Offlane', keywords: ['exit', 'close'] },
] as const;

export type CommandId = (typeof APP_COMMANDS)[number]['id'];

/** What can be done to each kind of item, the first being what ↵ does. */
export const ITEM_ACTIONS = {
  tool: ['open', 'open-background', 'reset-ranking'],
  command: ['run', 'reset-ranking'],
  app: ['open', 'reveal', 'copy-path', 'reset-ranking'],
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
};

const ACTION_TITLES: Record<ActionId, string> = {
  open: 'Open Tool',
  'open-background': 'Open in Background Tab',
  run: 'Run Command',
  reveal: 'Reveal in Finder',
  'copy-path': 'Copy Path',
  'reset-ranking': 'Reset Ranking',
};

/** An action's name, as the footer and the ⌘K panel show it: Open is
 *  "Open Application" on an app. */
export const actionTitle = (action: ActionId, source?: Source) =>
  action === 'open' && source === 'app'
    ? 'Open Application'
    : ACTION_TITLES[action];

/** The longest query a run request may carry. */
const MAX_QUERY = 1000;

/** An item id that passed the checks, with what it names. */
export type CheckedItem =
  | { kind: 'tool'; itemId: string; toolId: string }
  | { kind: 'command'; itemId: CommandId; id: CommandId }
  | { kind: 'app'; itemId: string };

/** A run request that passed the checks. */
export type CheckedRun = CheckedItem & { action: ActionId; query: string };

const TOOL_ID = /^tool:([a-z0-9-]{1,64})$/;
const commandIds = new Set<string>(APP_COMMANDS.map((command) => command.id));

/** Which app items main has handed the page (its item cache). */
export type KnownIds = Pick<ReadonlySet<string>, 'has'>;

const noApps: KnownIds = { has: () => false };

/**
 * Checks an item id from the launcher page, which is untrusted: it must
 * name a tool main knows (`toolIds`), a known command, or an app main
 * itself returned to the page this show (`appIds`). Anything else, such as
 * a forged "command:rm-rf" or "app:/bin/sh", gives null.
 */
export function checkItemId(
  itemId: unknown,
  toolIds: ReadonlySet<string>,
  appIds: KnownIds = noApps,
): CheckedItem | null {
  if (typeof itemId !== 'string') return null;
  if (itemId.startsWith('app:')) {
    return appIds.has(itemId) ? { kind: 'app', itemId } : null;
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
  appIds: KnownIds = noApps,
): CheckedRun | null {
  if (!request || typeof request !== 'object') return null;
  const { itemId, action, query } = request as Partial<
    Record<keyof RunRequest, unknown>
  >;
  if (typeof query !== 'string' || query.length > MAX_QUERY) return null;
  const item = checkItemId(itemId, toolIds, appIds);
  if (!item) return null;
  const allowed: readonly string[] = ITEM_ACTIONS[item.kind];
  if (typeof action !== 'string' || !allowed.includes(action)) return null;
  return { ...item, action: action as ActionId, query };
}

/** Every action for a checked item, as the ⌘K panel lists them. */
export function describeActions(item: CheckedItem): ActionDescriptor[] {
  const secondary = SECONDARY_ACTION[item.kind];
  return ITEM_ACTIONS[item.kind].map(
    (id, index): ActionDescriptor => ({
      id,
      title: actionTitle(id, item.kind),
      shortcut: index === 0 ? '↵' : id === secondary ? '⌘↵' : undefined,
      ...(item.kind === 'tool' &&
        id !== 'reset-ranking' && { toolId: item.toolId }),
    }),
  );
}
