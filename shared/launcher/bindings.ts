// What the person gave an item: a short name to find it by, and a hotkey of
// its own. No Electron, Node or React imports, so main, the launcher page,
// Settings and the unit tests all load it.
import { hasHotkeyMode, type HotkeyMode, isHotkeyMode } from './appActions';
import { doubleTapOf, isValidAccelerator } from './hotkey';
import { parseScope } from './query';

export interface Binding {
  alias?: string;
  /** As accelerator text: "Control+Alt+G"; or a modifier tapped twice:
   *  "Alt+Alt". */
  hotkey?: string;
  /** For an app's hotkey: what it does other than open the app (see
   *  hotkeyDoes in appActions.ts). Kept only with a hotkey. */
  does?: Exclude<HotkeyMode, 'open'>;
}

/** By item id. A quicklink's alias is kept with it instead. */
export type Bindings = Record<string, Binding>;

/** One, as Settings › Launcher lists it. */
export interface BindingRow extends Binding {
  itemId: string;
  title: string;
  /** Whether macOS gave it its hotkey. */
  hotkeyOk?: boolean;
  /** Its item was hidden or disabled: neither works until it is back. */
  off?: boolean;
}

/** The most items that may have a hotkey. */
export const MAX_HOTKEYS = 20;

/** The most items that may have either. */
export const MAX_BINDINGS = 200;

const MAX_ID = 512;
const MAX_ALIAS = 40;
// Words, with one space between; a sign in front would be something else's.
const ALIAS = /^[\p{L}\p{N}][^\s\p{C}]*(?: [^\s\p{C}]+)*$/u;

/** Why something can't be an alias; null if it can. */
export function aliasProblem(alias: string): string | null {
  if (alias.length > MAX_ALIAS) return `Use up to ${MAX_ALIAS} letters`;
  if (!ALIAS.test(alias)) return 'Start with a letter or a digit';
  return parseScope(`${alias} `).scope
    ? `“${alias} ” already searches one kind of thing`
    : null;
}

/** Whether two aliases are the same, however they are capitalised. */
export const sameAlias = (a: string | undefined, b: string) =>
  a !== undefined && a.toLowerCase() === b.toLowerCase();

// Every app has these for itself: taken everywhere, nothing could be copied.
const EVERYWHERE = /^Command\+(?:[ACFHKMNOPQSTVWXZ]|Tab|Space|,)$/;

/** Why something can't be an item's hotkey; null if it can. A modifier
 *  tapped twice can be one, ⇧ included: tapped alone, it types nothing. */
export function hotkeyProblem(hotkey: string): string | null {
  if (doubleTapOf(hotkey)) return null;
  if (!isValidAccelerator(hotkey)) return 'Use ⌘, ⌃ or ⌥ with another key';
  return EVERYWHERE.test(hotkey) ? 'Every app uses that one' : null;
}

/** Bindings read from disk, made sound: each alias and hotkey once. */
export function readBindings(
  value: unknown,
  takenAliases: readonly string[],
): Bindings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const aliases = new Set(takenAliases.map((alias) => alias.toLowerCase()));
  const hotkeys = new Set<string>();
  const entries: [string, Binding][] = [];
  for (const [itemId, entry] of Object.entries(value)) {
    if (!itemId || itemId.length > MAX_ID) continue;
    if (!entry || typeof entry !== 'object') continue;
    const { alias, hotkey, does } = entry as Record<string, unknown>;
    const binding: Binding = {};
    if (
      typeof alias === 'string' &&
      !aliasProblem(alias) &&
      !aliases.has(alias.toLowerCase())
    ) {
      aliases.add(alias.toLowerCase());
      binding.alias = alias;
    }
    if (
      typeof hotkey === 'string' &&
      !hotkeyProblem(hotkey) &&
      !hotkeys.has(hotkey) &&
      hotkeys.size < MAX_HOTKEYS
    ) {
      hotkeys.add(hotkey);
      binding.hotkey = hotkey;
      if (hasHotkeyMode(itemId) && isHotkeyMode(does) && does !== 'open') {
        binding.does = does;
      }
    }
    if (Object.keys(binding).length > 0) entries.push([itemId, binding]);
    if (entries.length >= MAX_BINDINGS) break;
  }
  return Object.fromEntries(entries);
}
