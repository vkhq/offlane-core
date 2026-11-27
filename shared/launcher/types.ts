// The launcher's shared types, used by the main process and the launcher page.
// No Electron, Node or React imports, since both sides load this.
import type { ExternalToolId } from '../externalTools';
import type { FileKind } from '../fileKinds';

/** Where an item came from. */
export type Source = 'tool' | 'command';

/** One row in the results. */
export interface LauncherItem {
  /** Stable across launches: `${source}:${key}`, e.g. "tool:video-to-gif". */
  id: string;
  source: Source;
  title: string;
  /** A second line: the tool's group, an app's folder… */
  subtitle?: string;
  keywords?: string[];
  /** For files: which tools can take it. */
  kind?: FileKind;
}

/** Channel names for the launcher's IPC. */
export const LAUNCHER_IPC = {
  hide: 'launcher:hide',
  ready: 'launcher:ready',
  resize: 'launcher:resize',
  run: 'launcher:run',
  shown: 'launcher:shown',
  state: 'launcher:state',
  willHide: 'launcher:will-hide',
} as const;

/** What the page asks main for each time it shows (`launcher:state`). */
export interface LauncherState {
  /** Programs turned on in Settings › Toolkits: their tools are listed. */
  enabledExternal: ExternalToolId[];
}

/** main → main window: open a tool in a new tab. */
export const APP_OPEN = 'app:open';

/** What main sends the main window with APP_OPEN. */
export interface OpenRequest {
  toolId: string;
}
