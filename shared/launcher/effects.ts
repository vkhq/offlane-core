// What the launcher's service asks its screen to do. The service decides
// (what an action means, which file, which link); the screen only carries
// out what is listed, in order. Effects never reach a page: they hold paths,
// and only main's screen, which is trusted, reads them. Pure types and
// checks: no Electron, Node or React.
import type { LauncherView } from './views';
import type { OpenRequest } from './types';

/** What is pasted into the app in front. */
export type PasteContent =
  /** Text; a formatted snippet's also as HTML and RTF, for apps that take
   *  formatting. */
  { text: string; html?: string; rtf?: string } | { png: Uint8Array };

/** What a typed expansion puts on the clipboard: plain text always, and a
 *  formatted snippet's HTML and RTF for apps that take formatting. */
export interface ExpansionContent {
  text: string;
  html?: string;
  rtf?: string;
}

/** A delimiter typed again after an expansion, as the key that types it. */
export type ExpansionKey = 'space' | 'tab' | 'return';

/** The sounds a screen plays when asked. */
export type LauncherSound = 'listen-start' | 'listen-stop';

/** Something only the screen can do. */
export type Effect =
  /** Hides the panel. */
  | { kind: 'hide' }
  /** Shows the panel, unless it shows already. */
  | { kind: 'show' }
  /** Keeps the panel open, whatever else is clicked. */
  | { kind: 'keepOpen' }
  /** A short note in the panel, if it shows. */
  | { kind: 'toast'; text: string }
  /** Shows the panel with a view in it, for a hotkey's item or one shown
   *  by its id. With `press`, a form's button is pressed as it shows, as
   *  the person would press it (`launcher.formTool`): a quicklink's folder
   *  button, for a folder to be chosen at once. A face that doesn't know
   *  the button shows the form as it is. */
  | { kind: 'pushView'; viewId: string; view: LauncherView; press?: string }
  /** Opens a web link (or another app's), or a file or folder; with `app`,
   *  in that app. A file that can't be opened fails the effect. */
  | { kind: 'open'; url: string; app?: string }
  | { kind: 'open'; path: string; app?: string }
  /** Shows these in Finder, with Finder in front. */
  | { kind: 'reveal'; paths: string[] }
  /** Puts text, files or a picture on the clipboard. */
  | { kind: 'copy'; text: string }
  | { kind: 'copy'; files: string[] }
  | { kind: 'copy'; png: Uint8Array }
  /** Pastes into the app in front, once the panel is out of the way. It
   *  answers whether it was pasted. Text goes on the clipboard as plain
   *  text alone (PLAIN_TEXT_TYPE in clipboard.ts), with no other type but
   *  the HTML and RTF a formatted snippet comes with. */
  | { kind: 'paste'; content: PasteContent; cursorBack?: number }
  /** A typed keyword replaced by its snippet, in the app in front, without
   *  the panel: `erase` presses of ⌫ take back what was typed (the keyword,
   *  and the delimiter that ended it); the clipboard as it was is kept
   *  aside, the content pasted, and the clipboard put back whether or not
   *  pasting worked; then `retype` (the delimiter) is typed again, and ←
   *  pressed `cursorBack` times. carryOutExpansion in expansions.ts does it
   *  in that order. It answers whether it was pasted. */
  | {
      kind: 'expand';
      erase: number;
      content: ExpansionContent;
      retype?: ExpansionKey;
      cursorBack?: number;
    }
  /** Previews a file over the panel, which stays. */
  | { kind: 'quickLook'; path: string }
  /** Opens a route of the main window's page (a tool, History, Settings),
   *  bringing Offlane forward unless the request is for the background. */
  | { kind: 'openPage'; request: OpenRequest }
  /** Starts dragging these files out of the panel. */
  | { kind: 'dragOut'; files: string[] }
  /** Sends these files by AirDrop: macOS's own sheet asks to whom
   *  (NSSharingService). */
  | { kind: 'airDrop'; files: string[] }
  /** A sound, for a timer nobody was told of. */
  | { kind: 'beep' }
  /** A short sound that says something began or ended, chosen by the
   *  screen: Speak to Type starting and stopping to listen. */
  | { kind: 'sound'; sound: LauncherSound }
  /** A note beside the menu bar icon, for a while. */
  | { kind: 'menuBarNote'; text: string }
  /** Opens one of the app's own windows, bringing Offlane forward. */
  | { kind: 'openWindow'; window: AppWindow };

/** The app's own windows a command opens: the Activity Board, and Disk
 *  Tidy. */
export type AppWindow = 'activity' | 'tidy' | 'meeting';

/** What a call did, and what is left for the screen to do. */
export interface Acted<T> {
  value: T;
  /** Carried out in this order, after the call answers. */
  effects: Effect[];
}
