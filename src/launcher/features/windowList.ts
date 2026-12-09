// SPDX-License-Identifier: GPL-3.0-or-later
// Window List in the launcher: every open window the system reports, the
// one used most lately first, searched by its title and its app's name.
// ↵ switches to one; ⌘K closes, minimises or moves it to another display,
// or lays it out as a Window Layouts command would.
//
// The windows are read by the native part each time the list opens, and
// nothing of them is kept once the panel hides but the order they were
// last used in, by the system's numbers for them. Switching to, closing and
// moving a window need Accessibility; without it the list's first row asks
// for it. Pictures of the windows need Screen Recording: with it, and
// Accessibility, the windows show as a grid of them; without it, a row
// under the list says what it adds. Neither is ever asked for until the
// person picks that row. Which windows are listed and how is decided in
// shared/windows/windowList.ts. No Electron import: what reaches outside
// is passed in, so unit tests can load it.
import {
  type CheckedItem,
  type CheckedRun,
  describeActions,
} from '../../../shared/launcher/commands';
import type { Strictness } from '../../../shared/launcher/rank';
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { GridSection, ViewSection } from '../../../shared/launcher/views';
import {
  layoutOf,
  WINDOW_COMMANDS,
  type WindowCommandId,
} from '../../../shared/windows/commands';
import {
  type Display,
  layoutFrame,
  readDisplays,
  readRect,
} from '../../../shared/windows/layout';
import {
  displayName,
  frameOnDisplay,
  frontWindow,
  layoutWindowOf,
  type ListedWindow,
  NO_WINDOWS,
  orderWindows,
  otherDisplays,
  type OwnWindows,
  readWindows,
  recentOrder,
  usedNow,
  cyclerShotKey,
  cyclerShotOf,
  WINDOW_ACTIONS,
  WINDOW_ALLOW_ACCESSIBILITY_ID,
  WINDOW_ALLOW_SCREEN_ID,
  WINDOW_COLUMNS,
  WINDOW_GRID_KEYS,
  WINDOW_LIST_BUDGET_MS,
  WINDOW_THUMBNAIL_PX,
  windowCells,
  windowItemId,
  windowName,
  windowSections,
  windowShotKey,
  windowShotOf,
} from '../../../shared/windows/windowList';
import type { LauncherNative } from '../../native/launcher';
import type { Views } from '../views';

/** How much longer than its budget a read is waited for: the native part
 *  stops itself, and this is only in case it doesn't. */
const GRACE_MS = 500;

/** The most one answer of thumbnails holds, in characters: well under what
 *  the socket carries in one message. */
export const WINDOW_THUMBNAILS_ANSWER = 600_000;

/** The largest thumbnail handed out; a larger one is left out. */
const MAX_THUMBNAIL = 250_000;

/** How many thumbnails are kept while the panel shows. */
const THUMBNAILS_KEPT = 60;

export interface WindowListDeps {
  native: () => Pick<
    LauncherNative,
    | 'windowList'
    | 'raiseWindow'
    | 'controlWindow'
    | 'setFrameOfWindow'
    | 'windowImage'
    | 'screens'
  > | null;
  views: Pick<Views, 'push' | 'pushGrid' | 'patch'>;
  /** Whether Offlane has Accessibility, without asking. */
  trusted: () => boolean;
  /** Asks for it, or shows where in System Settings it is given. */
  askAccessibility: () => Promise<void>;
  /** Whether Offlane may record the screen, without asking. */
  screenRecording: () => boolean;
  /** Asks for it, or shows where in System Settings it is given. */
  askScreenRecording: () => Promise<void>;
  /** The panel goes, now: the window is used behind it. */
  hidePanel: () => Promise<void>;
  /** Says something once the panel has hidden. */
  tell: (title: string, body: string) => void;
  /** How strictly what is typed is matched (Settings › Launcher). */
  strictness: () => Strictness;
  /** An app's icon key, if the launcher knows the app. */
  iconOf: (bundleId: string) => string | undefined;
  /** App icons by key, as data: URLs: a window's cell shows its app's icon
   *  where no picture of it can be made. */
  appIcons: (keys: string[]) => Promise<Record<string, string>>;
  /** Offlane's own windows, which are never listed. */
  own: OwnWindows;
  /** Waits; a test's own clock in tests. */
  wait?: (ms: number) => Promise<void>;
  /** The tests' hidden mode: no window is ever read or touched. */
  hidden?: boolean;
}

/** What a row handed out names: a window, or a display or a layout picked
 *  for one. */
type Target =
  | { kind: 'window'; window: ListedWindow }
  | { kind: 'display'; window: ListedWindow; display: Display }
  | { kind: 'layout'; window: ListedWindow; command: WindowCommandId };

/** The open list (or grid) of windows, with what is typed in it now. */
interface Session {
  viewId: string;
  grid: boolean;
  windows: ListedWindow[];
  query: string;
}

/** What came of a read: the windows, none (the native part said nothing),
 *  a failure, or no answer in time. */
type ReadAnswer = unknown[] | 'none' | 'failed' | 'slow';

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

const dataUrl = (png: Buffer) =>
  `data:image/png;base64,${png.toString('base64')}`;

export class WindowList {
  /** The order windows were last used in, most lately first, by the
   *  system's numbers for them: memory only. */
  private recent: number[] = [];
  private session: Session | null = null;
  /** The rows handed out this show, by id, and each window's row id, so a
   *  window keeps its id when the list is shown again. */
  private readonly handed = new Map<string, Target>();
  private readonly rowIds = new Map<number, string>();
  /** The thumbnail keys handed out this show, and the pictures made. */
  private readonly shots = new Map<string, ListedWindow>();
  /** The picture keys handed to Window Cycler while its overlay shows,
   *  which outlive the panel's show. */
  private readonly cyclerShots = new Map<string, ListedWindow>();
  private readonly thumbnails = new Map<string, string>();
  private counter = 0;
  /** Which rows asking for a permission are out this show. */
  private asking = new Set<string>();

  constructor(private readonly deps: WindowListDeps) {}

  /** The native part, if it can list windows. */
  private native() {
    if (this.deps.hidden) return null;
    const native = this.deps.native();
    return native?.windowList ? native : null;
  }

  // ---- Opening

  /** Reads the windows and opens the list of them. */
  async open(): Promise<RunResult> {
    const native = this.native();
    if (!native) return note('Window List isn’t available on this Mac');
    const answer = await this.read();
    if (answer === 'slow') return note('The windows took too long to list');
    if (answer === 'failed' || answer === 'none') {
      return note('The windows couldn’t be listed');
    }
    const windows = readWindows(answer, this.deps.own);
    const trusted = this.deps.trusted();
    if (windows.length === 0 && trusted) return note(NO_WINDOWS);
    this.recent = recentOrder(
      this.recent,
      windows.filter((window) => window.onScreen).map(({ id }) => id),
    );
    const ordered = orderWindows(windows, this.recent, frontWindow(windows));
    const grid = trusted && this.deps.screenRecording();
    const session: Session = {
      viewId: '',
      grid,
      windows: ordered,
      query: '',
    };
    const pushed = grid
      ? this.deps.views.pushGrid(
          {
            type: 'grid',
            title: 'Windows',
            columns: WINDOW_COLUMNS,
            search: 'main',
            searchPlaceholder: 'Search Windows…',
            keys: WINDOW_GRID_KEYS.map((key) => ({
              ...key,
              keys: [...key.keys],
            })),
            empty: NO_WINDOWS,
            sections: this.cells(session),
          },
          (query) => {
            session.query = query;
            return this.cells(session);
          },
        )
      : this.deps.views.push(
          {
            type: 'list',
            title: 'Windows',
            searchPlaceholder: 'Search Windows…',
            search: 'main',
            sections: this.sections(session, trusted),
          },
          (query) => {
            session.query = query;
            return this.sections(session, this.deps.trusted());
          },
        );
    session.viewId = pushed.viewId;
    this.session = session;
    return pushed;
  }

  /** The windows as the native part lists them, waited for no longer than
   *  its budget and a little more. */
  private async read(): Promise<ReadAnswer> {
    const native = this.native();
    if (!native?.windowList) return 'none';
    const reading = native.windowList(WINDOW_LIST_BUDGET_MS).then(
      (raw): ReadAnswer => (Array.isArray(raw) ? raw : 'none'),
      (error: unknown): ReadAnswer => {
        console.warn('[launcher] The windows couldn’t be listed:', error);
        return 'failed';
      },
    );
    const wait = this.deps.wait ?? sleep;
    return Promise.race([
      reading,
      wait(WINDOW_LIST_BUDGET_MS + GRACE_MS).then((): ReadAnswer => 'slow'),
    ]);
  }

  private sections(session: Session, trusted: boolean): ViewSection[] {
    const screen = this.deps.screenRecording();
    if (!trusted) this.asking.add(WINDOW_ALLOW_ACCESSIBILITY_ID);
    if (!screen) this.asking.add(WINDOW_ALLOW_SCREEN_ID);
    return windowSections(
      session.windows,
      session.query,
      { trusted, screen },
      (window) => this.hand(window),
      (window) => this.deps.iconOf(window.bundleId),
      this.deps.strictness(),
    );
  }

  private cells(session: Session): GridSection[] {
    return windowCells(
      session.windows,
      session.query,
      (window) => this.hand(window),
      (window) => this.shotOf(window),
      this.deps.strictness(),
    );
  }

  /** A window's row id this show. */
  private hand(window: ListedWindow): string {
    let id = this.rowIds.get(window.id);
    if (id === undefined) {
      id = this.next();
      this.rowIds.set(window.id, id);
    }
    this.handed.set(id, { kind: 'window', window });
    return id;
  }

  private next(): string {
    this.counter += 1;
    return windowItemId(this.counter);
  }

  /** A window's thumbnail key this show. */
  private shotOf(window: ListedWindow): string {
    const key = windowShotKey(window.id);
    this.shots.set(key, window);
    return key;
  }

  /** Shows the open list again, as its windows are now. */
  private refresh(): void {
    const session = this.session;
    if (!session) return;
    const open = session.grid
      ? this.deps.views.patch(session.viewId, {
          op: 'set-cells',
          payload: this.cells(session),
        })
      : this.deps.views.patch(session.viewId, {
          op: 'set-items',
          payload: this.sections(session, this.deps.trusted()),
        });
    if (!open) this.session = null;
  }

  // ---- Thumbnails

  /** Whether a key is one a window's thumbnail is asked for by: in the
   *  grid, or in Window Cycler's overlay. */
  static owns(key: unknown): boolean {
    return windowShotOf(key) !== null || cyclerShotOf(key) !== null;
  }

  /**
   * The thumbnails of cells handed out this show, by key, as data: URLs: a
   * picture of the window, or its app's icon where none can be made. Those
   * that would make the answer too large are left out: a face asks for
   * them again. Nothing without Screen Recording.
   */
  async thumbnailsFor(
    keys: readonly unknown[],
  ): Promise<Record<string, string>> {
    const made: Record<string, string> = {};
    if (!this.deps.screenRecording()) return made;
    let length = 0;
    for (const key of keys) {
      if (typeof key !== 'string') continue;
      const window = this.shots.get(key) ?? this.cyclerShots.get(key);
      if (!window) continue;
      const picture = await this.thumbnail(key, window);
      if (picture === null) continue;
      if (length + picture.length > WINDOW_THUMBNAILS_ANSWER) break;
      length += picture.length;
      made[key] = picture;
    }
    return made;
  }

  private async thumbnail(
    key: string,
    window: ListedWindow,
  ): Promise<string | null> {
    const kept = this.thumbnails.get(key);
    if (kept !== undefined) return kept;
    let picture: string | null = null;
    try {
      const png = await this.native()?.windowImage?.(
        window.id,
        WINDOW_THUMBNAIL_PX,
      );
      if (Buffer.isBuffer(png) && png.length > 0) picture = dataUrl(png);
    } catch (error) {
      console.warn('[launcher] A window’s picture couldn’t be made:', error);
    }
    if (picture === null || picture.length > MAX_THUMBNAIL) {
      // Its app's icon in its place, which is never kept here.
      const icon = this.deps.iconOf(window.bundleId);
      if (!icon) return null;
      const icons = await this.deps.appIcons([icon]).catch(() => ({}));
      return (icons as Record<string, string>)[icon] ?? null;
    }
    // The panel hid, or the cycler closed, while it was made: nothing of
    // the screen is kept.
    if (!this.shots.has(key) && !this.cyclerShots.has(key)) return null;
    this.thumbnails.set(key, picture);
    if (this.thumbnails.size > THUMBNAILS_KEPT) {
      const [oldest] = this.thumbnails.keys();
      this.thumbnails.delete(oldest);
    }
    return picture;
  }

  // ---- What the page asks

  /** Whether a row is one handed out this show. */
  has(itemId: string): boolean {
    return this.asking.has(itemId) || this.handed.has(itemId);
  }

  /** What a row offers: a window its actions, ↵ first; a row of a list of
   *  displays or layouts, and one asking for a permission, the one thing
   *  each does. */
  private offered(itemId: string): readonly ActionId[] {
    if (itemId === WINDOW_ALLOW_ACCESSIBILITY_ID) {
      return this.asking.has(itemId) ? ['allow-accessibility'] : [];
    }
    if (itemId === WINDOW_ALLOW_SCREEN_ID) {
      return this.asking.has(itemId) ? ['allow-screen-recording'] : [];
    }
    const target = this.handed.get(itemId);
    if (!target) return [];
    if (target.kind === 'display') return ['move-window-here'];
    if (target.kind === 'layout') return ['use-window-layout'];
    return WINDOW_ACTIONS;
  }

  /** A row's actions, as the ⌘K panel lists them. */
  actions(item: Extract<CheckedItem, { kind: 'window' }>): ActionDescriptor[] {
    const offered = this.offered(item.itemId);
    return describeActions(item)
      .filter((action) => offered.includes(action.id))
      .map((action) => ({
        ...action,
        group: action.id === 'close-window' ? 'danger' : 'main',
        ...(action.id === offered[0] ? { shortcut: '↵' } : {}),
      }));
  }

  /** Does what the page asked to a row: only what that row offers. */
  async run(run: Extract<CheckedRun, { kind: 'window' }>): Promise<RunResult> {
    const { itemId, action } = run;
    if (!this.offered(itemId).includes(action)) throw notOffered();
    if (action === 'allow-accessibility') {
      await this.deps.askAccessibility();
      return { kind: 'done', hide: true };
    }
    if (action === 'allow-screen-recording') {
      await this.deps.askScreenRecording();
      return { kind: 'done', hide: true };
    }
    const target = this.handed.get(itemId);
    if (!target) throw notOffered();
    // Everything done to a window is done through Accessibility.
    if (!this.deps.trusted()) {
      return note('Allow Accessibility in Settings › Launcher first');
    }
    switch (action) {
      case 'switch-to-window':
        return this.switchTo(target.window);
      case 'close-window':
        return this.control(target.window, 'close');
      case 'minimise-window':
        return this.control(target.window, 'minimise');
      case 'move-window-to-display':
        return this.chooseDisplay(target.window);
      case 'lay-out-window':
        return this.chooseLayout(target.window);
      case 'move-window-here':
        if (target.kind !== 'display') throw notOffered();
        return this.moveTo(target.window, target.display);
      case 'use-window-layout':
        if (target.kind !== 'layout') throw notOffered();
        return this.layOut(target.window, target.command);
      default:
        throw notOffered();
    }
  }

  /** Brings a window to the front, once the panel has hidden. */
  private async switchTo(window: ListedWindow): Promise<RunDone> {
    await this.deps.hidePanel();
    if (!(await this.raise(window))) {
      this.deps.tell(
        'Couldn’t Switch to Window',
        `“${windowName(window)}” has closed, or ${window.app} didn’t let it be brought to the front.`,
      );
    }
    return { kind: 'done', hide: true };
  }

  /** Raises a window; whether it, or at least its app, came forward. */
  private async raise(window: ListedWindow): Promise<boolean> {
    let raised: unknown = null;
    try {
      raised = await this.native()?.raiseWindow?.(window.pid, window.id);
    } catch (error) {
      console.warn('[launcher] A window couldn’t be raised:', error);
    }
    if (raised !== 'window' && raised !== 'app') return false;
    this.recent = usedNow(this.recent, window.id);
    return true;
  }

  /** Closes or minimises a window. The list stays, as it is now: the next
   *  window may be closed too. */
  private async control(
    window: ListedWindow,
    what: 'close' | 'minimise',
  ): Promise<RunDone> {
    if (what === 'minimise' && window.minimised) {
      return note('That window is minimised already');
    }
    let done = false;
    try {
      done =
        (await this.native()?.controlWindow?.(window.pid, window.id, what)) ===
        true;
    } catch (error) {
      console.warn('[launcher] A window couldn’t be changed:', error);
    }
    if (!done) {
      return note(
        what === 'close'
          ? 'That window couldn’t be closed'
          : 'That window couldn’t be minimised',
      );
    }
    const session = this.session;
    if (session) {
      session.windows =
        what === 'close'
          ? session.windows.filter(({ id }) => id !== window.id)
          : session.windows.map((one) =>
              one.id === window.id
                ? { ...one, minimised: true, onScreen: false }
                : one,
            );
      if (what === 'close') {
        this.recent = this.recent.filter((id) => id !== window.id);
      }
      this.refresh();
    }
    return { kind: 'done', hide: false };
  }

  /** The displays as the native part lists them now. */
  private displays(): Display[] {
    try {
      return readDisplays(this.native()?.screens?.());
    } catch (error) {
      console.warn('[launcher] The displays couldn’t be read:', error);
      return [];
    }
  }

  /** Opens the list of the other displays a window can go to. */
  private chooseDisplay(window: ListedWindow): RunResult {
    if (window.fullScreen)
      return note('A window in full screen can’t be moved');
    const displays = this.displays();
    const others = otherDisplays(window, displays);
    if (others.length === 0) return note('There is only one display');
    const items = others.map((display): LauncherItem => {
      const id = this.next();
      this.handed.set(id, { kind: 'display', window, display });
      return {
        id,
        source: 'window',
        title: displayName(display, displays),
        actions: ['move-window-here'],
      };
    });
    return this.deps.views.push({
      type: 'list',
      title: `Move “${windowName(window)}” to…`,
      sections: [{ items }],
    });
  }

  /** Opens the list of Window Layouts commands, to use on a window. */
  private chooseLayout(window: ListedWindow): RunResult {
    if (window.fullScreen)
      return note('A window in full screen can’t be moved');
    const items = WINDOW_COMMANDS.map((command): LauncherItem => {
      const id = this.next();
      this.handed.set(id, { kind: 'layout', window, command: command.id });
      return {
        id,
        source: 'window',
        title: command.title,
        keywords: [...command.keywords],
        actions: ['use-window-layout'],
      };
    });
    return this.deps.views.push({
      type: 'list',
      title: `Lay Out “${windowName(window)}”`,
      searchPlaceholder: 'Search Layouts…',
      sections: [{ items }],
    });
  }

  /** Moves a window to another display, keeping its place on it. */
  private moveTo(window: ListedWindow, display: Display): Promise<RunResult> {
    const frame = frameOnDisplay(window, this.displays(), display.id);
    if (!frame)
      return Promise.resolve(note('That display isn’t connected now'));
    return this.place(window, frame);
  }

  /** Puts a window where a Window Layouts command would. */
  private layOut(
    window: ListedWindow,
    command: WindowCommandId,
  ): Promise<RunResult> {
    const to = layoutFrame(
      layoutOf(command),
      layoutWindowOf(window),
      this.displays(),
    );
    if ('cant' in to) {
      return Promise.resolve(
        note(
          to.cant === 'one-display'
            ? 'There is only one display'
            : 'There is no display to lay out on',
        ),
      );
    }
    return this.place(window, to.frame);
  }

  /** Moves a window, once the panel has hidden, and brings it forward. */
  private async place(
    window: ListedWindow,
    frame: ListedWindow['frame'],
  ): Promise<RunResult> {
    await this.deps.hidePanel();
    let moved: unknown = null;
    try {
      moved = await this.native()?.setFrameOfWindow?.(
        window.pid,
        window.id,
        frame,
      );
    } catch (error) {
      console.warn('[launcher] A window couldn’t be moved:', error);
    }
    if (!readRect(moved)) {
      this.deps.tell(
        'Couldn’t Move Window',
        `“${windowName(window)}” has closed, is on another Space, or ${window.app} didn’t let it be moved.`,
      );
      return { kind: 'done', hide: true };
    }
    await this.raise(window);
    return { kind: 'done', hide: true };
  }

  // ---- Window Cycler

  /**
   * The windows for Window Cycler, by when they were last used, the one in
   * front first: the same order Window List keeps, which this alone owns.
   * Null where they can't be read.
   */
  async byUse(): Promise<ListedWindow[] | null> {
    if (!this.native()) return null;
    const answer = await this.read();
    if (!Array.isArray(answer)) return null;
    const windows = readWindows(answer, this.deps.own);
    this.recent = recentOrder(
      this.recent,
      windows.filter((window) => window.onScreen).map(({ id }) => id),
    );
    return orderWindows(windows, this.recent, null);
  }

  /** Brings a window to the front for Window Cycler; whether it, or at
   *  least its app, came forward. It is then the one used last. */
  bringForward(window: ListedWindow): Promise<boolean> {
    return this.raise(window);
  }

  /**
   * The key Window Cycler's overlay asks for a window's image by: a
   * picture of it where Screen Recording is allowed, otherwise its app's
   * icon, if the launcher knows the app. Pictures are made only when
   * asked for, and only until the cycler closes.
   */
  cyclerImage(window: ListedWindow): { key?: string; picture: boolean } {
    if (this.deps.screenRecording()) {
      const key = cyclerShotKey(window.id);
      this.cyclerShots.set(key, window);
      return { key, picture: true };
    }
    const key = this.deps.iconOf(window.bundleId);
    return key ? { key, picture: false } : { picture: false };
  }

  /** Window Cycler closed: the pictures handed to it go, and none half
   *  made is kept. */
  cyclerClosed(): void {
    for (const key of this.cyclerShots.keys()) this.thumbnails.delete(key);
    this.cyclerShots.clear();
  }

  // ---- Ending

  /** The panel has hidden: its list is gone, and so are the rows and the
   *  pictures handed out. Only the order of use is kept. */
  clear(): void {
    this.session = null;
    this.handed.clear();
    this.rowIds.clear();
    this.shots.clear();
    this.thumbnails.clear();
    this.asking.clear();
  }

  /** Forgets the order of use too: the launcher was turned off. */
  forget(): void {
    this.clear();
    this.cyclerClosed();
    this.recent = [];
  }
}

const note = (toast: string): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
  slow: true,
});

const notOffered = () => new Error('Not an action for this row');
