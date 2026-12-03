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
}

let native: LauncherNative | null | undefined;

/** The launcher's own native part; null if it doesn't load, and then what
 *  needs it does without. */
export function launcherNative(): LauncherNative | null {
  if (process.platform !== 'darwin') return null;
  if (native === undefined) {
    try {
      // Required here, not imported, so it loads only on macOS. It is built
      // beside this file by scripts/build-launcher-native.sh.
      native = require('./launcher_native.node') as LauncherNative;
    } catch (error) {
      console.warn('[launcher] Its native part didn’t load:', error);
      native = null;
    }
  }
  return native;
}
