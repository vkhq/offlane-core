// SPDX-License-Identifier: GPL-3.0-or-later
// Menu Search: the menu commands of the app in front, searched by their
// path ("Format › Font › Bold") and used from the launcher. The core's
// native part reads an app's menu bar through Accessibility, within a time
// budget, and presses an item; what is listed, how it is found and how its
// shortcut is written is decided here. No Electron, Node or React imports,
// so the launcher page, the core and the unit tests all load it.
import { normalize } from './normalize';
import { MIN_MATCH, matchQuality, type Strictness } from './rank';
import type { LauncherItem } from './types';
import type { ViewSection } from './views';

export const MENU_SEARCH_COMMAND = {
  id: 'command:search-menus',
  title: 'Search Menu Items',
  keywords: ['menu bar', 'menus', 'commands', 'app menu', 'shortcuts'],
} as const;

/** How long the native part may take to read an app's menus. It reads them
 *  a level at a time, so what is cut when this runs out is the deepest. */
export const MENU_BUDGET_MS = 2000;

/** How much longer than its budget a read is waited for before the core
 *  gives up on it: the native part stops itself, and this is only in case
 *  an app doesn't answer at all. */
export const MENU_GRACE_MS = 500;

/** How deep the menus listed go: a menu bar's menu is the first level, and
 *  no app nests its commands deeper than this. */
export const MAX_MENU_DEPTH = 6;

/** The most commands listed for one app; more is a menu of documents or
 *  bookmarks, not commands. */
export const MAX_MENU_COMMANDS = 3000;

/** The most rows one answer holds: the rest are found by typing. */
export const MAX_MENU_ROWS = 400;

/** The longest name of a menu or an item that is kept. */
const MAX_TITLE = 200;

/** One menu item as the native part read it: a command, or a menu of more
 *  of them. Another app wrote every word of it, so nothing is trusted. */
export interface RawMenuItem {
  title?: unknown;
  enabled?: unknown;
  /** The key of its shortcut, as the app gave it: "B", or a character of
   *  the private range macOS uses for keys such as the arrows. */
  key?: unknown;
  /** Its modifiers, as Accessibility writes them (MENU_MODIFIERS). */
  modifiers?: unknown;
  /** A picture of its key, for one that has no character, by number. */
  glyph?: unknown;
  /** Whether it shows a tick. */
  checked?: unknown;
  children?: unknown;
}

/** What the native part read of an app: its menus but the Apple menu, and
 *  whether its budget ran out first. */
export interface RawMenus {
  menus?: unknown;
  cut?: unknown;
}

/** A command of an app's menus, as it is listed. */
export interface MenuCommand {
  /** The menu it is in, then any menus inside that, then its own name. */
  path: string[];
  /** Its shortcut, as symbols: "⌥⌘B"; none if it has none. */
  shortcut?: string;
  enabled: boolean;
  checked: boolean;
}

/** An app's menu commands, in the order its menus list them. */
export interface MenuList {
  commands: MenuCommand[];
  /** Some were left out: the read ran out of time, or they went deeper or
   *  were more than are listed. */
  cut: boolean;
}

/** Accessibility's modifier bits. Without any, an item's shortcut is ⌘
 *  and its key. */
export const MENU_MODIFIERS = {
  shift: 1,
  option: 2,
  control: 4,
  noCommand: 8,
} as const;

/** The pictures of keys Accessibility names by number, as their symbols. */
const GLYPHS: Record<number, string> = {
  0x02: '⇥',
  0x03: '⇤',
  0x04: '⌤',
  0x05: '⇧',
  0x06: '⌃',
  0x07: '⌥',
  0x09: 'Space',
  0x0a: '⌦',
  0x0b: '↩',
  0x0c: '↩',
  0x0d: '↩',
  0x11: '⌘',
  0x17: '⌫',
  0x1b: '⎋',
  0x1c: '⌧',
  0x62: '⇞',
  0x63: '⇪',
  0x64: '←',
  0x65: '→',
  0x66: '↖',
  0x68: '↑',
  0x69: '↘',
  0x6a: '↓',
  0x6b: '⇟',
  0x8c: '⏏',
};
// F1 to F12, F13 to F15 and F16 to F19 are numbered in three runs.
for (let n = 1; n <= 12; n += 1) GLYPHS[0x6e + n] = `F${n}`;
for (let n = 13; n <= 15; n += 1) GLYPHS[0x87 + n - 13] = `F${n}`;
for (let n = 16; n <= 19; n += 1) GLYPHS[0x8f + n - 16] = `F${n}`;

/** Keys an app gives as a character that isn't printed, as their symbols. */
const KEY_CHARACTERS: Record<string, string> = {
  '\r': '↩',
  '\n': '↩',
  '\u0003': '⌤',
  '\t': '⇥',
  '\u001b': '⎋',
  '\u007f': '⌫',
  '\b': '⌫',
  ' ': 'Space',
  '': '↑',
  '': '↓',
  '': '←',
  '': '→',
  '': '⌦',
  '': '↖',
  '': '↘',
  '': '⇞',
  '': '⇟',
};

/** The key of a shortcut as it is shown, or null for none that can be. */
function keyText(key: unknown, glyph: unknown): string | null {
  if (typeof glyph === 'number' && Object.hasOwn(GLYPHS, glyph)) {
    return GLYPHS[glyph];
  }
  if (typeof key !== 'string' || key.length === 0 || key.length > 2) {
    return null;
  }
  if (Object.hasOwn(KEY_CHARACTERS, key)) return KEY_CHARACTERS[key];
  // F1 to F35 are a run of macOS's private characters.
  const code = key.codePointAt(0) ?? 0;
  if (code >= 0xf704 && code <= 0xf726) return `F${code - 0xf704 + 1}`;
  // Any other character that isn't printed is left out, as is the rest of
  // macOS's private range.
  if (/[\p{C}]/u.test(key)) return null;
  return key.toUpperCase();
}

/**
 * An item's shortcut, as symbols in the order a Mac's menus show them
 * (⌃⌥⇧⌘, then the key), or undefined where it has none.
 */
export function shortcutText(
  key: unknown,
  modifiers: unknown,
  glyph?: unknown,
): string | undefined {
  const shown = keyText(key, glyph);
  if (shown === null) return undefined;
  const bits =
    typeof modifiers === 'number' && Number.isInteger(modifiers)
      ? modifiers
      : 0;
  const has = (bit: number) => (bits & bit) !== 0;
  return [
    has(MENU_MODIFIERS.control) ? '⌃' : '',
    has(MENU_MODIFIERS.option) ? '⌥' : '',
    has(MENU_MODIFIERS.shift) ? '⇧' : '',
    has(MENU_MODIFIERS.noCommand) ? '' : '⌘',
    shown,
  ].join('');
}

/** A menu's or an item's name, made safe to show: no control characters,
 *  one line, and not too long. Empty for none, as a separator has. */
function titleOf(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\p{C}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE);
}

/**
 * The commands of an app's menus, from what the native part read: each
 * item that does something, with the path to it. Separators, items with
 * no name and empty menus are left out; so is anything deeper than
 * MAX_MENU_DEPTH or past MAX_MENU_COMMANDS, which marks the list as cut,
 * as a read whose budget ran out does.
 */
export function readMenus(raw: unknown): MenuList {
  const read = (raw && typeof raw === 'object' ? raw : {}) as RawMenus;
  const commands: MenuCommand[] = [];
  let cut = read.cut === true;
  const walk = (items: unknown, path: string[]): void => {
    if (!Array.isArray(items)) return;
    for (const one of items as unknown[]) {
      if (!one || typeof one !== 'object') continue;
      const item = one as RawMenuItem;
      const title = titleOf(item.title);
      if (!title) continue;
      const here = [...path, title];
      if (Array.isArray(item.children) && item.children.length > 0) {
        if (here.length >= MAX_MENU_DEPTH) {
          cut = true;
          continue;
        }
        walk(item.children, here);
        continue;
      }
      // A menu of the menu bar with nothing in it does nothing.
      if (path.length === 0) continue;
      if (commands.length >= MAX_MENU_COMMANDS) {
        cut = true;
        return;
      }
      const shortcut = shortcutText(item.key, item.modifiers, item.glyph);
      commands.push({
        path: here,
        ...(shortcut && { shortcut }),
        enabled: item.enabled !== false,
        checked: item.checked === true,
      });
    }
  };
  walk(read.menus, []);
  return { commands, cut };
}

/** A path as it is shown: "Format › Font › Bold". */
export const menuPathText = (path: readonly string[]): string =>
  path.join(' › ');

/** What a command's path scores when each word typed starts a word of it,
 *  in order ("fo b" for Format › Font › Bold): below its name matching,
 *  above a loose match of a menu's name. */
const PATH_WORDS = 0.7;

const wordsOf = (text: string) =>
  normalize(text).match(/[\p{L}\p{N}]+/gu) ?? [];

/** Whether each word typed starts a word of the path, in the path's order. */
function startsPathWords(query: string, path: readonly string[]): boolean {
  const typed = wordsOf(query);
  if (typed.length < 2) return false;
  const words = path.flatMap(wordsOf);
  let at = 0;
  for (const word of typed) {
    while (at < words.length && !words[at].startsWith(word)) at += 1;
    if (at === words.length) return false;
    at += 1;
  }
  return true;
}

/** How well a command matches what is typed: by its own name, the menus it
 *  is in counting as the words it goes by, or by words of its whole path. */
function menuScore(
  query: string,
  command: MenuCommand,
  strictness: Strictness,
): number {
  const byName = matchQuality(
    query,
    { title: command.path.at(-1) ?? '', keywords: command.path.slice(0, -1) },
    strictness,
  );
  return startsPathWords(query, command.path)
    ? Math.max(byName, PATH_WORDS)
    : byName;
}

/**
 * The commands that match what is typed, best first: a command whose own
 * name matches before one found only by the menus it is in, one that can
 * be used now before one that can't, and otherwise in the menus' order.
 * With nothing typed, every command, in the menus' order.
 */
export function rankMenus(
  commands: readonly MenuCommand[],
  query: string,
  strictness: Strictness = 'default',
): MenuCommand[] {
  if (!query.trim()) return [...commands];
  return commands
    .map((command, place) => ({
      command,
      place,
      score: menuScore(query, command, strictness),
    }))
    .filter(({ score }) => score >= MIN_MATCH)
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.command.enabled) - Number(a.command.enabled) ||
        a.place - b.place,
    )
    .map(({ command }) => command);
}

/** An app's menu bar on one of its windows, for keeping what was read: an
 *  app's menus change with the window in front. */
export const menuCacheKey = (pid: number, windowTitle: string | null) =>
  `${pid}\u0000${windowTitle ?? ''}`;

// ---- Rows

const MENU_PREFIX = 'menu:';

/** The row that asks for Accessibility, without which no menu is read. */
export const MENU_ALLOW_ID = 'menu:allow-accessibility';

/** The row that reads the menus again, under a list that was cut. */
export const MENU_AGAIN_ID = 'menu:read-again';

const MENU_ID = /^menu:([a-z0-9-]{1,40})$/;

/** A command's row id, by the number main gave it this show. */
export const menuItemId = (n: number) => `${MENU_PREFIX}${n}`;

/** What a menu row's id names, or null for one that isn't. */
export function menuIdOf(itemId: unknown): string | null {
  if (typeof itemId !== 'string') return null;
  return MENU_ID.exec(itemId)?.[1] ?? null;
}

/** What ↵ does on a row of Menu Search, the one thing each does. */
export const menuRowAction = (
  itemId: string,
): 'press-menu-item' | 'allow-accessibility' | 'read-menus-again' =>
  itemId === MENU_ALLOW_ID
    ? 'allow-accessibility'
    : itemId === MENU_AGAIN_ID
      ? 'read-menus-again'
      : 'press-menu-item';

/** Said in the place of a command that can't be used now. */
export const MENU_UNAVAILABLE = 'Unavailable now';

/** A command's row: its name, the menus it is in and its shortcut beside
 *  them, dimmed where the app has it turned off. */
export function menuRow(id: string, command: MenuCommand): LauncherItem {
  const name = command.path.at(-1) ?? '';
  const where = menuPathText(command.path.slice(0, -1));
  return {
    id,
    source: 'menu',
    title: command.checked ? `${name} ✓` : name,
    subtitle: command.shortcut ? `${where} · ${command.shortcut}` : where,
    keywords: command.path.slice(0, -1),
    ...(!command.enabled && { dimmed: MENU_UNAVAILABLE }),
    actions: [menuRowAction(id)],
  };
}

/** The one row of a view whose app's menus can't be read until
 *  Accessibility is allowed. */
export const allowRow = (): LauncherItem => ({
  id: MENU_ALLOW_ID,
  source: 'menu',
  title: 'Allow Accessibility',
  subtitle: 'Menu Search reads the menus of the app in front with it',
  actions: [menuRowAction(MENU_ALLOW_ID)],
});

/** The row under a list that was cut. */
export const againRow = (): LauncherItem => ({
  id: MENU_AGAIN_ID,
  source: 'menu',
  title: 'Read the Menus Again',
  subtitle: 'Some menus took too long to read, and aren’t listed',
  actions: [menuRowAction(MENU_AGAIN_ID)],
});

/**
 * A view's sections for what is typed: with nothing typed, a section for
 * each menu of the menu bar, in its order; otherwise one, best first. At
 * most MAX_MENU_ROWS rows; a list that was cut ends with the row that
 * reads it again. `idOf` gives each command shown its row id.
 */
export function menuSections(
  list: MenuList,
  query: string,
  idOf: (command: MenuCommand) => string,
  strictness: Strictness = 'default',
): ViewSection[] {
  const found = rankMenus(list.commands, query, strictness).slice(
    0,
    MAX_MENU_ROWS,
  );
  const sections: ViewSection[] = [];
  if (query.trim()) {
    sections.push({
      items: found.map((command) => menuRow(idOf(command), command)),
    });
  } else {
    for (const command of found) {
      const title = command.path[0];
      const last = sections.at(-1);
      const row = menuRow(idOf(command), command);
      if (last?.title === title) last.items.push(row);
      else sections.push({ title, items: [row] });
    }
  }
  if (list.cut) sections.push({ items: [againRow()] });
  return sections;
}
