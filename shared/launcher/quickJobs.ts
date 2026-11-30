// A quick conversion, as the launcher shows it under the search field. No
// Electron, Node or React imports, so main, the launcher page and the unit
// tests all load it.

export interface QuickJob {
  id: string;
  /** "Muting clip.mov", then "Muted clip.mov". */
  title: string;
  /** A line under it: how far it is, what it made, or what went wrong. */
  detail: string;
  state: 'running' | 'done' | 'failed';
  /** 0 to 100 while it runs; null while it can't tell. */
  progress: number | null;
  /** How many files it made. */
  made: number;
}

/** What can be done to one. */
export type QuickJobAction =
  | 'cancel'
  | 'background'
  | 'reveal'
  | 'open'
  | 'dismiss';

/** What can be done now, the first being what ↵ does. */
export function quickJobActions({ state, made }: QuickJob): QuickJobAction[] {
  if (state === 'running') return ['background', 'cancel'];
  return made === 0
    ? ['dismiss']
    : made === 1
      ? ['reveal', 'open', 'dismiss']
      : ['reveal', 'dismiss'];
}

export const quickJobTitles: Record<QuickJobAction, string> = {
  cancel: 'Cancel',
  background: 'Run in Background',
  reveal: 'Show in Finder',
  open: 'Open',
  dismiss: 'Dismiss',
};
