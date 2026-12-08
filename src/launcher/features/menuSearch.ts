// SPDX-License-Identifier: GPL-3.0-or-later
// Menu Search in the launcher: the menu commands of the app in front, in a
// list searched by their path, and ↵ to use one once the panel has hidden.
//
// What an app's menus hold is read by the native part, within a time
// budget, and kept by app and window: an app's menus change with the
// window in front. Once Menu Search has been used, they are read again
// each time the launcher opens, so the list is up to date by the time it
// is asked for; a list kept from before shows at once meanwhile, and is
// replaced when the new one comes. Nothing is read without Accessibility,
// and nothing is ever read of an app before the person has used Menu
// Search. What is listed and how it is found is decided in
// shared/launcher/menus.ts. No Electron import: what reaches outside is
// passed in, so unit tests can load it.
import {
  type CheckedItem,
  type CheckedRun,
  describeActions,
} from '../../../shared/launcher/commands';
import {
  allowRow,
  MENU_AGAIN_ID,
  MENU_ALLOW_ID,
  MENU_BUDGET_MS,
  MENU_GRACE_MS,
  menuCacheKey,
  type MenuCommand,
  menuItemId,
  type MenuList,
  menuPathText,
  menuRowAction,
  menuSections,
  readMenus,
} from '../../../shared/launcher/menus';
import type { Strictness } from '../../../shared/launcher/rank';
import type {
  ActionDescriptor,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { ViewSection } from '../../../shared/launcher/views';
import type { FrontApp, LauncherNative } from '../../native/launcher';
import type { Views } from '../views';

/** How many apps' menus are kept: those used most lately. */
export const MENU_CACHE_SIZE = 12;

export interface MenuSearchDeps {
  native: () => Pick<
    LauncherNative,
    'frontmostApp' | 'menuItems' | 'pressMenuItem' | 'windowTitle'
  > | null;
  views: Pick<Views, 'push' | 'patch'>;
  /** Whether Offlane has Accessibility, without asking. */
  trusted: () => boolean;
  /** Asks for it, or shows where in System Settings it is given. */
  askAccessibility: () => Promise<void>;
  /** The panel goes, now: an item is used in the app behind it. */
  hidePanel: () => Promise<void>;
  /** Says something once the panel has hidden. */
  tell: (title: string, body: string) => void;
  /** How strictly what is typed is matched (Settings › Launcher). */
  strictness: () => Strictness;
  /** Waits; a test's own clock in tests. */
  wait?: (ms: number) => Promise<void>;
  /** The tests' hidden mode: no other app is ever read or pressed. */
  hidden?: boolean;
}

/** An app whose menus are read: the one in front. */
interface App {
  pid: number;
  name: string;
}

/** What was read of an app with a window in front. */
interface Kept {
  app: App;
  list: MenuList;
}

/** One open list of an app's commands, with what is typed in it now. */
interface Session {
  viewId: string;
  key: string;
  app: App;
  list: MenuList;
  query: string;
}

/** A row handed out this show: the command it names, in which app. */
interface Handed {
  pid: number;
  app: string;
  path: string[];
  enabled: boolean;
}

/** What came of a read: the menus, none (the app has no menu bar, or
 *  Accessibility was taken away), a failure, or no answer in time. */
type ReadAnswer = MenuList | 'none' | 'failed' | 'slow';

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

export class MenuSearch {
  /** What was read, by app and window, the most lately used last. */
  private readonly kept = new Map<string, Kept>();
  /** Reads under way, by app and window: never two of one at once. */
  private readonly reading = new Map<string, Promise<MenuList | null>>();
  private readonly sessions = new Set<Session>();
  /** The rows handed out this show, by id, and each command's id, so that
   *  a command keeps its id when its list is read again. */
  private readonly handed = new Map<string, Handed>();
  private readonly ids = new Map<string, string>();
  private counter = 0;
  /** Whether the row that asks for Accessibility is out this show. */
  private asking = false;
  /** Whether Menu Search has been used since the core started: until it
   *  has, no app's menus are read as the launcher opens. */
  private used = false;

  constructor(private readonly deps: MenuSearchDeps) {}

  /** The native part, if it can read and press menus. */
  private native() {
    if (this.deps.hidden) return null;
    const native = this.deps.native();
    return native?.menuItems && native.pressMenuItem ? native : null;
  }

  /** The app in front, and the key of what it shows now. */
  private front(): { app: App; key: string } | null {
    const native = this.native();
    const front: FrontApp | null | undefined = native?.frontmostApp();
    if (!native || !front || !(front.pid > 0)) return null;
    let title: string | null = null;
    try {
      title = native.windowTitle?.(front.pid) ?? null;
    } catch (error) {
      console.warn('[launcher] The window in front couldn’t be asked:', error);
    }
    return {
      app: { pid: front.pid, name: front.name || 'The app in front' },
      key: menuCacheKey(front.pid, typeof title === 'string' ? title : null),
    };
  }

  // ---- Reading

  /** Reads an app's menus, or joins the read of them under way. What is
   *  read is kept, and shown in every list of it that is open. */
  private read(app: App, key: string): Promise<MenuList | null> {
    const under = this.reading.get(key);
    if (under) return under;
    const native = this.native();
    if (!native?.menuItems) return Promise.resolve(null);
    const reading = native
      .menuItems(app.pid, MENU_BUDGET_MS)
      .then((raw) => {
        if (raw === null || raw === undefined) return null;
        const list = readMenus(raw);
        this.keep(key, { app, list });
        this.refresh(key);
        return list;
      })
      .finally(() => this.reading.delete(key));
    this.reading.set(key, reading);
    return reading;
  }

  /** A read, waited for no longer than its budget and a little more. One
   *  that comes later is still kept, for the next time. */
  private async readInTime(app: App, key: string): Promise<ReadAnswer> {
    const reading = this.read(app, key).then(
      (list): ReadAnswer => list ?? 'none',
      (error: unknown): ReadAnswer => {
        console.warn('[launcher] The menus couldn’t be read:', error);
        return 'failed';
      },
    );
    const wait = this.deps.wait ?? sleep;
    return Promise.race([
      reading,
      wait(MENU_BUDGET_MS + MENU_GRACE_MS).then((): ReadAnswer => 'slow'),
    ]);
  }

  private keep(key: string, kept: Kept): void {
    this.kept.delete(key);
    this.kept.set(key, kept);
    while (this.kept.size > MENU_CACHE_SIZE) {
      const oldest = this.kept.keys().next().value;
      if (oldest === undefined) break;
      this.kept.delete(oldest);
    }
  }

  /** The launcher has opened: once Menu Search has been used, the menus of
   *  the app in front are read again, never waited for. */
  shown(): void {
    if (!this.used || !this.deps.trusted()) return;
    const front = this.front();
    if (!front) return;
    this.read(front.app, front.key).catch((error: unknown) =>
      console.warn('[launcher] The menus couldn’t be read:', error),
    );
  }

  // ---- The list

  /** Opens the list of the app in front's menu commands. */
  async open(): Promise<RunResult> {
    if (!this.native()) {
      return note('Menu Search isn’t available on this Mac');
    }
    if (!this.deps.trusted()) return this.pushAllow();
    const front = this.front();
    if (!front) return note('No app is in front');
    this.used = true;
    const { app, key } = front;
    const kept = this.kept.get(key);
    if (kept) {
      // Shown at once, and replaced when the read the launcher started as
      // it opened, or this one, comes.
      this.keep(key, kept);
      this.read(app, key).catch((error: unknown) =>
        console.warn('[launcher] The menus couldn’t be read:', error),
      );
      return this.push(app, key, kept.list);
    }
    const answer = await this.readInTime(app, key);
    if (answer === 'slow') {
      return note(`${app.name} took too long to say what its menus hold`);
    }
    if (answer === 'failed') {
      return note(`The menus of ${app.name} couldn’t be read`);
    }
    if (answer === 'none') {
      // Accessibility may have been taken away meanwhile.
      if (!this.deps.trusted()) return this.pushAllow();
      return note(`${app.name} has no menus to search`);
    }
    return this.push(app, key, answer);
  }

  /** Pushes the list of an app's commands. */
  private push(app: App, key: string, list: MenuList): RunResult {
    const session: Session = { viewId: '', key, app, list, query: '' };
    const pushed = this.deps.views.push(
      {
        type: 'list',
        title: `${app.name} Menu Items`,
        searchPlaceholder: 'Search Menu Items…',
        search: 'main',
        sections: this.sections(app, list, ''),
      },
      (query) => {
        session.query = query;
        return this.sections(session.app, session.list, query);
      },
    );
    session.viewId = pushed.viewId;
    this.sessions.add(session);
    return pushed;
  }

  /** Pushes a list of one row, which asks for Accessibility: without it
   *  no app's menus can be read. */
  private pushAllow(): RunResult {
    this.asking = true;
    return this.deps.views.push({
      type: 'list',
      title: 'Menu Search',
      sections: [{ items: [allowRow()] }],
    });
  }

  /** A list's rows for what is typed, each command handed out by an id it
   *  keeps this show. */
  private sections(app: App, list: MenuList, query: string): ViewSection[] {
    return menuSections(
      list,
      query,
      (command) => this.hand(app, command),
      this.deps.strictness(),
    );
  }

  private hand(app: App, command: MenuCommand): string {
    const at = `${app.pid}\u0000${command.path.join('\u0000')}`;
    let id = this.ids.get(at);
    if (id === undefined) {
      this.counter += 1;
      id = menuItemId(this.counter);
      this.ids.set(at, id);
    }
    this.handed.set(id, {
      pid: app.pid,
      app: app.name,
      path: command.path,
      enabled: command.enabled,
    });
    return id;
  }

  /** Shows every open list of an app's window as it is now read. */
  private refresh(key: string): void {
    const kept = this.kept.get(key);
    if (!kept) return;
    for (const session of this.sessions) {
      if (session.key !== key) continue;
      session.list = kept.list;
      const open = this.deps.views.patch(session.viewId, {
        op: 'set-items',
        payload: this.sections(session.app, kept.list, session.query),
      });
      if (!open) this.sessions.delete(session);
    }
  }

  // ---- What the page asks

  /** Whether a row is one handed out this show. */
  has(itemId: string): boolean {
    if (itemId === MENU_ALLOW_ID) return this.asking;
    if (itemId === MENU_AGAIN_ID) return this.sessions.size > 0;
    return this.handed.has(itemId);
  }

  /** A row's one action, as the ⌘K panel lists it. */
  actions(item: Extract<CheckedItem, { kind: 'menu' }>): ActionDescriptor[] {
    const id = menuRowAction(item.itemId);
    return describeActions(item)
      .filter((action) => action.id === id)
      .map((action) => ({ ...action, group: 'main', shortcut: '↵' }));
  }

  /** Does what the page asked to a row: only the one thing it does. */
  async run(run: Extract<CheckedRun, { kind: 'menu' }>): Promise<RunResult> {
    const { itemId, action } = run;
    if (action !== menuRowAction(itemId)) throw notOffered();
    if (itemId === MENU_ALLOW_ID) {
      await this.deps.askAccessibility();
      return { kind: 'done', hide: true };
    }
    if (itemId === MENU_AGAIN_ID) return this.again();
    const handed = this.handed.get(itemId);
    if (!handed) throw notOffered();
    return this.press(handed);
  }

  /** Reads the menus of the lists open again, which shows them when the
   *  read comes. */
  private again(): RunDone {
    for (const session of this.sessions) {
      this.read(session.app, session.key).catch((error: unknown) =>
        console.warn('[launcher] The menus couldn’t be read:', error),
      );
    }
    return { kind: 'done', hide: false, toast: 'Reading the menus again' };
  }

  /** Uses a command, in the app it is of, once the panel has hidden. One
   *  the app has turned off is refused, and so is any while Accessibility
   *  isn't allowed. */
  private async press(handed: Handed): Promise<RunDone> {
    const name = handed.path.at(-1) ?? '';
    if (!handed.enabled) {
      return {
        kind: 'done',
        hide: false,
        toast: `${handed.app} has turned off “${name}” for now`,
      };
    }
    const native = this.native();
    if (!native?.pressMenuItem || !this.deps.trusted()) {
      return note('Allow Accessibility in Settings › Launcher first');
    }
    await this.deps.hidePanel();
    let pressed = false;
    try {
      pressed = await native.pressMenuItem(handed.pid, handed.path);
    } catch (error) {
      console.warn('[launcher] A menu item couldn’t be used:', error);
    }
    if (!pressed) {
      this.deps.tell(
        'Couldn’t Use Menu Item',
        `${handed.app} no longer has “${menuPathText(handed.path)}”, or it is turned off.`,
      );
    }
    return { kind: 'done', hide: true };
  }

  // ---- Ending

  /** The panel has hidden: its lists are gone, and so are the rows handed
   *  out. What was read is kept. */
  clear(): void {
    this.sessions.clear();
    this.handed.clear();
    this.ids.clear();
    this.asking = false;
  }
}

const note = (toast: string): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
  slow: true,
});

const notOffered = () => new Error('Not an action for this row');
