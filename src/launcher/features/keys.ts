// SPDX-License-Identifier: GPL-3.0-or-later
// Settings › Keys and Names: every short name and hotkey in one list, and
// changing or removing each from there. It keeps nothing itself: an item's
// alias and hotkey are the bindings', a quicklink's alias is kept with the
// link, a snippet's keyword with the snippet, and the launcher's hotkey in
// its settings, and each is changed through its one owner. No Electron
// import, so unit tests can load it.
import type { BindingRow } from '../../../shared/launcher/bindings';
import { mayHaveHotkey } from '../../../shared/launcher/commands';
import { doubleTapOf, isValidHotkey } from '../../../shared/launcher/hotkey';
import {
  type KeysChanged,
  type KeysEntry,
  keysKindOf,
  type KeysPage,
  keysPart,
  LAUNCHER_ROW_ID,
  mostUsed,
  orderKeys,
  suggestHotkeys,
  withProblems,
} from '../../../shared/launcher/keysPage';
import {
  type Quicklink,
  quicklinkIdOf,
  quicklinkItemId,
} from '../../../shared/launcher/quicklinks';
import { settingTitleFromId } from '../../../shared/launcher/settingsPanes';
import { snippetIdOf, snippetItemId } from '../../../shared/launcher/snippets';
import type { LauncherStore } from '../store';
import type { ItemBindings } from './bindings';
import type { Snippets } from './snippets';
import type { SystemHotkeys } from './systemHotkeys';

export interface KeysDeps {
  store: Pick<
    LauncherStore,
    'bindings' | 'quicklinks' | 'getSettings' | 'learnt'
  >;
  bindings: Pick<
    ItemBindings,
    'rows' | 'setAlias' | 'setHotkey' | 'drop' | 'hotkeyTaken'
  >;
  snippets: Pick<Snippets, 'keywords' | 'setKeyword'>;
  system: Pick<SystemHotkeys, 'list' | 'refresh'>;
  /** An item's name, if it is still there. */
  nameOf: (itemId: string) => string | null;
  /** The quicklinks as they are listed: one taken in from the Offlane
   *  folder isn't, until all of the folder is in. */
  quicklinks?: () => readonly Quicklink[];
  /** Whether an item was hidden or disabled. */
  off: (itemId: string) => boolean;
  /** Whether System Settings' panes and options are known as this Mac has
   *  them now, so that one not named is truly gone from it. */
  settingsKnown?: () => boolean;
  /** Whether macOS gave the launcher its hotkey; true while it holds none. */
  launcherHotkeyOk: () => boolean;
  /** Takes this as the launcher's hotkey, if it can be had; whether it
   *  was. */
  setLauncherHotkey: (hotkey: string) => Promise<boolean>;
  now?: () => number;
}

/** What the page asks to change: only the parts named. An empty one, or
 *  null, removes it. */
export interface KeysChange {
  itemId: string;
  alias?: string | null;
  hotkey?: string | null;
}

/** How many of those used most are looked at for the few offered a hotkey:
 *  some have no key left to offer. */
const LOOKED_AT = 20;

/** The kinds something used a lot may be offered a hotkey for. */
const SUGGESTED = new Set([
  'tool',
  'action',
  'command',
  'app',
  'setting',
  'quicklink',
  'script',
]);

/** What something that isn't there any more is called: an app by its
 *  file's name, a System Settings row by what its id says, anything else by
 *  no name at all, as its id may be a path or a random number. */
function missingTitle(itemId: string): string {
  const app = /^app:.*?([^/]+?)(?:\.app)?\/?$/.exec(itemId);
  return app ? app[1] : (settingTitleFromId(itemId) ?? 'No Longer There');
}

export class KeysAndNames {
  constructor(private readonly deps: KeysDeps) {}

  /** Every row, in the page's order, before its problems are found. */
  private entries(): KeysEntry[] {
    const { store, bindings, snippets, nameOf, launcherHotkeyOk } = this.deps;
    const settings = store.getSettings();
    const entries = new Map<string, KeysEntry>();
    entries.set(LAUNCHER_ROW_ID, {
      itemId: LAUNCHER_ROW_ID,
      kind: 'launcher',
      title: 'Show Launcher',
      hotkey: settings.hotkey,
      ...(settings.enabled ? { hotkeyOk: launcherHotkeyOk() } : { off: true }),
      can: { alias: false, hotkey: true, remove: false },
    });
    for (const row of bindings.rows()) {
      entries.set(row.itemId, this.entry(row, nameOf(row.itemId)));
    }
    // A quicklink's alias is kept with it, so its row may be new here.
    const links = this.deps.quicklinks?.() ?? store.quicklinks();
    for (const { id, name, alias } of links) {
      if (!alias) continue;
      const itemId = quicklinkItemId(id);
      const before = entries.get(itemId);
      entries.set(itemId, {
        ...(before ?? this.entry({ itemId, title: name }, name)),
        alias,
      });
    }
    for (const { id, name, keyword } of snippets.keywords()) {
      const itemId = snippetItemId(id);
      entries.set(itemId, {
        itemId,
        kind: 'snippet',
        title: name,
        alias: keyword,
        can: { alias: true, hotkey: false, remove: true },
      });
    }
    return orderKeys([...entries.values()]);
  }

  /** A row for an item with an alias or a hotkey of its own. */
  private entry(row: BindingRow, name: string | null): KeysEntry {
    const { itemId, alias, hotkey, hotkeyOk, off } = row;
    const kind = keysKindOf(itemId);
    // Said only once the Mac's settings are known: until then, one not
    // named may only not have been read yet.
    const missing =
      name === null &&
      kind === 'setting' &&
      (this.deps.settingsKnown?.() ?? false);
    return {
      itemId,
      // One that isn't there keeps its kind where its id says it, so the
      // apps stay together while they are still being read.
      kind,
      title: name ?? missingTitle(itemId),
      ...(alias && { alias }),
      ...(hotkey && { hotkey }),
      ...(hotkeyOk !== undefined && { hotkeyOk }),
      ...((off || name === null) && { off: true }),
      ...(missing && { missing: true }),
      can:
        name === null
          ? { alias: false, hotkey: false, remove: true }
          : { alias: true, hotkey: mayHaveHotkey(itemId), remove: true },
    };
  }

  /** One part of the page, from row `from`; macOS's own shortcuts are read
   *  again for the first. */
  async page(from = 0): Promise<KeysPage> {
    const { system } = this.deps;
    if (from === 0) await system.refresh();
    const known = system.list();
    const entries = this.entries();
    const rows = withProblems(entries, known);
    return {
      ...keysPart(rows, from),
      ...(from === 0 && { suggestions: this.suggestions(entries) }),
      systemKnown: known !== null,
    };
  }

  /** Hotkeys for what is used most and has none. */
  private suggestions(entries: readonly KeysEntry[]) {
    const { store, system, nameOf, off } = this.deps;
    const keyed = new Set(
      entries.filter(({ hotkey }) => hotkey).map(({ itemId }) => itemId),
    );
    const names = new Map<string, string>();
    const wanted = mostUsed(
      store.learnt().frecency,
      (this.deps.now ?? Date.now)(),
      (itemId) => {
        if (keyed.has(itemId) || !SUGGESTED.has(keysKindOf(itemId))) {
          return false;
        }
        if (!mayHaveHotkey(itemId) || off(itemId)) return false;
        const name = nameOf(itemId);
        if (name !== null) names.set(itemId, name);
        return name !== null;
      },
      LOOKED_AT,
    ).map((itemId) => ({ itemId, title: names.get(itemId) ?? '' }));
    const taken = [
      ...entries.flatMap(({ hotkey }) => hotkey ?? []),
      ...(system.list() ?? []).map(({ accelerator }) => accelerator),
    ];
    // The launcher's own row is not an item's hotkey.
    return suggestHotkeys(wanted, taken, keyed.size - 1);
  }

  /** Changes a row's short name, its hotkey or both; every argument is
   *  untrusted. What can't be had is said beside the page as it is now. */
  async set(change: KeysChange): Promise<KeysChanged> {
    const { itemId } = change;
    const errors: NonNullable<KeysChanged['errors']> = {};
    const alias = change.alias === null ? '' : change.alias?.trim();
    const hotkey = change.hotkey === null ? '' : change.hotkey;
    if (hotkey && !isValidHotkey(hotkey)) {
      errors.hotkey = 'Use ⌘, ⌃ or ⌥ with another key';
    } else if (itemId === LAUNCHER_ROW_ID) {
      if (alias !== undefined) errors.alias = 'The launcher has no short name';
      if (hotkey !== undefined) {
        const wrong = await this.setLauncher(hotkey);
        if (wrong) errors.hotkey = wrong;
      }
    } else if (snippetIdOf(itemId) !== null) {
      if (hotkey) errors.hotkey = 'A snippet can’t have a hotkey';
      if (alias !== undefined) {
        const wrong = await this.deps.snippets.setKeyword(
          snippetIdOf(itemId) ?? '',
          alias,
        );
        if (wrong) errors.alias = wrong;
      }
    } else {
      if (alias !== undefined) {
        const wrong = this.setAlias(itemId, alias);
        if (wrong) errors.alias = wrong;
      }
      if (hotkey !== undefined) {
        const wrong = this.setHotkey(itemId, hotkey);
        if (wrong) errors.hotkey = wrong;
      }
    }
    return {
      page: await this.page(),
      ...(Object.keys(errors).length > 0 && { errors }),
    };
  }

  private async setLauncher(hotkey: string): Promise<string | null> {
    if (!hotkey) return 'The launcher needs a hotkey';
    // The screen holds the launcher's own, and it can hold only keys.
    if (doubleTapOf(hotkey)) return 'Use ⌘, ⌃ or ⌥ with another key';
    if (this.deps.bindings.hotkeyTaken(hotkey)) return 'An item has that one';
    return (await this.deps.setLauncherHotkey(hotkey))
      ? null
      : 'Another app is using it, or macOS refused it';
  }

  private setAlias(itemId: string, alias: string): string | null {
    const { bindings } = this.deps;
    // Removed from the bindings whether or not its item is still there; a
    // quicklink's is the link's own to remove.
    if (!alias && quicklinkIdOf(itemId) === null) {
      bindings.drop(itemId, { alias: true });
      return null;
    }
    return bindings.setAlias(itemId, alias);
  }

  private setHotkey(itemId: string, hotkey: string): string | null {
    const { bindings } = this.deps;
    if (!hotkey) {
      bindings.drop(itemId, { hotkey: true });
      return null;
    }
    if (!mayHaveHotkey(itemId)) {
      return 'It asks before it runs, so it can’t have a hotkey';
    }
    return bindings.setHotkey(itemId, hotkey);
  }
}
