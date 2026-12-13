// SPDX-License-Identifier: GPL-3.0-or-later
// Top as the launcher shows it: a heat map of apps, each block's size its
// memory and its colour its share of the processor, or, by ⌘P, a list by
// processor, memory or energy with each share drawn behind its row, or
// every process alone. Which apps are shown, in what order, what each
// block and row says, and which keys each has, are decided here, so every
// face and the tests see the same. No Electron, Node or React imports.
import { bytes } from '../system/gauges';
import { coreShare, watts } from '../system/activity';
import { type HoldState, holdText } from '../system/holds';
import type { TopGroup } from '../system/top';
import { clampHeat, joinSmall } from './heatMap';
import type { ActionId } from './types';
import type { GridCell, GridKey, GridLook, ViewFilter } from './views';

/** ⌘P's choices: the map, a list by each measure, and every process. */
export type TopMode = 'map' | 'cpu' | 'memory' | 'energy' | 'all';

export const TOP_FILTER: ViewFilter = {
  label: 'Show',
  options: [
    { value: 'map', label: 'Map' },
    { value: 'cpu', label: 'By Processor' },
    { value: 'memory', label: 'By Memory' },
    { value: 'energy', label: 'By Energy' },
    { value: 'all', label: 'All Processes' },
  ],
  value: 'map',
};

/** The map is one block across; every list one row across. */
export const TOP_LOOKS: Record<TopMode, { look: GridLook; columns: number }> = {
  map: { look: 'map', columns: 1 },
  cpu: { look: 'bars', columns: 1 },
  memory: { look: 'bars', columns: 1 },
  energy: { look: 'bars', columns: 1 },
  all: { look: 'bars', columns: 1 },
};

/** A choice of the filter, from the face: one of TOP_FILTER's, else the
 *  map. */
export const topModeOf = (filter: unknown): TopMode =>
  TOP_FILTER.options.some(({ value }) => value === filter)
    ? (filter as TopMode)
    : 'map';

/** The terminal command each choice stands for. */
export const TOP_COMMANDS: Record<TopMode, string> = {
  map: 'top -o mem',
  cpu: 'top -o cpu',
  memory: 'top -o mem',
  energy: 'top -o power',
  all: 'ps -axo pid,pcpu,rss,comm',
};

/** The most blocks the map is laid out with, before the small ones are
 *  joined; and the most rows a list has. */
export const MAP_MOST = 40;
export const LIST_MOST = 100;

/** What a group is measured by in each choice. */
const measure = (mode: TopMode, group: TopGroup): number =>
  mode === 'memory' || mode === 'map'
    ? group.memory
    : mode === 'energy'
      ? (group.energy ?? 0)
      : group.cpu;

/**
 * The groups a choice shows, the most first: the map by memory, each list
 * by its measure, and energy only for those macOS keeps it for. Equal ones
 * keep their names' order. What is typed is looked for among all of them,
 * not only those there is room for.
 */
export function topOrder(
  groups: readonly TopGroup[],
  mode: TopMode,
  typed = '',
): TopGroup[] {
  return groups
    .filter((group) => group.name.toLowerCase().includes(typed))
    .filter((group) =>
      mode === 'energy' ? group.energy !== null && group.energy > 0 : true,
    )
    .sort(
      (a, b) =>
        measure(mode, b) - measure(mode, a) || a.name.localeCompare(b.name),
    )
    .slice(0, mode === 'map' ? MAP_MOST : LIST_MOST);
}

/** What a group offers, ↵ first: an app comes to the front; a process
 *  opens the Activity Board. Only one that may be ended offers it, and,
 *  where holds can be made (`held` given), Slow Down and Pause, or Resume
 *  once it is paused. */
export function topOffers(
  group: TopGroup,
  endable: boolean,
  held?: HoldState,
): ActionId[] {
  const first: ActionId[] = group.appPath
    ? ['switch-to-app', 'open-activity-board']
    : ['open-activity-board'];
  return [
    ...first,
    ...(endable
      ? (['end-process', 'force-end-process', 'stay-awake-until'] as const)
      : []),
    ...(endable && held
      ? (['adjust', held.paused ? 'undo' : 'hold'] as const)
      : []),
    ...(group.mainPid !== null ? (['copy-pid'] as const) : []),
  ];
}

/** Whether a group may be offered to be ended: the person's own, not
 *  macOS's or Offlane's, with a process to end. The ender checks again. */
export const topEndable = (group: TopGroup): boolean =>
  group.mine && !group.system && group.mainPid !== null;

/** A group's keys: ↵, then ⌘⌫ to quit or end it. */
export function topKeys(
  group: TopGroup,
  offers: readonly ActionId[],
): GridKey[] {
  const keys: GridKey[] = [];
  if (offers[0]) {
    keys.push({
      keys: ['↵'],
      action: offers[0],
      label: offers[0] === 'switch-to-app' ? 'Show App' : 'Activity Board',
    });
  }
  if (offers.includes('end-process')) {
    keys.push({
      keys: ['⌘', '⌫'],
      action: 'end-process',
      label: group.appPath ? 'Quit' : 'End',
    });
  }
  return keys;
}

/** What has been done to a group: that it stayed when asked to end, or how
 *  it is held. Forcing it is left to its actions, as an app that stays may
 *  be asking about unsaved work. */
export function topStateText(
  group: Pick<TopGroup, 'appPath'>,
  held?: HoldState,
  stayed = false,
): string | null {
  if (stayed) return group.appPath ? 'Didn’t quit' : 'Didn’t end';
  return held ? holdText(held) : null;
}

/** The third column: what has been done to it, how many processes, or that
 *  it is macOS's. */
export function topCountText(
  group: TopGroup,
  held?: HoldState,
  stayed = false,
): string {
  const holding = topStateText(group, held, stayed);
  if (holding) return holding;
  if (group.system) return 'Part of macOS';
  return group.count === 1 ? '1 process' : `${group.count} processes`;
}

/** What a group is made into a cell with. */
export interface TopParts {
  id: string;
  mode: TopMode;
  offers: readonly ActionId[];
  /** The most of the choice's measure any row has, for the bars. */
  most: number;
  asks?: string;
  /** How it is held, by Slow Down or Pause. */
  held?: HoldState;
  /** Asked to end, and still there. */
  stayed?: boolean;
}

/** A group's cell: a block for the map, a row with a bar for a list. */
export function topCell(group: TopGroup, parts: TopParts): GridCell {
  const cpu = coreShare(group.cpu);
  const memory = bytes(group.memory);
  const value = measure(parts.mode, group);
  const holding = topStateText(group, parts.held, parts.stayed);
  return {
    id: parts.id,
    title: group.name,
    glyph: group.name.slice(0, 1).toUpperCase() || '?',
    keys: topKeys(group, parts.offers),
    command: TOP_COMMANDS[parts.mode],
    ...(parts.asks !== undefined && { asks: parts.asks }),
    block: {
      weight: Math.max(group.memory, 1),
      heat: clampHeat(group.cpu),
      lines: [
        group.name,
        holding ? `${memory} · ${cpu} · ${holding}` : `${memory} · ${cpu}`,
      ],
    },
    bar: {
      share: parts.most > 0 ? Math.min(1, value / parts.most) : 0,
      columns:
        parts.mode === 'energy'
          ? [
              watts(group.energy ?? 0),
              cpu,
              topCountText(group, parts.held, parts.stayed),
            ]
          : [cpu, memory, topCountText(group, parts.held, parts.stayed)],
    },
  };
}

/** The cells a choice shows: the map with the blocks too small to read
 *  joined into one, called Others, by `othersId`; a list as it is. */
export function topCells(
  ordered: readonly { group: TopGroup; cell: GridCell }[],
  mode: TopMode,
  othersId: string,
): GridCell[] {
  const cells = ordered.map(({ cell }) => cell);
  if (mode !== 'map') return cells;
  return joinSmall(cells, (joined) => ({
    id: othersId,
    title: 'Others',
    glyph: '…',
    keys: [
      { keys: ['↵'], action: 'open-activity-board', label: 'Activity Board' },
    ],
    command: TOP_COMMANDS.map,
    block: {
      weight: 0,
      heat: 0,
      lines: ['Others', `${joined.length} more`],
    },
  }));
}
