import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import type { LauncherKeys } from '../../shared/core/launcherApi';
import type { RunningApp } from '../../shared/launcher/appActions';
import type {
  BatteryHealthCounts,
  DiskCounts,
  ReportCounters,
} from '../../shared/system/activity';
import type {
  CpuTicks,
  InterfaceCounts,
  MemoryCounts,
  PowerSource,
  ProcessUsage,
} from '../../shared/system/readings';

/** Everything on the clipboard: for each item, its content by macOS type. */
export type PasteboardItems = [type: string, data: Buffer][][];

export interface FrontApp {
  pid: number;
  bundleId: string;
  name: string;
}

/** What launcher_native.node exports (see launcher_native.mm beside this). */
export interface LauncherNative {
  /** Rises each time something is put on the clipboard. */
  changeCount(): number;
  /** Everything on it; null if that is more than `maxBytes`. */
  readItems(maxBytes: number): PasteboardItems | null;
  /** Puts this there instead; the change count then. */
  writeItems(items: PasteboardItems): number | null;
  /** The files on the clipboard, by path. Finder puts them there by
   *  reference, so readItems can't tell. */
  filePaths(): string[];
  frontmostApp(): FrontApp | null;
  /** Where an app's frontmost window is, as Electron counts. */
  windowBounds(
    pid: number,
  ): { x: number; y: number; width: number; height: number } | null;
  /** Brings an app to the front. */
  activate(pid: number): boolean;
  /** Which mouse buttons are down (bit 0 the left), and how often a drag has
   *  begun, anywhere. */
  dragState(): { buttons: number; dragCount: number };
  /** What is selected in an app's focused field; null if it doesn't say. */
  selectedText(pid: number): string | null;
  /** Presses keys in the app in front. The last four are for a typed
   *  expansion, and are missing from a native part built before it: then
   *  it answers false. */
  postKeys(keys: LauncherKeys): boolean;
  /** Whether a password field, say, has the keyboard to itself. */
  secureInput(): boolean;
  /** Whether macOS lets Offlane control an app; it isn't asked. */
  automation(bundleId: string): 'granted' | 'denied' | 'unasked' | 'unknown';
  /** The paths selected in Finder, at most `max`, each folder's or app's
   *  ending in "/"; none unless Finder is in front. Asked by an Apple event
   *  on a worker thread, one question at a time, without macOS ever asking
   *  the person; or why not: 'refused', 'timeout', 'busy' (a question is
   *  still under way) or 'failed'. With `warm`, Finder is asked only if it
   *  runs, in front or not, and the answer is for nothing. Missing from a
   *  native part built before there was one: then Finder is asked through
   *  AppleScript. */
  finderSelection?(
    max: number,
    timeoutMs: number,
    warm?: boolean,
  ): Promise<unknown>;
  /** The keyboard layouts and input methods turned on in System Settings
   *  (input_source.mm beside this). These three are missing from a native
   *  part built before there were any: then no input source is switched. */
  inputSources?(): { id: string; name: string }[];
  /** The one in use now, by its id; null if macOS doesn't say. */
  currentInputSource?(): string | null;
  /** Switches the keyboard to one; whether macOS did. */
  selectInputSource?(id: string): boolean;
  /** The apps that run and can be seen: those with a Dock icon or a place
   *  in the menu bar (app_control.mm beside this). These three are missing
   *  from a native part built before there were any: then no app is said
   *  to run, and none is hidden or quit. */
  runningApps?(): RunningApp[];
  /** Hides an app, as ⌘H does; whether macOS took the request. */
  hideApp?(pid: number): boolean;
  /** Asks an app to quit, as ⌘Q does, so it may ask about unsaved changes
   *  first; with `force`, ends it at once, and what wasn't saved is lost.
   *  Whether macOS took the request. */
  quitApp?(pid: number, force: boolean): boolean;
  /** The window in front and where it is, in points from the main
   *  display's top left (window_layout.mm beside this); null without
   *  Accessibility, or with no window there. These three are missing from
   *  a native part built before there were any: then no window is moved. */
  focusedWindow?(): {
    pid: number;
    x: number;
    y: number;
    width: number;
    height: number;
    resizable: boolean;
    fullScreen: boolean;
  } | null;
  /** Moves an app's focused window; where the app then left it, or null
   *  if it couldn't be moved. */
  setWindowFrame?(
    pid: number,
    frame: { x: number; y: number; width: number; height: number },
  ): { x: number; y: number; width: number; height: number } | null;
  /** The displays: each whole, and the part of it without the menu bar
   *  and the Dock. */
  screens?(): {
    id: number;
    frame: { x: number; y: number; width: number; height: number };
    visible: { x: number; y: number; width: number; height: number };
  }[];
  /** The window under a point, as focusedWindow gives the one in front
   *  (window_button.mm beside this); null without Accessibility, or with
   *  no window there. These three are missing from a native part built
   *  before there were any: then the green button is left alone. */
  windowAt?(
    x: number,
    y: number,
  ): {
    pid: number;
    x: number;
    y: number;
    width: number;
    height: number;
    resizable: boolean;
    fullScreen: boolean;
  } | null;
  /** Moves the window under a point, if it is still that app's; where
   *  the app then left it, or null. */
  setWindowFrameAt?(
    x: number,
    y: number,
    pid: number,
    frame: { x: number; y: number; width: number; height: number },
  ): { x: number; y: number; width: number; height: number } | null;
  /** Presses the green button under a point, as a click there would;
   *  whether there was one to press. */
  pressFullScreenButtonAt?(x: number, y: number): boolean;
  /** Every app with a place in the Dock that isn't hidden, with its
   *  windows in the order Accessibility lists them; one that can't be laid
   *  out is a null, so that each keeps its place (window_sets.mm beside
   *  this). Empty without Accessibility. These two are missing from a
   *  native part built before there were any: then no layout is saved or
   *  applied. */
  appWindows?(): {
    pid: number;
    bundleId: string;
    name: string;
    windows: ({
      title: string;
      x: number;
      y: number;
      width: number;
      height: number;
      minimised: boolean;
      fullScreen: boolean;
      /** The file it shows, where the app says; absent from a native
       *  part built before this was read. */
      document?: string;
    } | null)[];
  }[];
  /** Moves the app's window at that place in its list, if it still has
   *  that title; where the app then left it, or null. */
  setAppWindowFrame?(
    pid: number,
    index: number,
    title: string,
    frame: { x: number; y: number; width: number; height: number },
  ): { x: number; y: number; width: number; height: number } | null;
  /** The displays that are drawn to, each by macOS's UUID for it, with its
   *  place and size in points (displays.mm beside this). These three are
   *  missing from a native part built before there were any: then no
   *  display is moved. */
  displays?(): {
    id: string;
    x: number;
    y: number;
    width: number;
    height: number;
  }[];
  /** Puts each display named at its place, all at once; whether macOS
   *  did. Nothing moves unless every one is connected. */
  setDisplayOrigins?(moves: { id: string; x: number; y: number }[]): boolean;
  /** Calls `changed` each time the displays have changed, in place of any
   *  function given before; null stops. Whether it now watches. */
  watchDisplays?(changed: (() => void) | null): boolean;
  /** The menus of an app's menu bar but the Apple menu, read through
   *  Accessibility a level at a time, for at most `budgetMs`
   *  (menus.mm beside this): `{ menus, cut }`, each item with its title,
   *  whether it is enabled, its shortcut and its children, as
   *  shared/launcher/menus.ts reads them. Null without Accessibility, or
   *  for an app with no menu bar. These three are missing from a native
   *  part built before there were any: then no menu is searched. */
  menuItems?(pid: number, budgetMs: number): Promise<unknown>;
  /** Presses the item at the end of a path of titles from the menu bar;
   *  whether it was found, enabled, and pressed. */
  pressMenuItem?(pid: number, path: string[]): Promise<boolean>;
  /** The title of an app's focused window; null if it doesn't say. */
  windowTitle?(pid: number): string | null;
  /** Whether this Mac has the call that switches Bluetooth's power
   *  (bluetooth.mm beside this). These five are missing from a native part
   *  built before there were any: then Bluetooth is never switched. */
  bluetoothSwitchable?(): boolean;
  /** Whether macOS lets Offlane use Bluetooth; it isn't asked. 'unknown'
   *  where it can't be asked on this Mac. */
  bluetoothAccess?(): 'granted' | 'denied' | 'unasked' | 'unknown';
  /** Has macOS ask the person, the first time; whether it could. */
  askBluetoothAccess?(): boolean;
  /** Whether Bluetooth is on; null where it can't be read. */
  bluetoothPower?(): boolean | null;
  /** Turns Bluetooth on or off; whether it was done. */
  setBluetoothPower?(on: boolean): boolean;
  /** Shows macOS's colour magnifier, which needs no permission, and calls
   *  `done` once with the colour picked, in sRGB, or null if the person
   *  pressed Esc (colour_sampler.mm beside this). Whether it showed: not
   *  while one already does. Missing from a native part built before
   *  there was one: then no colour is picked. */
  sampleColour?(
    done: (colour: { red: number; green: number; blue: number } | null) => void,
  ): boolean;
  /** Calls `activated` with an app's process id each time it comes to the
   *  front, in place of any function given before; null stops. Whether it
   *  now watches (idle_apps.mm beside this). These three are missing from
   *  a native part built before there were any: then no app is quit for
   *  being idle. */
  watchActivations?(activated: ((pid: number) => void) | null): boolean;
  /** The processes playing sound now, as Core Audio lists them; null
   *  where it can't say (before macOS 14). */
  soundPlayers?(): { pid: number; bundleId: string }[] | null;
  /** Whether any of an app's windows has unsaved changes; null without
   *  Accessibility, or where the app doesn't answer. */
  editedDocument?(pid: number): boolean | null;
  /** Every window the system lists, front to back for those on screen,
   *  with its app, layer, place and state, and its title where Screen
   *  Recording or Accessibility gives it (window_list.mm beside this), as
   *  shared/windows/windowList.ts reads them. Read on a worker thread for
   *  at most `budgetMs`. These seven are missing from a native part built
   *  before there were any: then no window is listed. */
  windowList?(budgetMs: number): Promise<unknown>;
  /** Brings one window to the front, and its app: 'window' if it was
   *  found and raised, 'app' if only its app could be (it is on another
   *  Space), null if neither. Needs Accessibility. */
  raiseWindow?(pid: number, windowId: number): Promise<unknown>;
  /** Closes or minimises one window, as its buttons do; whether it was
   *  done. Needs Accessibility. */
  controlWindow?(
    pid: number,
    windowId: number,
    what: 'close' | 'minimise',
  ): Promise<boolean>;
  /** Moves and sizes one window; where the app then left it, or null.
   *  Needs Accessibility. */
  setFrameOfWindow?(
    pid: number,
    windowId: number,
    frame: { x: number; y: number; width: number; height: number },
  ): Promise<unknown>;
  /** A picture of one window as PNG, at most `px` either way; null without
   *  Screen Recording, before macOS 14, or for a window that has gone. */
  windowImage?(windowId: number, px: number): Promise<Buffer | null>;
  /** Whether macOS lets Offlane record the screen; it isn't asked. */
  screenRecordingAccess?(): boolean;
  /** Has macOS ask the person, the first time; whether it is allowed. */
  askScreenRecording?(): boolean;
  /** What the Mac is doing, for the menu bar's gauges and the system
   *  alerts (system_stats.mm beside this). These five are missing from a
   *  native part built before there were any: then no gauge can be shown,
   *  and only the disk is watched. */
  cpuTicks?(): CpuTicks | null;
  memoryCounts?(): MemoryCounts | null;
  /** The internal battery; null for a Mac without one. */
  powerSource?(): PowerSource | null;
  networkCounts?(): InterfaceCounts[];
  /** The person's own processes, as macOS lets them be read. */
  processUsage?(): ProcessUsage[];
  /** The apps that run with a Dock icon (window_watch.mm beside this).
   *  These six are missing from a native part built before there were
   *  any: then no app is quit as its last window closes. */
  regularApps?(): { pid: number; bundleId: string }[];
  /** Calls `changed` each time an app starts or ends, in place of any
   *  function given before; null stops. Whether it now watches. */
  watchApps?(changed: (() => void) | null): boolean;
  /** Calls `changed` with an app's process id each time one of its
   *  windows watched opens or closes; null stops, and lets go of every
   *  app watched. Whether it now watches. */
  watchWindows?(changed: ((pid: number) => void) | null): boolean;
  /** Watches an app's windows through Accessibility; whether it now does. */
  observeWindows?(pid: number): boolean;
  /** Stops watching an app's windows. */
  unobserveWindows?(pid: number): void;
  /** How many standard windows an app has, minimised ones among them;
   *  null without Accessibility, or where it doesn't answer. */
  windowCount?(pid: number): number | null;
  /** Notification Center's windows, read through Accessibility as a tree
   *  of each element's role, subrole, description, action names and
   *  children (notification_center.mm beside this), as
   *  shared/launcher/notificationCenter.ts reads it; null without
   *  Accessibility. These two are missing from a native part built before
   *  there were any: then no notification is dismissed. */
  notificationTree?(): Promise<unknown>;
  /** Does an action of the element at a path of places, the first among
   *  the windows; whether it had that action and it was done. */
  pressNotificationAction?(path: number[], action: string): Promise<boolean>;
  /** The input monitor's event tap (input_tap.mm beside this), used only
   *  through src/input/monitor.ts. Whether macOS lets Offlane watch input
   *  (Input Monitoring) and change it (Accessibility); it isn't asked.
   *  These five are missing from a native part built before there was a
   *  tap: then nothing watches input. */
  inputAccess?(): { listen: boolean; post: boolean };
  /** Has macOS ask the person, the first time; whether it is allowed. */
  askInputAccess?(what: 'listen' | 'post'): boolean;
  /** Starts the tap with these rules (JSON), in place of any before,
   *  calling `report` with each match and change of state. False, and
   *  nothing started, if the rules are refused or macOS doesn't already
   *  allow what they need. */
  startInputTap?(rules: string, report: (report: unknown) => void): boolean;
  /** Swaps in new rules whole; false if refused, or if the tap must be
   *  started again for them. */
  setInputRules?(rules: string): boolean;
  /** Stops the tap, and forgets what it kept. */
  stopInputTap?(): void;
  /** Calls `started` with an app's process id and bundle id (empty for one
   *  with none) each time it starts or comes to the front, in place of any
   *  function given before; null stops. Whether it now watches
   *  (work_sessions.mm beside this). Missing from a native part built
   *  before there was one: then no app is kept away. */
  watchAppStarts?(
    started: ((pid: number, bundleId: string) => void) | null,
  ): boolean;
  /** What the Activity Board reads beside the gauges (activity.mm beside
   *  this), each as counters since the Mac started. These four are missing
   *  from a native part built before there were any: then the board shows
   *  each of their parts as not available. Each part's energy and the
   *  graphics processor's states; null where macOS has no reporting
   *  counters. */
  reportCounters?(): ReportCounters | null;
  /** The battery's health; null for a Mac without one. */
  batteryHealth?(): BatteryHealthCounts | null;
  /** macOS's own number for how warm the Mac runs, from 0 to 3. */
  thermalState?(): number;
  /** Every disk's bytes read and written; null where none could be read. */
  diskCounts?(): DiskCounts | null;
  /** Whether the calls that reach an external display's I²C were found
   *  on this Mac (brightness.mm beside this). These five are missing from
   *  a native part built before there were any: then no display's
   *  brightness is set. */
  ddcReady?(): boolean;
  /** The external displays, as shared/launcher/brightness.ts reads them. */
  externalDisplays?(): unknown;
  /** Writes DDC/CI bytes to the display with this UUID; whether it could. */
  ddcWrite?(id: string, bytes: number[]): Promise<boolean>;
  /** Writes DDC/CI bytes, waits for the display to answer, and reads
   *  `length` bytes back; null if either failed. */
  ddcRead?(id: string, bytes: number[], length: number): Promise<unknown>;
  /** Where the pointer is, as the displays are placed. */
  pointerLocation?(): unknown;
  /** Where the caret is in the field being typed in, as { x, y, width,
   *  height } from the main display's top left; null where the app doesn't
   *  say (caret.mm beside this). Missing from a native part built before
   *  there was one: then lists go by the pointer. */
  caretBounds?(): unknown;
  /** Calls `changed` each time sound starts or stops on the output, the
   *  output changes, or an app starts or ends, in place of any function
   *  given before; null stops (play_key.mm beside this). Whether it now
   *  watches. Missing from a native part built before there was one: then
   *  the play key is never kept from macOS. */
  watchPlayback?(changed: (() => void) | null): boolean;
  /** Whether Caps Lock is on; null where it can't be read (caps_lock.mm
   *  beside this). */
  capsLockOn?(): boolean | null;
  /** Turns Caps Lock on or off; whether it could. */
  setCapsLock?(on: boolean): boolean;
  /** The displays with their menu bars and notches, as
   *  shared/launcher/edgeTray.ts reads them (edge_tray.mm beside this).
   *  These three are missing from a native part built before there were
   *  any: then the tray's place is worked out as on a display without a
   *  notch, and a file moved is looked for only in its own folder. */
  trayDisplays?(): unknown;
  /** macOS's bookmark of a file, base64; null if none could be made. */
  fileBookmark?(path: string): string | null;
  /** Where the file a bookmark was made of is now; null if it can't be
   *  found. */
  followBookmark?(bookmark: string): string | null;
  /** Presses a key, by its virtual key code, with these modifiers held and
   *  no others, in the app in front; whether it was posted. Refused while
   *  Accessibility isn't allowed (button_mapper.mm beside this). These two
   *  are missing from a native part built before there were any: then
   *  Button Mapper can't start. */
  pressShortcut?(key: number, mods: string[]): boolean;
  /** Opens Mission Control; whether it was asked to open. */
  openMissionControl?(): boolean;
  /** The modifiers held on the keyboard now, by the names input rules use
   *  ('cmd', 'ctrl', 'opt', 'shift', 'fn'), as the hardware has them
   *  (window_cycler.mm beside this). Window Cycler reads it while it is
   *  open, as the tap says nothing of a modifier let go of. Missing from a
   *  native part built before there was one: then no window is cycled. */
  heldModifiers?(): string[];
  /** The role and subrole of the element that has the keyboard in an app,
   *  as Accessibility names them, each empty where it has none; null
   *  without Accessibility, or where the app doesn't answer
   *  (finder_keys.mm beside this). These two are missing from a native
   *  part built before there were any: then Finder Keys can't start. */
  focusedRole?(pid: number): { role: string; subrole: string } | null;
  /** How often an app has come to the front since this was first called. */
  activationCount?(): number;
  /** The core as macOS sees it, for Permission Check: its process id, its
   *  program's path, its signing identifier and team (null where it isn't
   *  signed so), and the version of macOS (permission_check.mm beside
   *  this). These four are missing from a native part built before there
   *  were any: then the core asks for nothing. */
  probeProcess?(): unknown;
  /** Which of these reason keys the app's Info.plist holds, each with
   *  text. */
  probeReasons?(keys: string[]): unknown;
  /** What macOS says of one permission in the core, as
   *  shared/launcher/permissionCheck.ts names states; it isn't asked. */
  probeStatus?(permission: string): unknown;
  /** Asks macOS for one permission and calls `done` once with what it
   *  answered. Whether it asked: never for one whose reason key the app
   *  lacks, nor for one the core can't ask for. */
  probeAsk?(permission: string, done: (answer: unknown) => void): boolean;
}

/** The file's name, in `native/` beside the built core, or beside this file
 *  while it runs from source. */
export const LAUNCHER_NATIVE_FILE = 'launcher_native.node';

/** Where the native part is: the release puts it in `native/` beside the
 *  built core; scripts/build-launcher-native.sh, beside this source file. */
export function launcherNativePath(
  from: string = __dirname,
  exists: (file: string) => boolean = existsSync,
): string {
  const built = path.join(from, 'native', LAUNCHER_NATIVE_FILE);
  return exists(built) ? built : path.join(from, LAUNCHER_NATIVE_FILE);
}

let native: LauncherNative | null | undefined;

/** The launcher's own native part; null if it doesn't load, and then what
 *  needs it does without. */
export function launcherNative(): LauncherNative | null {
  if (process.platform !== 'darwin') return null;
  if (native === undefined) {
    try {
      // Required here, not imported, so it loads only on macOS, and by a
      // path the bundler leaves alone.
      native = createRequire(__filename)(
        launcherNativePath(),
      ) as LauncherNative;
    } catch (error) {
      console.warn('[launcher] Its native part didn’t load:', error);
      native = null;
    }
  }
  return native;
}
