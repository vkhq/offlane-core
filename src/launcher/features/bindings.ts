// Aliases and hotkeys of items' own: the forms that set them, and holding
// the hotkeys. No Electron import: registering is passed in, so unit tests
// can load it.
import {
  aliasProblem,
  type Binding,
  type BindingRow,
  hotkeyProblem,
  MAX_BINDINGS,
  MAX_HOTKEYS,
  sameAlias,
} from '../../../shared/launcher/bindings';
import {
  hasHotkeyMode,
  HOTKEY_MODE_TITLES,
  HOTKEY_MODES,
  type HotkeyMode,
  isHotkeyMode,
} from '../../../shared/launcher/appActions';
import {
  type Quicklink,
  quicklinkIdOf,
  quicklinkItemId,
} from '../../../shared/launcher/quicklinks';
import {
  DOUBLE_TAP_REFUSED,
  doubleTapOf,
} from '../../../shared/launcher/hotkey';
import type { RunDone, RunResult } from '../../../shared/launcher/types';
import type { FormField, FormResult } from '../../../shared/launcher/views';
import type { LauncherStore } from '../store';
import type { Views } from '../views';

export interface HotkeyDeps {
  /** Whether macOS gave it; `settled`, when given, says so later, and
   *  `live`, when given, says so whenever asked (a double tap is heard
   *  once Input Monitoring is allowed, whenever that is). */
  register: (
    accelerator: string,
    onPress: () => void,
  ) => { ok: boolean; settled?: Promise<boolean>; live?: () => boolean };
  unregister: (accelerator: string) => void;
  onPress: (itemId: string) => void;
  /** The person is giving an item this hotkey: macOS may ask them now for
   *  what it needs. Why it can't be had yet, if it can't. */
  prepare?: (accelerator: string) => string | null;
}

/** The hotkeys held for items, and which of them macOS gave. */
export class ItemHotkeys {
  private readonly held = new Map<
    string,
    { accelerator: string; ok: boolean; live?: () => boolean }
  >();

  constructor(private readonly deps: HotkeyDeps) {}

  /** Holds these, by item id, and no others. */
  sync(wanted: ReadonlyMap<string, string>): void {
    for (const [itemId, { accelerator }] of this.held) {
      if (wanted.get(itemId) !== accelerator) this.drop(itemId);
    }
    for (const [itemId, accelerator] of wanted) {
      if (!this.held.has(itemId)) this.take(itemId, accelerator);
    }
  }

  /** Whether macOS gave an item its hotkey. */
  ok(itemId: string): boolean {
    const held = this.held.get(itemId);
    return held?.live?.() ?? held?.ok ?? false;
  }

  /** The person is giving an item this hotkey; why it can't be had yet, if
   *  it can't. */
  prepare(accelerator: string): string | null {
    return this.deps.prepare?.(accelerator) ?? null;
  }

  /** Holds every one held again, for a screen that has just joined and
   *  holds none of them yet. */
  retake(): void {
    const held = [...this.held];
    this.held.clear();
    for (const [itemId, { accelerator }] of held) {
      this.take(itemId, accelerator);
    }
  }

  private take(itemId: string, accelerator: string): void {
    const given = this.deps.register(accelerator, () =>
      this.deps.onPress(itemId),
    );
    const entry = {
      accelerator,
      ok: given.ok,
      ...(given.live && { live: given.live }),
    };
    this.held.set(itemId, entry);
    if (!given.settled) {
      if (!given.ok) this.refused(itemId, accelerator);
      return;
    }
    // A screen in another process says later whether macOS gave it. Only
    // the same hold is told: one let go of or taken again meanwhile isn't.
    given.settled.then(
      (ok) => {
        if (this.held.get(itemId) !== entry) return;
        entry.ok = ok;
        if (!ok) this.refused(itemId, accelerator);
      },
      () => {
        if (this.held.get(itemId) === entry) entry.ok = false;
      },
    );
  }

  private refused(itemId: string, accelerator: string): void {
    console.warn(`[launcher] Couldn't register ${accelerator} for ${itemId}`);
  }

  private drop(itemId: string): void {
    const held = this.held.get(itemId);
    // One that wasn't given may be another's: the launcher's own, even.
    if (held?.ok || held?.live) this.deps.unregister(held.accelerator);
    this.held.delete(itemId);
  }
}

export interface BindingsDeps {
  store: LauncherStore;
  views: Views;
  hotkeys: ItemHotkeys;
  /** Whether hotkeys are held now: the launcher is on. */
  on: () => boolean;
  /** An item's name, if it is still there. */
  nameOf: (itemId: string) => string | null;
  /** What has this as a snippet's keyword, which shares aliases' names. */
  keywordOwner?: (alias: string) => string | null;
  /** Whether an item was hidden or disabled: its hotkey isn't held while
   *  it is, and is again once it is back. */
  off?: (itemId: string) => boolean;
  /** The quicklinks as they are listed: one taken in from the Offlane
   *  folder has no alias here until all of the folder is in. */
  quicklinks?: () => readonly Quicklink[];
}

export class ItemBindings {
  constructor(private readonly deps: BindingsDeps) {}

  nameOf(itemId: string): string | null {
    return this.deps.nameOf(itemId);
  }

  private quicklinks(): readonly Quicklink[] {
    return this.deps.quicklinks?.() ?? this.deps.store.quicklinks();
  }

  /** Every alias, by item id, for ranking: quicklinks' among them. */
  aliases(): Record<string, string> {
    const { store } = this.deps;
    const all = new Map<string, string>();
    for (const [itemId, { alias }] of Object.entries(store.bindings())) {
      if (alias) all.set(itemId, alias);
    }
    for (const { id, alias } of this.quicklinks()) {
      if (alias) all.set(quicklinkItemId(id), alias);
    }
    return Object.fromEntries(all);
  }

  /** Whether something other than `itemId` has this alias. */
  aliasTaken(alias: string, itemId: string): boolean {
    return Object.entries(this.aliases()).some(
      ([id, other]) => id !== itemId && sameAlias(other, alias),
    );
  }

  /** Whether an item has this hotkey. */
  hotkeyTaken(hotkey: string, except?: string): boolean {
    return Object.entries(this.deps.store.bindings()).some(
      ([itemId, binding]) => itemId !== except && binding.hotkey === hotkey,
    );
  }

  /** Holds the hotkeys held now again, for a screen that has just joined. */
  retake(): void {
    if (this.deps.on()) this.deps.hotkeys.retake();
  }

  /** Holds the hotkeys that are wanted now. */
  sync(): void {
    const { store, hotkeys, on, off } = this.deps;
    hotkeys.sync(
      new Map(
        on()
          ? Object.entries(store.bindings()).flatMap(
              ([itemId, { hotkey }]): [string, string][] =>
                hotkey && !off?.(itemId) ? [[itemId, hotkey]] : [],
            )
          : [],
      ),
    );
  }

  // ---- Forms

  aliasForm(itemId: string): RunResult {
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: `Alias for ${this.need(itemId)}`,
        submit: 'Save Alias',
        fields: [
          {
            id: 'alias',
            kind: 'text',
            label: 'Alias',
            value: this.aliases()[itemId] ?? '',
            placeholder: 'dl',
            hint: 'Type just this to put it first. Leave it empty for none.',
          },
        ],
      },
      (values) => this.saveAlias(itemId, String(values.alias).trim()),
    );
  }

  private saveAlias(itemId: string, alias: string): FormResult {
    const wrong = this.setAlias(itemId, alias);
    if (wrong) return { kind: 'errors', errors: { alias: wrong } };
    return saved(alias ? `Alias set to “${alias}”` : 'Alias removed');
  }

  /** Gives an item this alias, or none for an empty one. Why it can't be
   *  had, if it can't; it throws for an item that isn't there. */
  setAlias(itemId: string, alias: string): string | null {
    this.need(itemId);
    const { store } = this.deps;
    if (alias) {
      const keyword = this.deps.keywordOwner?.(alias);
      const wrong =
        aliasProblem(alias) ??
        (this.aliasTaken(alias, itemId)
          ? 'Something else has that alias'
          : keyword
            ? `${keyword} has that as its keyword`
            : null);
      if (wrong) return wrong;
    }
    const id = quicklinkIdOf(itemId);
    if (id === null) this.change(itemId, { alias: alias || undefined });
    else {
      const link = this.quicklinks().find((one) => one.id === id);
      if (!link) throw new Error('That quicklink isn’t there any more');
      const { alias: before, ...rest } = link;
      // A name that was only its alias goes with it.
      const name = alias && rest.name === before ? alias : rest.name;
      store.saveQuicklink({ ...rest, name, ...(alias && { alias }) });
    }
    return null;
  }

  /** What an item's hotkey does when pressed: for any but an app, and for
   *  an app unless the person chose otherwise, what ↵ does. */
  hotkeyMode(itemId: string): HotkeyMode {
    const does = this.deps.store.bindings()[itemId]?.does;
    return hasHotkeyMode(itemId) && does ? does : 'open';
  }

  hotkeyForm(itemId: string): RunResult {
    const modes = hasHotkeyMode(itemId);
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: `Hotkey for ${this.need(itemId)}`,
        submit: 'Save Hotkey',
        fields: [
          {
            id: 'hotkey',
            kind: 'hotkey',
            label: 'Hotkey',
            value: this.deps.store.bindings()[itemId]?.hotkey ?? '',
            hint: 'Press it, with ⌘, ⌃ or ⌥, or tap one of ⌘, ⌃, ⌥ or ⇧ twice. It works in every app, without opening the launcher. ⌫ clears it.',
          },
          // An app's can also show or hide it.
          ...(modes
            ? [
                {
                  id: 'does',
                  kind: 'dropdown',
                  label: 'When Pressed',
                  value: this.hotkeyMode(itemId),
                  options: HOTKEY_MODES.map((mode) => ({
                    value: mode,
                    label: HOTKEY_MODE_TITLES[mode],
                  })),
                  hint: 'Show or Hide hides the app if it is in front, and otherwise opens it. Hide never opens it.',
                } satisfies FormField,
              ]
            : []),
        ],
      },
      (values) =>
        this.saveHotkey(
          itemId,
          String(values.hotkey),
          modes ? values.does : undefined,
        ),
    );
  }

  private saveHotkey(
    itemId: string,
    hotkey: string,
    does?: unknown,
  ): FormResult {
    if (does !== undefined && !isHotkeyMode(does)) {
      return { kind: 'errors', errors: { does: 'Choose one of these' } };
    }
    const wrong = this.setHotkey(itemId, hotkey, does);
    if (wrong) return { kind: 'errors', errors: { hotkey: wrong } };
    return saved(hotkey ? 'Hotkey set' : 'Hotkey removed');
  }

  /** Gives an item this hotkey, or none for an empty one; for an app,
   *  with what it does when pressed (as it was, if that isn't said). Why
   *  it can't be had, if it can't; it throws for an item that isn't there. */
  setHotkey(itemId: string, hotkey: string, does?: HotkeyMode): string | null {
    this.need(itemId);
    if (does !== undefined && does !== 'open' && !hasHotkeyMode(itemId)) {
      return 'Only an app’s hotkey can do that';
    }
    const { store, hotkeys, on } = this.deps;
    const before = store.bindings()[itemId]?.hotkey;
    if (hotkey && hotkey !== before) {
      const problem = hotkeyProblem(hotkey);
      if (problem) return problem;
      if (hotkey === store.getSettings().hotkey) {
        return 'The launcher itself has that one';
      }
      if (this.hotkeyTaken(hotkey, itemId)) {
        return 'Another item has that one';
      }
      const others = Object.entries(store.bindings()).filter(
        ([id, binding]) => id !== itemId && binding.hotkey,
      );
      if (others.length >= MAX_HOTKEYS) {
        return `${MAX_HOTKEYS} items can have a hotkey at most`;
      }
      if (on() && !this.deps.off?.(itemId)) {
        const notYet = hotkeys.prepare(hotkey);
        if (notYet) return notYet;
      }
    }
    const mode = does ?? this.hotkeyMode(itemId);
    const kept = store.bindings()[itemId]?.does;
    this.change(itemId, {
      hotkey: hotkey || undefined,
      does: hotkey && mode !== 'open' ? mode : undefined,
    });
    if (
      hotkey &&
      hotkey !== before &&
      on() &&
      !this.deps.off?.(itemId) &&
      !hotkeys.ok(itemId)
    ) {
      // Not to be had: as it was.
      this.change(itemId, { hotkey: before, does: kept });
      return doubleTapOf(hotkey)
        ? DOUBLE_TAP_REFUSED
        : 'Another app is using it, or macOS refused it';
    }
    return null;
  }

  private need(itemId: string): string {
    const name = this.deps.nameOf(itemId);
    if (name === null) throw new Error('That isn’t there any more');
    return name;
  }

  private change(itemId: string, change: Binding): void {
    const { store } = this.deps;
    const all = store.bindings();
    if (!(itemId in all) && Object.keys(all).length >= MAX_BINDINGS) {
      throw new Error('There are too many aliases and hotkeys');
    }
    store.saveBinding(itemId, { ...all[itemId], ...change });
    this.sync();
  }

  // ---- Settings

  /** Those set, for Settings › Launcher. */
  rows(): BindingRow[] {
    const { store, hotkeys, nameOf, on, off } = this.deps;
    return Object.entries(store.bindings())
      .map(([itemId, binding]): BindingRow => {
        const isOff = off?.(itemId) ?? false;
        return {
          itemId,
          title: nameOf(itemId) ?? `${itemId} (not found)`,
          ...binding,
          // Not held while its item is off, which is no fault of macOS.
          ...(binding.hotkey &&
            !isOff && { hotkeyOk: !on() || hotkeys.ok(itemId) }),
          ...(isOff && { off: true }),
        };
      })
      .sort((a, b) => a.title.localeCompare(b.title));
  }

  /** Deletes one's alias, its hotkey or both, whether or not its item is
   *  still there. A quicklink's alias is kept with it, and goes through
   *  setAlias instead. */
  drop(itemId: string, part: { alias?: boolean; hotkey?: boolean }): void {
    const { alias, hotkey, does } = this.deps.store.bindings()[itemId] ?? {};
    this.deps.store.saveBinding(itemId, {
      ...(!part.alias && { alias }),
      ...(!part.hotkey && { hotkey, does }),
    });
    this.sync();
  }

  /** Deletes one's alias and hotkey; `itemId` is untrusted. */
  remove(itemId: unknown): void {
    if (typeof itemId !== 'string') throw new Error('Not an item');
    this.deps.store.saveBinding(itemId, {});
    this.sync();
  }
}

const saved = (toast: string): RunDone => ({
  kind: 'done',
  hide: false,
  pop: true,
  toast,
});
