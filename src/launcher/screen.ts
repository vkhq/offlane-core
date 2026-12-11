// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's screen, as the service reaches it: whichever one is
// attached now, in this process or on a connection of the socket. The
// service asks one `LauncherFace` and hands effects to one `CarryOut`; here
// they go to the screen of the moment, or, with none, get the safe answers
// (nothing shows, no hotkey is held, nothing can be pasted, no dialog is
// shown). At most one screen at a time: one that attaches replaces the one
// before, which is told `launcher:detached`.
//
// A screen on a connection is told what the service says, and what the core
// asks of it, as events addressed to that connection alone: never to another
// that follows the same topics. What the core needs back (whether a hotkey
// was given, what was chosen in a dialog, what is selected, whether a paste
// was made) it answers by method, naming the request's id. Everything else
// the service asks without waiting (can it paste, is it trusted, does the
// panel show) is what the screen last reported, the safe answer until it
// has. When its connection closes, or it detaches, all of that goes: its
// hotkeys count as let go of, its dialogs as cancelled, what it reported as
// never said. The service keeps running.
//
// The native launcher is the exception for pasting. It borrows the core's
// Accessibility rather than holding its own, so whether a paste can be made,
// and what is selected, are the core's to know: it answers them itself, from
// its native part, and what such a screen says of them is not taken.
//
// A run belongs to the screen that made it. The desktop app's screen may
// attach after the native launcher's, and the native panel still runs what
// the person chose in it: what that run asks of a screen (effects carried
// out part way, what is selected, whether a paste can be made) goes to the
// screen on the run's own connection, never to the one attached last, which
// may not be showing. A screen replaced by another's is kept for its own
// runs until its connection closes or it detaches; one that has gone ends
// what its runs ask at once. Work outside a run (timers, hotkeys, the menu) goes to the
// screen attached last.
//
// What the service tells its screen as the panel shows (a copied link, the
// front app, runs that ended, what is held, files found) is also kept here
// until the panel hides, as the page keeps it, so a search can be answered
// as it is to be drawn (`launcher.native.search`, see ordered.ts). Later
// parts of such an answer go to the screen that asked, and to no other.
//
// No Electron import: the hub and the service come in as functions, so the
// tests run under plain Node.

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

import {
  type LauncherChoice,
  type LauncherMenuState,
  type LauncherScreenContext,
  type LauncherScreenRequest,
  type LauncherTopic,
  type NativeSearchAnswer,
} from '../../shared/core/launcherApi';
import {
  LOCAL_CONNECTION,
  ownerKey,
  type OwnerKey,
} from '../../shared/core/owner';
import type { Effect } from '../../shared/launcher/effects';
import type { HeldState } from '../../shared/launcher/held';
import {
  MAX_OVERLAYS,
  overlayOf,
  overlayPress,
  type OverlayView,
} from '../../shared/launcher/overlay';
import type { GridInput } from '../../shared/windows/grid';
import type { LauncherNative } from '../native/launcher';
import type {
  LauncherContext,
  LauncherItem,
  LauncherSettings,
  LauncherSettingsState,
  OpenAtLogin,
  ResultsChunk,
} from '../../shared/launcher/types';
import type { LauncherView, ViewPatch } from '../../shared/launcher/views';
import type { CarryOut } from './effects';
import type { LauncherKind } from './usage';
import type { LauncherFace } from './index';
import {
  type FilesFound,
  type FooterContext,
  NO_CONTEXT,
  type ShowContext,
  withRowKeys,
} from './ordered';

/** How long the core waits for its screen to answer, by what it asked.
 *  One not answered by then ends as refused or cancelled. */
export const SCREEN_WAITS_MS = {
  /** Whether macOS gave a hotkey. */
  hotkey: 5_000,
  /** What is selected in the app in front. */
  selection: 3_000,
  /** Effects carried out, a paste among them. */
  effects: 30_000,
  /** A dialog, which the person may take a while over. */
  choose: 15 * 60_000,
};

/** The most text that is taken as selected: a long selection is taken
 *  whole, well inside what one frame may carry. */
export const MAX_SELECTION = 200_000;

/** What the core reads for a screen that borrows its Accessibility: its
 *  own launcher native part. */
export type ScreenNative = Pick<
  LauncherNative,
  'frontmostApp' | 'secureInput' | 'selectedText' | 'probeStatus'
>;

/** How long work waiting for the main window's first frame waits at most:
 *  a screen that never says it was drawn doesn't hold it up for good. */
export const FIRST_PAINT_MS = 10_000;

/** Requests one screen may have unanswered at once; past that the oldest
 *  ends as if refused, so a screen that never answers holds nothing up. */
export const MAX_PENDING = 256;

/** The page part of the owner key the screen's events are addressed by.
 *  Only the connection decides who hears them. */
const SCREEN_PAGE = 'launcher';

type Waits = typeof SCREEN_WAITS_MS;
type Kind = keyof Waits;

/** An overlay a screen was asked to show, and what a press on it does. */
interface Shown {
  view: OverlayView;
  onPress?: (itemId: string | null) => void;
  /** What a key or a drag on it does, for a grid. */
  onInput?: (input: GridInput) => void;
  /** Forgets it once its time is up, as the screen takes it away then. */
  timer: NodeJS.Timeout | null;
}

/** A request waiting for its answer. */
interface Pending {
  kind: Kind;
  settle: (value: unknown) => void;
  fallback: unknown;
  timer: NodeJS.Timeout;
  /** Asked for a run of the screen's own connection: it still waits once
   *  another screen has replaced this one. */
  forRun: boolean;
}

/** What a run asks of the screen it belongs to. */
type RunFace = Pick<
  LauncherFace,
  'canPaste' | 'pasteReady' | 'trusted' | 'selectedText'
> & { carryOut: CarryOut };

/** A run under way for a connection that is a screen. */
interface Run {
  screen: ConnectedScreen;
  /** Until the call that made it has answered: work it started that goes
   *  on after (a timer it set) is no longer the run's. */
  open: boolean;
}

export interface LauncherScreensDeps {
  /** Tells one connection an event on a launcher topic: the core's hub,
   *  addressed to that connection alone. */
  emit: (topic: LauncherTopic, data: unknown, owner: OwnerKey) => void;
  /** A screen joined, in place of any before: the service is told, and
   *  tells it what it needs to know (see LauncherLife.screenJoined). */
  joined: () => void;
  /** The panel went with its screen while it showed: what was found for
   *  that show is forgotten, as if it had hidden. */
  hidden: () => void;
  /** The connection the views open and the search under way were for has
   *  gone: they are dropped, and nothing else is. */
  dropViews: () => void;
  /** The menu bar's menu as it is now, given the panel's hotkey. */
  menu: (hotkey: string | null) => LauncherMenuState;
  /** Settings › Launcher as it is now. */
  settings: () => LauncherSettingsState;
  /** What ↵ does on a file found, as Settings › Launcher says now; what a
   *  view's rows say in the footer for ↵ follows it. Opening, if not given. */
  returnOnFile?: () => LauncherSettings['returnOnFile'];
  /** A screen said whether Offlane opens at login: the core's first-run
   *  default for Start at Login looks (see lifecycle/startAtLogin.ts). */
  loginReported?: () => void;
  /** The core's native part, for a screen that borrows its Accessibility;
   *  null where it doesn't load, and in the tests' hidden mode. Without it
   *  such a screen can't paste, and reads nothing selected. */
  native?: () => ScreenNative | null;
  /** For the core's log. */
  log?: (line: string) => void;
  /** For the core's log, at info: which screen is the launcher's, and what
   *  a run whose screen has gone didn't wait for. */
  info?: (line: string) => void;
  /** For tests: shorter waits. */
  waits?: Partial<Waits>;
  firstPaintMs?: number;
}

/** One screen, as the slot uses it: what the service asks, how effects are
 *  carried out, and how it is let go of. */
interface Screen {
  /** Which launcher it is the screen of. */
  readonly kind: LauncherKind;
  readonly face: LauncherFace;
  readonly carryOut: CarryOut;
  /** It is replaced by another (`replaced`) or its connection closed. */
  leave(replaced: boolean): void;
}

/** What the panel has been told since it showed, as the page keeps it. */
export interface ToldThisShow {
  shown: ShowContext;
  held: HeldState | null;
}

/** An answer worked out again from the files found so far. */
type Answer = (files: FilesFound) => Omit<NativeSearchAnswer, 'seq' | 'part'>;

/** A search answered in order whose later parts are still to come. */
interface Ordered {
  connection: string;
  seq: number;
  /** The service's request the files are found for. */
  requestId: number;
  part: number;
  answer: Answer;
}

/** Why an answer from a connection is refused. */
const NOT_THE_SCREEN = "This connection isn't the launcher's screen.";
const NOT_ASKED = 'Nothing was asked by that id.';

/**
 * The launcher's screen of the moment, and the one face and executor the
 * service is given, which reach it. Make one before the service, give it
 * `face` and `carryOut`, and give the screen's methods to the method table.
 */
export class LauncherScreens {
  readonly #deps: LauncherScreensDeps;
  #current: Screen | null = null;
  /** Every connection that attached and is still open, by connection: the
   *  current screen, and those replaced since, kept for their own runs. */
  readonly #screens = new Map<string, ConnectedScreen>();
  /** The run under way in this call's async context, if any. */
  readonly #runs = new AsyncLocalStorage<Run>();
  #closed = false;
  /** The connection the service's views and search are for, if any. */
  #viewsFor: string | null = null;
  /** What the panel was told since it showed. */
  #shown: ShowContext = { ...NO_CONTEXT };
  #held: HeldState | null = null;
  /** The latest files found, for the request they answer. */
  #files: ResultsChunk | null = null;
  /** The search answered in order whose later parts are still to come. */
  #ordered: Ordered | null = null;

  /** What the service asks: the screen of the moment, or the safe answer. */
  readonly face: LauncherFace;
  /** Carries effects out on the screen of the run under way, or else on
   *  the screen of the moment; with none, nothing is carried out, and a
   *  paste wasn't made. */
  readonly carryOut: CarryOut = (effects) => {
    const run = this.#runFace();
    if (run) return run.carryOut(effects);
    return this.#current
      ? this.#current.carryOut(effects)
      : Promise.resolve(false);
  };

  /** What a run whose screen has gone is answered: the safe answers, at
   *  once, and the log says so. */
  readonly #lost: RunFace = {
    canPaste: () => false,
    pasteReady: () => false,
    trusted: () => false,
    selectedText: () => {
      this.#info("A run's screen has gone: nothing selected is read.");
      return Promise.resolve(null);
    },
    carryOut: () => {
      this.#info("A run's screen has gone: its effects aren't carried out.");
      return Promise.resolve(false);
    },
  };

  constructor(deps: LauncherScreensDeps) {
    this.#deps = deps;
    this.face = faceSlot(
      () => this.#current?.face ?? null,
      () => this.#runFace(),
      (channel, data) => this.#told(channel, data),
      () => this.rowContext(),
    );
  }

  /**
   * Runs `fn`, a call made on `connection`, as that connection's run: if it
   * is a screen, what the call asks of a screen until it has answered goes
   * to that screen alone, however many have attached since. A connection
   * that is no screen asks the screen of the moment, as before. What `fn`
   * gives back, or throws, is the caller's as it is.
   */
  runFor<T>(connection: string, fn: () => T): T {
    const screen = this.#screens.get(connection);
    if (!screen) return fn();
    const run: Run = { screen, open: true };
    let result: T;
    try {
      result = this.#runs.run(run, fn);
    } catch (error) {
      run.open = false;
      throw error;
    }
    if (!isThenable(result)) {
      run.open = false;
      return result;
    }
    // The caller is handed this promise, and so handles its rejection.
    return Promise.resolve(result).finally(() => {
      run.open = false;
    }) as T;
  }

  /** What the run under way asks: its own screen's answers, the safe ones
   *  if that screen has gone, or undefined outside a run. */
  #runFace(): RunFace | undefined {
    const run = this.#runs.getStore();
    if (!run?.open) return undefined;
    return run.screen.gone ? this.#lost : run.screen.forRun;
  }

  /** The screen in this process, which answers the service itself. */
  attach(face: LauncherFace, carryOut: CarryOut): void {
    if (this.#closed) return;
    // The same screen attaching again is already the screen: starting it
    // afresh would turn its panel on a second time.
    const now = this.#current;
    if (now instanceof LocalScreen && now.face === face) return;
    this.#join(new LocalScreen(face, carryOut));
  }

  /**
   * The core is stopping: the screen is let go of before the service stops,
   * so nothing it was asked waits on, and nothing attaches after. Its panel
   * isn't cleared: the service clears all of it as it stops.
   */
  close(): void {
    this.#closed = true;
    const now = this.#current;
    this.#current = null;
    now?.leave(false);
    // Those replaced earlier end too: none of their runs waits on.
    for (const screen of this.#screens.values()) screen.leave(false);
    this.#screens.clear();
    if (now) this.#changed(now, null);
  }

  /** A connection is the launcher's screen from now on. One already that
   *  attaches again starts afresh, and is told nothing of being replaced.
   *  `kind` is which launcher it is: the desktop app's, unless said. */
  attachConnection(connection: string, kind: LauncherKind = 'classic'): void {
    if (this.#closed) throw new Error('Offlane is closing.');
    const owner = ownerKey(connection, SCREEN_PAGE);
    const was = this.#current;
    const earlier = this.#screens.get(connection);
    if (earlier) {
      // What it was asked under its earlier attach ends: a run of that one
      // is answered at once, never by the screen started afresh.
      this.#screens.delete(connection);
      if (was === earlier) {
        this.#current = null;
        this.#leave(earlier, false);
      } else earlier.leave(false);
    }
    const screen = new ConnectedScreen(connection, owner, this.#deps, kind);
    this.#screens.set(connection, screen);
    this.#join(screen, was);
  }

  /**
   * A connection is no longer a screen, though it stays open: the desktop
   * app standing down for the native launcher. It is let go of as if its
   * connection had closed, so what its runs ask ends at once with the safe
   * answers, and its later calls ask the screen of the moment, as those of
   * a connection that never attached do. If it was the screen of the
   * moment there is none now. One that isn't a screen changes nothing.
   */
  detachConnection(connection: string): void {
    const screen = this.#screens.get(connection);
    if (!screen) return;
    this.#screens.delete(connection);
    if (this.#current === screen) {
      this.#current = null;
      this.#leave(screen, false);
      this.#changed(screen, null);
    } else {
      // One replaced earlier: only its runs were left to it.
      screen.leave(false);
    }
  }

  // --- What the panel was told this show, and searches answered in order --

  /** What the panel has been told since it showed. */
  told(): ToldThisShow {
    return {
      shown: { ...this.#shown, finished: [...this.#shown.finished] },
      held: this.#held,
    };
  }

  /** What a view's rows say in the footer is worked out with: the app the
   *  panel was opened over this show, and what ↵ does on a file. */
  rowContext(): FooterContext {
    let returnOnFile: LauncherSettings['returnOnFile'] = 'open';
    try {
      returnOnFile = this.#deps.returnOnFile?.() ?? 'open';
    } catch (error) {
      // Before the service is ready there is no setting to read; the
      // footer then says what ↵ does by default.
      this.#log(`What ↵ does on a file couldn't be read: ${error}`);
    }
    return { frontApp: this.#shown.frontApp, returnOnFile };
  }

  /** The panel is about to show, or has hidden: what it was told is
   *  forgotten, and a search's later parts aren't sent. */
  forgetShow(): void {
    this.#shown = { ...NO_CONTEXT };
    this.#held = null;
    this.#files = null;
    this.#ordered = null;
  }

  /** A run said what macOS wouldn't let Offlane do: shown first until the
   *  panel hides. */
  refused(words: string): void {
    this.#shown = { ...this.#shown, refused: words };
  }

  /**
   * Answers a search in order for `connection`: part 0 now, worked out with
   * what files were already found for `requestId`; each later lot of files
   * is the whole answer again, a part higher, sent to that connection while
   * it is the launcher's screen, until one is `done`. A newer search ends
   * the older one's parts.
   */
  ordered(
    connection: string,
    seq: number,
    requestId: number,
    answer: Answer,
  ): NativeSearchAnswer {
    const first = { seq, part: 0, ...answer(this.#filesFor(requestId)) };
    this.#ordered = first.done
      ? null
      : { connection, seq, requestId, part: 0, answer };
    return first;
  }

  #filesFor(requestId: number): FilesFound {
    const chunk = this.#files;
    if (chunk?.requestId !== requestId) return { items: [], done: false };
    return {
      items: chunk.items.map(({ item }) => item),
      done: chunk.done,
      ...(chunk.note !== undefined && { note: chunk.note }),
      ...(chunk.access && { access: chunk.access }),
    };
  }

  /** What the service tells the screen, kept for the rest of the show. */
  #told(channel: string, data: unknown) {
    switch (channel) {
      case 'launcher:context': {
        const context = data as LauncherContext;
        const now = { ...this.#shown };
        if (context.clipboardHost) now.clipboardHost = context.clipboardHost;
        if (context.copied) now.copied = context.copied;
        if (context.frontApp) now.frontApp = context.frontApp;
        if (context.finder) now.finder = context.finder;
        if (context.justNow) now.justNow = context.justNow;
        this.#shown = now;
        return;
      }
      case 'launcher:finished':
        this.#shown = {
          ...this.#shown,
          finished: Array.isArray(data) ? (data as LauncherItem[]) : [],
        };
        return;
      case 'launcher:jobs':
        this.#shown = {
          ...this.#shown,
          running: Array.isArray(data) && data.length > 0,
        };
        return;
      case 'launcher:held':
        this.#held = (data as HeldState | null) ?? null;
        return;
      case 'launcher:results':
        this.#files = data as ResultsChunk;
        this.#later();
        return;
    }
  }

  /** Files came for the search answered in order: its next part. */
  #later() {
    const ordered = this.#ordered;
    if (ordered?.requestId !== this.#files?.requestId || !ordered) return;
    ordered.part += 1;
    let next: NativeSearchAnswer;
    try {
      next = {
        seq: ordered.seq,
        part: ordered.part,
        ...ordered.answer(this.#filesFor(ordered.requestId)),
      };
    } catch (error) {
      this.#ordered = null;
      this.#log(`A search couldn't be answered again: ${error}`);
      return;
    }
    if (next.done) this.#ordered = null;
    // Only to the screen that asked, while it still is the screen.
    const now = this.#current;
    const asked =
      ordered.connection === LOCAL_CONNECTION
        ? now instanceof LocalScreen
        : now instanceof ConnectedScreen &&
          now.connection === ordered.connection;
    if (asked && now) now.face.publish('launcher:native-results', next);
    else this.#ordered = null;
  }

  /** Which launcher's screen is attached now, or null with none. The one
   *  in this process is the desktop app's own. */
  kind(): LauncherKind | null {
    return this.#current?.kind ?? null;
  }

  /**
   * Which launcher's screen the effects of this call go to: in a run, the
   * run's own screen, however many have attached since, or null if it has
   * gone; outside one, the screen of the moment, or null with none. The
   * same choice `carryOut` makes, so what is decided by it is carried out
   * where it was decided for.
   */
  effectsKind(): LauncherKind | null {
    const run = this.#runs.getStore();
    if (run?.open) return run.screen.gone ? null : run.screen.kind;
    return this.kind();
  }

  /** Whether this connection is the launcher's screen now. */
  isScreen(connection: string): boolean {
    const now = this.#current;
    return now instanceof ConnectedScreen && now.connection === connection;
  }

  /** A connection closed: if it was the screen, there is none now; if its
   *  views were open or its search under way, they go with it. */
  forgetConnection(connection: string): void {
    if (this.#ordered?.connection === connection) this.#ordered = null;
    const now = this.#current;
    const screen = this.#screens.get(connection);
    this.#screens.delete(connection);
    if (now instanceof ConnectedScreen && now.connection === connection) {
      this.#current = null;
      this.#leave(now, false);
      this.#changed(now, null);
    } else {
      // One replaced earlier: only its runs were left to it.
      screen?.leave(false);
    }
    if (this.#viewsFor === connection) {
      this.#viewsFor = null;
      this.#dropViews();
    }
  }

  /**
   * A connection searches, shows the panel or works in a view. The service
   * keeps one set of views and one search, for whichever connection used
   * them last, and they go when it closes, so one that reconnects starts
   * clean. Another connection taking them over drops nothing: the desktop
   * app may reach them from more than one of its connections.
   */
  usesViews(connection: string): void {
    this.#viewsFor = connection;
  }

  #dropViews() {
    try {
      this.#deps.dropViews();
    } catch (error) {
      this.#log(`The launcher's views couldn't be dropped: ${error}`);
    }
  }

  /** Settings › Launcher changed through the core: the screen is told. */
  settingsChanged(state: LauncherSettingsState): void {
    this.#current?.face.publish('launcher:settings', state);
  }

  // --- What the screen answers, each from its own connection alone --------

  /** The panel showed (`launcher.shown`) or hid (`launcher.hidden`), as
   *  told on `connection`. Another connection's say changes nothing. */
  shown(connection: string, visible: boolean): void {
    this.#screenOf(connection, false)?.report({ visible });
  }

  hotkeyResult(connection: string, id: string, ok: boolean): void {
    this.#screen(connection).answer(id, 'hotkey', ok);
  }

  hotkeyPressed(connection: string, accelerator: string): void {
    this.#screen(connection).pressed(accelerator);
  }

  /** What was chosen: the paths, or null for nothing. */
  chosen(connection: string, id: string, paths: string[] | null): void {
    this.#screen(connection).answer(id, 'choose', paths ?? []);
  }

  /** What a screen says of itself, and what is selected. A screen since
   *  replaced may still answer what one of its own runs asked was
   *  selected; nothing else it says is taken. */
  context(connection: string, context: LauncherScreenContext): void {
    const screen = this.#answering(connection);
    const { selection } = context;
    if (screen !== this.#current && !selection) {
      throw new Error(NOT_THE_SCREEN);
    }
    // The answer is checked before anything it says is taken.
    if (selection) screen.check(selection.id, 'selection');
    screen.report(context);
    if (selection) screen.answer(selection.id, 'selection', selection.text);
    if (context.openAtLogin !== undefined && screen === this.#current) {
      try {
        this.#deps.loginReported?.();
      } catch (error) {
        this.#log(`Looking at Start at Login failed: ${String(error)}`);
      }
    }
  }

  /** Effects were carried out: by the screen asked, which may since have
   *  been replaced, for a run of its own. */
  carriedOut(connection: string, id: string, ok: boolean): void {
    this.#answering(connection).answer(id, 'effects', ok);
  }

  /** An overlay was pressed, on a row (`itemId`) or not (null): taken only
   *  from the screen, for one it shows that takes clicks, on a row it
   *  lists. */
  overlayPressed(connection: string, id: string, itemId: string | null): void {
    this.#screen(connection).overlayPressed(id, itemId);
  }

  /** A key or a drag on a grid overlay: taken only from the screen, for a
   *  grid it shows. */
  overlayInput(connection: string, id: string, input: GridInput): void {
    this.#screen(connection).overlayInput(id, input);
  }

  // ------------------------------------------------------------------------

  /** `screen` is the current one from now on, in place of `was`, which the
   *  log names; one still current is told it is replaced. */
  #join(screen: Screen, was: Screen | null = this.#current) {
    const before = this.#current;
    this.#current = screen;
    if (before) this.#leave(before, true);
    this.#changed(was, screen);
    try {
      this.#deps.joined();
      screen.face.publish('launcher:settings', this.#deps.settings());
    } catch (error) {
      this.#log(`The launcher's screen couldn't be got ready: ${error}`);
    }
  }

  /** Lets a screen go: what it showed for a show is forgotten. */
  #leave(screen: Screen, replaced: boolean) {
    const showed = screen.face.visible();
    try {
      screen.leave(replaced);
    } catch (error) {
      this.#log(`The launcher's screen couldn't be let go of: ${error}`);
    }
    if (!showed) return;
    this.forgetShow();
    try {
      this.#deps.hidden();
    } catch (error) {
      this.#log(`The launcher's panel couldn't be cleared: ${error}`);
    }
  }

  #screenOf(connection: string, refuse: boolean): ConnectedScreen | null {
    const now = this.#current;
    if (now instanceof ConnectedScreen && now.connection === connection) {
      return now;
    }
    if (refuse) throw new Error(NOT_THE_SCREEN);
    return null;
  }

  #screen(connection: string): ConnectedScreen {
    return this.#screenOf(connection, true) as ConnectedScreen;
  }

  /** The screen on `connection` that may answer what it was asked: the
   *  current one, or one replaced since, for its own runs. */
  #answering(connection: string): ConnectedScreen {
    const screen = this.#screens.get(connection);
    if (!screen) throw new Error(NOT_THE_SCREEN);
    return screen;
  }

  /** Says in the log which launcher's screen is current now. */
  #changed(was: Screen | null, now: Screen | null) {
    if (was === now) return;
    this.#info(
      `The screen is now ${now?.kind ?? 'none'}, was ${was?.kind ?? 'none'}.`,
    );
  }

  #log(line: string) {
    try {
      (this.#deps.log ?? console.error)(`[launcher] ${line}`);
    } catch {
      // A log that fails tells no one less.
    }
  }

  #info(line: string) {
    try {
      (this.#deps.info ?? console.info)(`[launcher] ${line}`);
    } catch {
      // A log that fails tells no one less.
    }
  }
}

/** Whether a value is a promise, or anything awaited as one. */
const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === 'object' || typeof value === 'function') &&
  value !== null &&
  typeof (value as { then?: unknown }).then === 'function';

/** The screen in this process: the face and executor it was given. */
class LocalScreen implements Screen {
  readonly kind = 'classic';

  constructor(
    readonly face: LauncherFace,
    readonly carryOut: CarryOut,
  ) {}

  leave(replaced: boolean): void {
    if (replaced) this.face.publish('launcher:detached', null);
  }
}

/**
 * A screen on a connection of the socket. What the service tells it, and
 * asks of it, goes as events to that connection; what it last said of
 * itself is kept here, and goes with it.
 */
class ConnectedScreen implements Screen {
  readonly face: LauncherFace;
  readonly carryOut: CarryOut;
  /** What a run of its own connection asks of it, current or not. */
  readonly forRun: RunFace;
  readonly #owner: OwnerKey;
  readonly #deps: LauncherScreensDeps;
  readonly #waits: Waits;
  readonly #pending = new Map<string, Pending>();
  /** Items' hotkeys asked for, by accelerator, and what each does. */
  readonly #items = new Map<string, { onPress: () => void; ok: boolean }>();
  /** Work waiting for the main window's first frame. */
  #painting: (() => void)[] = [];
  #paintTimer: NodeJS.Timeout | null = null;
  #hotkey: { accelerator: string; ok: boolean } | null = null;
  /** The overlays it was asked to show, the oldest first. */
  readonly #overlays = new Map<string, Shown>();
  #context: Required<Omit<LauncherScreenContext, 'selection' | 'firstPaint'>> =
    {
      visible: false,
      canPaste: false,
      pasteReady: false,
      trusted: false,
      openAtLogin: null,
      menuBar: false,
    };
  #painted = false;
  /** Another screen replaced it: only its own runs still reach it. */
  #stoodDown = false;
  #gone = false;

  constructor(
    readonly connection: string,
    owner: OwnerKey,
    deps: LauncherScreensDeps,
    readonly kind: LauncherKind,
  ) {
    this.#owner = owner;
    this.#deps = deps;
    this.#waits = { ...SCREEN_WAITS_MS, ...deps.waits };
    const asked = this.#pasting(false);
    this.forRun = this.#pasting(true);
    this.carryOut = asked.carryOut;
    this.face = {
      publish: (channel, data) => this.#emit(channel as LauncherTopic, data),
      visible: () => this.#context.visible,
      turnOn: () => this.#request({ request: 'turnOn' }),
      turnOff: () => {
        // Its hotkeys go with its panel, and so do its overlays: the
        // screen takes every one away as it is turned off.
        this.#hotkey = null;
        this.#forgetOverlays();
        this.#request({ request: 'turnOff' });
      },
      holdHotkey: (accelerator) =>
        this.#ask<boolean>('hotkey', false, (id) => ({
          request: 'holdHotkey',
          id,
          accelerator,
        })).then((ok) => {
          if (!this.#gone) this.#hotkey = { accelerator, ok };
          return ok;
        }),
      hotkey: () => this.#hotkey,
      registerHotkey: (accelerator, onPress) => {
        const entry = { onPress, ok: true };
        this.#items.set(accelerator, entry);
        const settled = this.#ask<boolean>('hotkey', false, (id) => ({
          request: 'registerHotkey',
          id,
          accelerator,
        })).then((ok) => {
          if (this.#items.get(accelerator) === entry) entry.ok = ok;
          return ok;
        });
        return { ok: true, settled };
      },
      unregisterHotkey: (accelerator) => {
        // One it wasn't given may be another's: the panel's own, even.
        const entry = this.#items.get(accelerator);
        if (!entry) return;
        this.#items.delete(accelerator);
        if (entry.ok) {
          this.#request({ request: 'unregisterHotkey', accelerator });
        }
      },
      syncMenuBar: () => {
        const hotkey = this.#hotkey?.ok ? this.#hotkey.accelerator : null;
        this.#emit('launcher:menu', this.#deps.menu(hotkey));
      },
      menuBarShown: () => this.#context.menuBar,
      choose: (choice: LauncherChoice) =>
        this.#ask<string[]>('choose', [], (id) => ({
          request: 'choose',
          id,
          choice,
        })),
      canPaste: asked.canPaste,
      pasteReady: asked.pasteReady,
      selectedText: asked.selectedText,
      trusted: asked.trusted,
      openAtLogin: () => this.#context.openAtLogin,
      setOpenAtLogin: (on) => this.#request({ request: 'openAtLogin', on }),
      afterFirstPaint: (fn) => {
        if (this.#painted || this.#gone) {
          fn();
          return;
        }
        this.#painting.push(fn);
        this.#paintTimer ??= setTimeout(
          () => this.#paint(),
          this.#deps.firstPaintMs ?? FIRST_PAINT_MS,
        );
        // Never what keeps the process alive.
        this.#paintTimer.unref();
      },
      followRun: (runId) => this.#request({ request: 'followRun', runId }),
      runsChanged: () => this.#request({ request: 'runsChanged' }),
      showOverlay: (view, onPress, onInput) =>
        this.#showOverlay(view, onPress, onInput),
      hideOverlay: (id) => this.#hideOverlay(id),
    };
  }

  /** Whether a paste can be made, what is selected, and carrying effects
   *  out: asked of it as the current screen, or for one of its own runs
   *  (`forRun`), which it is still asked once replaced. */
  #pasting(forRun: boolean): RunFace {
    return {
      canPaste: () =>
        this.#borrows() ? this.#coreTrusted() : this.#context.canPaste,
      pasteReady: () =>
        this.#borrows() ? this.#corePasteReady() : this.#context.pasteReady,
      selectedText: () =>
        this.#borrows()
          ? Promise.resolve(this.#coreSelection())
          : this.#ask<string | null>(
              'selection',
              null,
              (id) => ({ request: 'selection', id }),
              forRun,
            ),
      trusted: (ask) => {
        if (ask) this.#request({ request: 'askAccessibility' });
        return this.#borrows() ? this.#coreTrusted() : this.#context.trusted;
      },
      carryOut: (effects: Effect[]) =>
        this.#ask<boolean>(
          'effects',
          false,
          (id) => ({ request: 'effects', id, effects }),
          forRun,
        ),
    };
  }

  /** Whether it has gone: its connection closed or detached, it attached
   *  again, or the core is stopping. */
  get gone(): boolean {
    return this.#gone;
  }

  /** Whether this screen pastes with the core's Accessibility: the native
   *  launcher does, so the core answers for it. */
  #borrows(): boolean {
    return this.kind === 'native';
  }

  /** The core's native part; null without one, or if it can't be reached. */
  #native(): ScreenNative | null {
    try {
      return this.#deps.native?.() ?? null;
    } catch {
      return null;
    }
  }

  /** Whether macOS lets the core use Accessibility now; it isn't asked. */
  #coreTrusted(): boolean {
    if (this.#gone) return false;
    try {
      return this.#native()?.probeStatus?.('accessibility') === 'granted';
    } catch {
      return false;
    }
  }

  /** Whether the core could paste now: it is allowed, and no password
   *  field has the keyboard to itself. */
  #corePasteReady(): boolean {
    if (!this.#coreTrusted()) return false;
    try {
      return this.#native()?.secureInput() === false;
    } catch {
      return false;
    }
  }

  /** What is selected in the app in front, read by the core as
   *  `launcher.selectedText` reads it; null for nothing, for too much, or
   *  if it can't be read. */
  #coreSelection(): string | null {
    if (!this.#coreTrusted()) return null;
    try {
      const native = this.#native();
      const front = native?.frontmostApp();
      if (!native || !front) return null;
      const selected = native.selectedText(front.pid);
      return typeof selected === 'string' && selected.length <= MAX_SELECTION
        ? selected
        : null;
    } catch {
      return null;
    }
  }

  /** An overlay was pressed: only one it shows, that takes clicks, and on
   *  a row it lists, does anything. */
  overlayPressed(id: string, itemId: string | null): void {
    const shown = this.#overlays.get(id);
    if (!shown) throw new Error('No overlay shows by that id.');
    const press = overlayPress(shown.view, itemId);
    if (press === undefined)
      throw new Error('That overlay takes no press there.');
    shown.onPress?.(press);
  }

  /** A key or a drag on an overlay: only a grid it shows takes one. */
  overlayInput(id: string, input: GridInput): void {
    const shown = this.#overlays.get(id);
    if (!shown) throw new Error('No overlay shows by that id.');
    if (shown.view.content.kind !== 'grid') {
      throw new Error('That overlay takes no keys.');
    }
    shown.onInput?.(input);
  }

  /** Asks the screen for an overlay, as the screen will take it: one it
   *  would refuse isn't asked for. */
  #showOverlay(
    view: OverlayView,
    onPress?: (itemId: string | null) => void,
    onInput?: (input: GridInput) => void,
  ): boolean {
    const checked = overlayOf(view);
    if (this.#gone || !checked) return false;
    // One with the same id takes the old one's place, and is the newest.
    this.#dropOverlay(checked.id);
    // As the screen does, one past the most drops the oldest.
    while (this.#overlays.size >= MAX_OVERLAYS) {
      const oldest = this.#overlays.keys().next().value;
      if (oldest === undefined) break;
      this.#dropOverlay(oldest);
    }
    const shown: Shown = { view: checked, timer: null };
    if (onPress) shown.onPress = onPress;
    if (onInput) shown.onInput = onInput;
    if (checked.ms !== undefined) {
      shown.timer = setTimeout(() => {
        if (this.#overlays.get(checked.id) === shown) {
          this.#overlays.delete(checked.id);
        }
      }, checked.ms);
      // Never what keeps the process alive.
      shown.timer.unref();
    }
    this.#overlays.set(checked.id, shown);
    this.#request({ request: 'overlay', view: checked });
    return true;
  }

  #hideOverlay(id: string) {
    if (!this.#dropOverlay(id)) return;
    this.#request({ request: 'overlayHide', id });
  }

  /** Forgets an overlay; whether there was one. */
  #dropOverlay(id: string): boolean {
    const shown = this.#overlays.get(id);
    if (!shown) return false;
    if (shown.timer) clearTimeout(shown.timer);
    this.#overlays.delete(id);
    return true;
  }

  #forgetOverlays() {
    // A map goes on past an entry deleted as it is reached.
    for (const id of this.#overlays.keys()) this.#dropOverlay(id);
  }

  /** What the screen said of itself; the rest stays as it was. Once
   *  replaced, nothing it says of itself is taken. */
  report(context: LauncherScreenContext): void {
    if (this.#gone || this.#stoodDown) return;
    const now = this.#context;
    if (context.visible !== undefined) now.visible = context.visible;
    if (context.canPaste !== undefined) now.canPaste = context.canPaste;
    if (context.pasteReady !== undefined) now.pasteReady = context.pasteReady;
    if (context.trusted !== undefined) now.trusted = context.trusted;
    if (context.openAtLogin !== undefined) {
      now.openAtLogin = context.openAtLogin;
    }
    if (context.menuBar !== undefined) now.menuBar = context.menuBar;
    if (context.firstPaint) this.#paint();
  }

  /** Refuses an answer to something not asked, or asked as another kind. */
  check(id: string, kind: Kind): void {
    if (this.#pending.get(id)?.kind !== kind) throw new Error(NOT_ASKED);
  }

  /** The answer to request `id`, which must be one of `kind` still
   *  waiting; anything else is refused, and changes nothing. */
  answer(id: string, kind: Kind, value: unknown): void {
    this.check(id, kind);
    this.#settle(id, value);
  }

  /** An item's hotkey was pressed: only one asked for and given runs. */
  pressed(accelerator: string): void {
    const entry = this.#items.get(accelerator);
    if (!entry?.ok) throw new Error('No item has that hotkey.');
    entry.onPress();
  }

  /**
   * It is no longer the current screen. Replaced by another (`replaced`),
   * it stands down: it is told so, and its hotkeys, dialogs and overlays
   * go, but its own runs may still ask it, and it answers them, until its
   * connection closes. Otherwise it has gone, and all of it goes.
   */
  leave(replaced: boolean): void {
    if (this.#gone) return;
    // Told while it is still the one addressed, before all is let go of.
    if (replaced && !this.#stoodDown) this.#emit('launcher:detached', null);
    if (replaced) this.#stoodDown = true;
    else this.#gone = true;
    // A map goes on past an entry deleted as it is reached.
    for (const [id, pending] of this.#pending) {
      if (this.#gone || !pending.forRun) this.#settle(id, undefined);
    }
    this.#items.clear();
    this.#hotkey = null;
    // The screen takes its overlays away as it loses the core.
    this.#forgetOverlays();
    // What it said of pasting stays true of it while its runs may ask.
    const { canPaste, pasteReady, trusted } = this.#context;
    const kept = !this.#gone;
    this.#context = {
      visible: false,
      canPaste: kept && canPaste,
      pasteReady: kept && pasteReady,
      trusted: kept && trusted,
      openAtLogin: null,
      menuBar: false,
    };
    // What waited for its first frame needs no screen: it goes ahead.
    this.#paint();
  }

  #paint() {
    this.#painted = true;
    if (this.#paintTimer) clearTimeout(this.#paintTimer);
    this.#paintTimer = null;
    for (const fn of this.#painting.splice(0)) {
      try {
        fn();
      } catch (error) {
        this.#log(`Work after the first frame failed: ${error}`);
      }
    }
  }

  #emit(topic: LauncherTopic, data: unknown) {
    if (this.#gone) return;
    try {
      this.#deps.emit(topic, data, this.#owner);
    } catch (error) {
      this.#log(`The launcher's screen couldn't be told ${topic}: ${error}`);
    }
  }

  #request(request: LauncherScreenRequest) {
    this.#emit('launcher:screen', request);
  }

  /**
   * Asks the screen, and waits for its answer: `fallback` if it doesn't
   * answer in time, or goes first. A screen already gone is not asked, and
   * one replaced is asked only for its own runs (`forRun`).
   */
  #ask<T>(
    kind: Kind,
    fallback: T,
    request: (id: string) => LauncherScreenRequest,
    forRun = false,
  ): Promise<T> {
    if (this.#gone || (this.#stoodDown && !forRun)) {
      return Promise.resolve(fallback);
    }
    // Not to be guessed: only the screen that was asked may answer, and an
    // answer to a dialog can choose the folder scripts run from.
    const id = randomBytes(9).toString('base64url');
    const answered = new Promise<T>((resolve) => {
      const timer = setTimeout(
        () => this.#settle(id, undefined),
        this.#waits[kind],
      );
      timer.unref();
      this.#pending.set(id, {
        kind,
        settle: (value) => resolve(value as T),
        fallback,
        timer,
        forRun,
      });
    });
    // The oldest still waiting goes first.
    while (this.#pending.size > MAX_PENDING) {
      const oldest = this.#pending.keys().next().value;
      if (oldest === undefined) break;
      this.#settle(oldest, undefined);
    }
    this.#request(request(id));
    return answered;
  }

  /** Ends request `id` with `value`, or its fallback for undefined. */
  #settle(id: string, value: unknown) {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    pending.settle(value === undefined ? pending.fallback : value);
  }

  #log(line: string) {
    try {
      (this.#deps.log ?? console.error)(`[launcher] ${line}`);
    } catch {
      // A log that fails tells no one less.
    }
  }
}

/**
 * The launcher's screen as the service asks it, before and after one is
 * there: with none, it shows nothing, holds no hotkey and is given no
 * choice, and work that waits for the first paint waits a second, as it
 * would after one. Whether a paste can be made, and what is selected, are
 * asked of the run's own screen during a run (`run`).
 */
function faceSlot(
  screen: () => LauncherFace | null,
  run: () => RunFace | undefined,
  told: (channel: string, data: unknown) => void,
  rowContext: () => FooterContext,
): LauncherFace {
  /** The run's own screen, or else the screen of the moment. */
  const asked = (): Pick<
    LauncherFace,
    'canPaste' | 'pasteReady' | 'trusted' | 'selectedText'
  > | null => run() ?? screen();
  return {
    publish: (channel, data) => {
      // Kept first: what is kept is never more than what was told.
      try {
        told(channel, data);
      } catch (error) {
        console.error(
          `[launcher] What the screen was told wasn't kept: ${error}`,
        );
      }
      screen()?.publish(channel, withViewRowKeys(channel, data, rowContext));
    },
    visible: () => screen()?.visible() ?? false,
    turnOn: () => screen()?.turnOn(),
    turnOff: () => screen()?.turnOff(),
    holdHotkey: (accelerator) => screen()?.holdHotkey(accelerator) ?? false,
    hotkey: () => screen()?.hotkey() ?? null,
    registerHotkey: (accelerator, onPress) =>
      screen()?.registerHotkey(accelerator, onPress) ?? { ok: false },
    unregisterHotkey: (accelerator) => screen()?.unregisterHotkey(accelerator),
    syncMenuBar: () => screen()?.syncMenuBar(),
    menuBarShown: () => screen()?.menuBarShown() ?? false,
    choose: (choice) => screen()?.choose(choice) ?? Promise.resolve([]),
    canPaste: () => asked()?.canPaste() ?? false,
    pasteReady: () => asked()?.pasteReady() ?? false,
    selectedText: () => asked()?.selectedText() ?? Promise.resolve(null),
    trusted: (ask) => asked()?.trusted(ask) ?? false,
    openAtLogin: (): OpenAtLogin | null => screen()?.openAtLogin() ?? null,
    setOpenAtLogin: (on) => screen()?.setOpenAtLogin(on),
    afterFirstPaint: (fn) => {
      const now = screen();
      if (now) now.afterFirstPaint(fn);
      // Never what keeps the process alive.
      else setTimeout(fn, 1000).unref();
    },
    followRun: (runId) => screen()?.followRun(runId),
    runsChanged: () => screen()?.runsChanged(),
    showOverlay: (view, onPress, onInput) =>
      screen()?.showOverlay?.(view, onPress, onInput) ?? false,
    hideOverlay: (id) => screen()?.hideOverlay?.(id),
  };
}

/** A view's list rows told to the screen, each section saying what ⌘↵
 *  runs on its rows and what the footer says for each; anything else as it
 *  is. The context is asked only for a view's rows. */
function withViewRowKeys(
  channel: string,
  data: unknown,
  rowContext: () => FooterContext,
): unknown {
  if (channel === 'launcher:push-view') {
    const pushed = data as { viewId: string; view: LauncherView };
    return { ...pushed, view: viewWithRowKeys(pushed.view, rowContext()) };
  }
  if (channel === 'launcher:view-patch') {
    const patch = data as ViewPatch;
    if (patch.op === 'set-items') {
      return { ...patch, payload: withRowKeys(patch.payload, rowContext()) };
    }
    if (patch.op === 'replace') {
      return {
        ...patch,
        payload: viewWithRowKeys(patch.payload, rowContext()),
      };
    }
  }
  return data;
}

/** A list view with what ⌘↵ runs on its rows and their footers; any other
 *  view as it is. */
export const viewWithRowKeys = (
  view: LauncherView,
  context: FooterContext,
): LauncherView =>
  view.type === 'list'
    ? { ...view, sections: withRowKeys(view.sections, context) }
    : view;
