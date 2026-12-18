// SPDX-License-Identifier: GPL-3.0-or-later
// Pins and Hide from Launcher: the one owner of what is kept at the top and
// what is never listed, in launcher.json. Items (tools, commands, apps,
// folders, and System Settings' panes and options) are pinned to the empty
// launcher; actions offered for held files are pinned for their kind of
// file. The page names items by id and held rows by the ids main handed
// out; both are checked here. No Electron import, so unit tests can load
// it.
import type { FileKind } from '../../../shared/fileKinds';
import {
  commonKind,
  type HeldRow,
  heldKindOf,
} from '../../../shared/launcher/held';
import {
  actionKeyOf,
  keptWhenGone,
  MAX_HIDDEN,
  MAX_PINS,
  pinnable,
  type PinRow,
  type PinState,
} from '../../../shared/launcher/pins';
import { settingTitleFromId } from '../../../shared/launcher/settingsPanes';
import type {
  ActionId,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import { UNDO_KEY_MS } from '../../../shared/launcher/undo';
import type { Hidden, LauncherStore, Pins as Kept } from '../store';

export interface PinsDeps {
  store: Pick<LauncherStore, 'pins' | 'hidden' | 'savePins'>;
  /** An item's name, if it is there; undefined while that can't be known
   *  yet (the apps not yet read). */
  nameOf: (itemId: string) => string | null | undefined;
  /** An action's name ("Convert to MP3"), if its tool still offers it. */
  actionName: (key: string) => string | null;
  /** The row main handed out for what is held now, and the kinds of the
   *  files held. */
  heldRow: (itemId: string) => { row: HeldRow; kinds: FileKind[] } | null;
  /** Told after every change, so what hangs on it (the hotkeys held)
   *  follows. */
  changed?: () => void;
  /** The time now, for how long ⌘Z still undoes a hide. */
  now?: () => number;
  /** Told each time what ⌘Z would take back here may have changed: a hide
   *  done, undone, or no longer the newest thing done. */
  undoChanged?: () => void;
}

/** A hide that ⌘Z can still take back. */
interface LastHide {
  at: number;
  /** A command's is said as disabled. */
  command: boolean;
  /** What was kept before it, and after: put back whole only if nothing
   *  else has changed since. */
  before: { pins: Kept; hidden: Hidden };
  after: string;
  where: 'items' | 'actions';
  key: string;
}

/** What Pin, Unpin and Hide from Launcher are, among actions. */
export const PIN_ACTIONS: readonly ActionId[] = ['pin', 'unpin', 'hide-item'];

const done = (toast: string): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
});

export class Pins {
  /** The newest hide, while it can be undone. Memory only. */
  private lastHide: LastHide | null = null;

  constructor(private readonly deps: PinsDeps) {}

  /** Whether an item was hidden or disabled: it is listed nowhere, its
   *  hotkey isn't held and its link runs nothing. */
  isOff(itemId: string): boolean {
    return this.deps.store.hidden().items.includes(itemId);
  }

  /**
   * ⌘Z just after Hide from Launcher or Disable Command: brings it back,
   * pinned where it was. Says what was done, or null when there is no hide
   * new enough to undo, so something else's undo can be tried.
   */
  undoHide(): string | null {
    const last = this.lastHide;
    const undoable = this.undoableHide();
    this.lastHide = null;
    if (!last || !undoable) return null;
    const hidden = this.deps.store.hidden();
    if (this.kept() === last.after) {
      this.save(last.before.pins, last.before.hidden);
    } else {
      // Something else changed since: only this one comes back.
      this.save(this.copy(), {
        items: hidden.items.filter(
          (key) => last.where !== 'items' || key !== last.key,
        ),
        actions: hidden.actions.filter(
          (key) => last.where !== 'actions' || key !== last.key,
        ),
      });
    }
    this.lastHide = null;
    return last.command ? 'Enabled again' : 'Shown again';
  }

  /** The hide ⌘Z would take back now, and the last moment it would; null
   *  for none. Changes nothing: undoHide asks it too, so the two agree. */
  undoableHide(): { until: number } | null {
    const last = this.lastHide;
    if (!last) return null;
    const until = last.at + UNDO_KEY_MS;
    if ((this.deps.now ?? Date.now)() > until) return null;
    // Brought back in Settings meanwhile: there is nothing to undo.
    if (!this.deps.store.hidden()[last.where].includes(last.key)) return null;
    return { until };
  }

  /** All that is kept, as text, to tell whether it has changed. */
  private kept(): string {
    return JSON.stringify([this.deps.store.pins(), this.deps.store.hidden()]);
  }

  /** What the launcher page is told. */
  state(): PinState {
    const { items } = this.deps.store.pins();
    return {
      pinned: [...items],
      hidden: [...this.deps.store.hidden().items],
    };
  }

  /** The actions pinned for files of a kind, in order. */
  pinnedFor(kind: FileKind): string[] {
    const { actions } = this.deps.store.pins();
    return Object.hasOwn(actions, kind) ? [...actions[kind]] : [];
  }

  /** The actions never offered for held files. */
  hiddenActions(): ReadonlySet<string> {
    return new Set(this.deps.store.hidden().actions);
  }

  /** Whether ⌘K offers this action for this item now: Pin or Unpin as it
   *  is, and Hide; for a held row, only a tool's, for files of one kind. */
  offers(itemId: string, action: ActionId): boolean {
    if (!PIN_ACTIONS.includes(action)) return true;
    const target = this.target(itemId);
    if (!target) return false;
    const pinned = this.isPinned(target);
    if (action === 'pin') return !pinned;
    if (action === 'unpin') return pinned;
    return true;
  }

  /** Does Pin, Unpin or Hide from Launcher. Pin on what is pinned already
   *  unpins it (⌘⇧P from the list). A held row's change shows the next
   *  time files are held, so nothing moves under the selection now. */
  run(itemId: string, action: ActionId): RunResult {
    const target = this.target(itemId);
    if (!target) throw new Error('That can’t be pinned');
    const pins = this.copy();
    const hidden: Hidden = {
      items: [...this.deps.store.hidden().items],
      actions: [...this.deps.store.hidden().actions],
    };
    const list =
      target.kind === null ? pins.items : (pins.actions[target.kind] ??= []);
    const at = list.indexOf(target.key);
    if (action === 'hide-item') {
      const before = {
        pins: this.copy(),
        hidden: { items: [...hidden.items], actions: [...hidden.actions] },
      };
      // Hidden, it is pinned nowhere.
      const where = target.kind === null ? hidden.items : hidden.actions;
      if (!where.includes(target.key)) {
        if (where.length >= MAX_HIDDEN) {
          return done(`Up to ${MAX_HIDDEN} can be hidden`);
        }
        where.push(target.key);
      }
      if (target.kind === null) {
        pins.items = pins.items.filter((key) => key !== target.key);
      } else {
        for (const kind of Object.keys(pins.actions)) {
          pins.actions[kind] = pins.actions[kind].filter(
            (key) => key !== target.key,
          );
        }
      }
      this.save(pins, hidden);
      const command = target.kind === null && target.key.startsWith('command:');
      this.lastHide = {
        at: (this.deps.now ?? Date.now)(),
        command,
        before,
        after: this.kept(),
        where: target.kind === null ? 'items' : 'actions',
        key: target.key,
      };
      this.deps.undoChanged?.();
      return {
        ...done(
          command
            ? 'Disabled. ⌘Z undoes it; Settings › Launcher turns it back on.'
            : 'Hidden. ⌘Z undoes it; Settings › Launcher brings it back.',
        ),
        slow: true,
      };
    }
    if (at !== -1) {
      list.splice(at, 1);
      this.save(pins, hidden);
      return done('Unpinned');
    }
    if (action === 'unpin') return done('It isn’t pinned');
    if (list.length >= MAX_PINS) {
      return done(`Up to ${MAX_PINS} can be pinned. Unpin one first.`);
    }
    list.push(target.key);
    this.save(pins, hidden);
    return done(
      target.kind === null ? 'Pinned' : `Pinned for ${plural(target.kind)}`,
    );
  }

  /** What is pinned and hidden, for Settings › Launcher, by name. */
  rows(): PinRow[] {
    const { items, actions } = this.deps.store.pins();
    const hidden = this.deps.store.hidden();
    // A setting away from this Mac is still named, from its id, as no more
    // of it is kept.
    const name = (id: string) =>
      this.deps.nameOf(id) ?? `${settingTitleFromId(id) ?? id} (not found)`;
    const action = (key: string) =>
      this.deps.actionName(key) ?? `${key} (not found)`;
    return [
      ...items.map((id): PinRow => ({ id, title: name(id), what: 'pin' })),
      ...Object.entries(actions).flatMap(([kind, keys]) =>
        keys.map((key): PinRow => ({
          id: `action:${kind}:${key}`,
          title: action(key),
          what: 'pin',
          kind: kind as FileKind,
        })),
      ),
      ...hidden.items.map((id): PinRow => ({
        id,
        title: name(id),
        what: 'hidden',
      })),
      ...hidden.actions.map((key): PinRow => ({
        id: `hidden-action:${key}`,
        title: action(key),
        what: 'hidden',
      })),
    ];
  }

  /** Settings › Launcher: unpins one, or brings one hidden back; `id`, as
   *  `rows` gave it, is untrusted. */
  remove(id: unknown): void {
    if (typeof id !== 'string' || id.length > 512) throw new Error('Not a pin');
    const pins = this.copy();
    const hidden = this.deps.store.hidden();
    const action = /^action:([a-z]+):(.+)$/.exec(id);
    const hiddenAction = /^hidden-action:(.+)$/.exec(id)?.[1];
    this.save(
      {
        items: pins.items.filter((key) => key !== id),
        actions: Object.fromEntries(
          Object.entries(pins.actions).map(([kind, keys]) => [
            kind,
            keys.filter((key) => !(action?.[1] === kind && action[2] === key)),
          ]),
        ),
      },
      {
        items: hidden.items.filter((key) => key !== id),
        actions: hidden.actions.filter((key) => key !== hiddenAction),
      },
    );
  }

  /**
   * Lets go quietly of what no longer exists: an item `exists` says isn't
   * there (false; undefined while that can't be known yet, as for apps
   * before they are read), and an action whose tool no longer offers it.
   * A System Settings pane or option is kept whatever is said of it now
   * (keptWhenGone), so that it comes back with the setting.
   */
  prune(exists: (itemId: string) => boolean | undefined): void {
    const { items, actions } = this.deps.store.pins();
    const hidden = this.deps.store.hidden();
    const there = (id: string) => keptWhenGone(id) || exists(id) !== false;
    const offered = (key: string) => this.deps.actionName(key) !== null;
    const pins: Kept = {
      items: items.filter(there),
      actions: Object.fromEntries(
        Object.entries(actions)
          .map(([kind, keys]) => [kind, keys.filter(offered)] as const)
          .filter(([, keys]) => keys.length > 0),
      ),
    };
    const kept: Hidden = {
      items: hidden.items.filter(there),
      actions: hidden.actions.filter(offered),
    };
    const same =
      pins.items.length === items.length &&
      kept.items.length === hidden.items.length &&
      kept.actions.length === hidden.actions.length &&
      Object.keys(actions).every(
        (kind) => pins.actions[kind]?.length === actions[kind].length,
      );
    if (!same) this.save(pins, kept);
  }

  /** What an id names, to pin or hide: an item, or a held row's action
   *  for files of one kind. */
  private target(
    itemId: string,
  ): { kind: FileKind | null; key: string } | null {
    if (pinnable(itemId)) return { kind: null, key: itemId };
    if (!itemId.startsWith('held:')) return null;
    const found = this.deps.heldRow(itemId);
    const key = found && actionKeyOf(found.row);
    if (!found || !key) return null;
    const kind = heldKindOf(found.row.id) ?? commonKind(found.kinds);
    return kind === 'file' ? null : { kind, key };
  }

  private isPinned({ kind, key }: { kind: FileKind | null; key: string }) {
    const pins = this.deps.store.pins();
    return kind === null
      ? pins.items.includes(key)
      : (pins.actions[kind] ?? []).includes(key);
  }

  private copy(): Kept {
    const { items, actions } = this.deps.store.pins();
    return {
      items: [...items],
      actions: Object.fromEntries(
        Object.entries(actions).map(([kind, keys]) => [kind, [...keys]]),
      ),
    };
  }

  private save(pins: Kept, hidden: Hidden): void {
    this.deps.store.savePins(
      {
        items: pins.items,
        actions: Object.fromEntries(
          Object.entries(pins.actions).filter(([, keys]) => keys.length > 0),
        ),
      },
      hidden,
    );
    // Whatever it was, a hide older than this change is no longer the
    // newest thing done; run() sets its own after saving.
    this.lastHide = null;
    this.deps.changed?.();
    this.deps.undoChanged?.();
  }
}

/** "videos", "images": files of a kind. */
const plural = (kind: FileKind) =>
  kind === 'audio' ? 'sound files' : kind === 'pdf' ? 'PDFs' : `${kind}s`;
