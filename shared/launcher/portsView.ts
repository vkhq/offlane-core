// SPDX-License-Identifier: GPL-3.0-or-later
// Ports as the launcher shows them: a switchboard of tiles, the port in
// large numbers, what listens on it by name and the folder it runs in, and
// a dot for who can reach it. Which keys each tile has, what its side pane
// says and how a search narrows them are decided here, so every face, and
// the tests, see the same. Only a process's name, its script's file name
// and its folder's name are ever shown. No Electron, Node or React imports.
import { DOCKER_NOTE, isDocker } from '../system/endProcess';
import {
  isPort,
  PORT_GROUP_TITLES,
  type PortGroup,
  type Reach,
  REACH_TEXT,
} from '../system/ports';
import {
  type ProcessInfo,
  runningFor,
  shownName,
  startedAt,
} from '../system/processes';
import type { ActionId } from './types';
import type {
  GridCell,
  GridKey,
  GridSection,
  TileState,
  ViewFilter,
} from './views';

/** A port listened on, as the core reads it (src/system/ports.ts). */
export interface PortShown {
  port: number;
  hosts: string[];
  reach: Reach;
  process: ProcessInfo | null;
  seenBy: 'lsof' | 'netstat';
  group: PortGroup;
  airPlay: boolean;
}

/** How many tiles are in a row. */
export const PORT_COLUMNS = 3;

/** The parts of the list, in order. */
const GROUPS: readonly PortGroup[] = ['servers', 'apps', 'macos'];

/** ⌘P: every port, or one part of the list. */
export const PORT_FILTER: ViewFilter = {
  label: 'Show',
  options: [
    { value: 'all', label: 'All' },
    ...GROUPS.map((group) => ({
      value: group,
      label: PORT_GROUP_TITLES[group],
    })),
  ],
  value: 'all',
};

/** The terminal command each screen stands for. */
export const ALL_PORTS_COMMAND = 'lsof -nP -iTCP -sTCP:LISTEN';
export const portCommand = (port: number) =>
  `lsof -nP -iTCP:${port} -sTCP:LISTEN`;
export const freePortCommand = (port: number) => `kill $(lsof -ti tcp:${port})`;

/** What a port is called: AirPlay Receiver for macOS's own on its ports;
 *  else the app its process is part of, or the process by its script or
 *  program; "Unknown" where nothing says whose it is. */
export function portName(entry: Pick<PortShown, 'process' | 'airPlay'>) {
  if (entry.airPlay) return 'AirPlay Receiver';
  const { process } = entry;
  if (!process) return 'Unknown';
  return process.app ?? shownName(process);
}

/** The dot's colour, and what it means in words. */
export function stateOf(
  entry: Pick<PortShown, 'group' | 'reach' | 'airPlay'>,
): { state: TileState; stateText: string } {
  if (entry.airPlay || entry.group === 'macos') {
    return { state: 'system', stateText: 'Part of macOS' };
  }
  return entry.reach === 'local'
    ? { state: 'private', stateText: REACH_TEXT.local }
    : { state: 'network', stateText: REACH_TEXT.network };
}

/** The line under a tile's name: the folder it runs in and for how long,
 *  or, for macOS's, who can reach it. */
export function portNote(entry: PortShown, now: number): string {
  const { process } = entry;
  if (entry.airPlay || entry.group === 'macos' || !process) {
    return REACH_TEXT[entry.reach];
  }
  const started = startedAt(process.started);
  return [process.folder, started === null ? null : runningFor(now - started)]
    .filter((part): part is string => !!part)
    .join(' · ');
}

/** The words for each key a tile can have. */
const KEY_LABELS: Partial<Record<ActionId, string>> = {
  'open-local': 'Open in Browser',
  'open-airplay-setting': 'Open Setting',
  'end-process': 'End',
  'force-end-process': 'Force End',
  'end-parent': 'End What Starts It',
  'copy-address': 'Copy Address',
};

/** A tile's keys: ↵ for what it does first, ⌘⌫ to end it, ⌘C to copy its
 *  address, where it offers each. */
export function tileKeys(offers: readonly ActionId[]): GridKey[] {
  const keys: GridKey[] = [];
  const first = offers[0];
  if (first) {
    keys.push({
      keys: ['↵'],
      action: first,
      label: KEY_LABELS[first] ?? 'Open',
    });
  }
  const end = (
    ['force-end-process', 'end-parent', 'end-process'] as const
  ).find((one) => offers.includes(one));
  if (end && end !== first) {
    keys.push({ keys: ['⌘', '⌫'], action: end, label: KEY_LABELS[end] ?? '' });
  }
  if (offers.includes('copy-address') && first !== 'copy-address') {
    keys.push({ keys: ['⌘', 'C'], action: 'copy-address', label: 'Copy' });
  }
  return keys;
}

/** What a port's tile offers, ↵ first. `endable` where its process may be
 *  ended; `freeing` where ending it is what was asked for ("kill 3000").
 *  Force End and ending what starts it are offered once an ending showed
 *  either is needed. */
export function portOffers(
  entry: Pick<PortShown, 'airPlay' | 'process'>,
  {
    endable,
    freeing = false,
    force = false,
    parent = false,
  }: { endable: boolean; freeing?: boolean; force?: boolean; parent?: boolean },
): ActionId[] {
  if (entry.airPlay) return ['open-airplay-setting', 'copy-address'];
  const ending: ActionId[] = endable
    ? [
        ...(parent ? (['end-parent'] as const) : []),
        force ? 'force-end-process' : 'end-process',
      ]
    : [];
  const rest: ActionId[] = [
    'copy-address',
    ...(entry.process ? (['copy-pid'] as const) : []),
    ...(entry.process && endable ? (['stay-awake-until'] as const) : []),
  ];
  return freeing && endable
    ? [...ending, 'open-local', ...rest]
    : ['open-local', ...ending, ...rest];
}

/** What a tile is made from, besides its port. */
export interface TileParts {
  id: string;
  now: number;
  offers: readonly ActionId[];
  /** Who started it, the oldest first, the one ending works for good on
   *  marked. */
  chain: { name: string; end?: true }[];
  /** What the first press of something asked twice said, while it waits
   *  for the second. */
  asks?: string;
  /** A line of what has happened to it: "It came back". */
  news?: string;
}

/** A port's tile. */
export function portCell(entry: PortShown, parts: TileParts): GridCell {
  const name = portName(entry);
  const { state, stateText } = stateOf(entry);
  // The dot in words, how far macOS's own can be reached, what ending
  // Docker does, and what has happened to it.
  const text = [
    stateText,
    state === 'system' ? REACH_TEXT[entry.reach] : null,
    entry.process && isDocker(entry.process) ? DOCKER_NOTE : null,
    parts.news,
  ]
    .filter((line): line is string => !!line)
    .map((line) => line.replace(/\.$/, ''))
    .join('. ');
  return {
    id: parts.id,
    title: `${name} on Port ${entry.port}`,
    glyph: String(entry.port),
    keys: tileKeys(parts.offers),
    command: portCommand(entry.port),
    ...(parts.asks !== undefined && { asks: parts.asks }),
    tile: {
      heading: String(entry.port),
      name,
      note: portNote(entry, parts.now),
      state,
      stateText,
    },
    side: {
      title: `Port ${entry.port}`,
      chain: parts.chain,
      text: `${text}.`,
    },
  };
}

/** Whether a port fits what is typed in its view: its number, with or
 *  without a colon before it, or words of its name or folder. */
export function portMatches(entry: PortShown, query: string): boolean {
  const typed = query.trim().toLowerCase();
  if (typed === '') return true;
  const number = typed.replace(/^:/, '');
  if (/^\d+$/.test(number)) return String(entry.port).startsWith(number);
  const words = [portName(entry), entry.process?.folder ?? '']
    .join(' ')
    .toLowerCase();
  return typed.split(/\s+/).every((word) => words.includes(word));
}

/** The tiles in the parts of the list, each part under its title; those
 *  the filter leaves out aren't there. */
export function portSections(
  tiles: readonly { entry: PortShown; cell: GridCell }[],
  filter = 'all',
): GridSection[] {
  return GROUPS.filter((group) => filter === 'all' || filter === group)
    .map((group) => ({
      title: PORT_GROUP_TITLES[group],
      cells: tiles
        .filter(({ entry }) => entry.group === group)
        .map(({ cell }) => cell),
    }))
    .filter(({ cells }) => cells.length > 0);
}

/** The first port after `port` that nothing listens on, for a server to
 *  use instead; null past the last. */
export function nextFreePort(
  port: number,
  taken: ReadonlySet<number>,
): number | null {
  for (let next = port + 1; isPort(next); next += 1) {
    if (!taken.has(next)) return next;
  }
  return null;
}

/** What is copied to use another port: as a server reads it. */
export const portSetting = (port: number) => `PORT=${port}`;
