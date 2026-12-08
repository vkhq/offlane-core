import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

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
  /** Presses keys in the app in front. */
  postKeys(keys: 'cmd+v' | 'cmd+c' | 'left'): boolean;
  /** Whether a password field, say, has the keyboard to itself. */
  secureInput(): boolean;
  /** Whether macOS lets Offlane control an app; it isn't asked. */
  automation(bundleId: string): 'granted' | 'denied' | 'unasked' | 'unknown';
  /** The keyboard layouts and input methods turned on in System Settings
   *  (input_source.mm beside this). These three are missing from a native
   *  part built before there were any: then no input source is switched. */
  inputSources?(): { id: string; name: string }[];
  /** The one in use now, by its id; null if macOS doesn't say. */
  currentInputSource?(): string | null;
  /** Switches the keyboard to one; whether macOS did. */
  selectInputSource?(id: string): boolean;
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
