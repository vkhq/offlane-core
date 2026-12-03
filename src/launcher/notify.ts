// Says that a run has ended, when the launcher isn't there to: a notification
// with buttons to show what it made in Finder and to copy it. Where macOS
// won't show them, nothing is said: its card is there when the panel next
// opens. Electron's notifications are passed in, so unit tests can load it.
import type { QuickNote } from './features/quickrun';

/** A run that took less than this ends before anyone looks away. */
export const NOTE_AFTER_MS = 2000;

/** The buttons of a note with files, in order. */
export const NOTE_BUTTONS = ['Show in Finder', 'Copy'] as const;

/** As much of Electron's Notification as it needs. */
export interface NoteWindow {
  on(event: 'click' | 'close', listener: () => void): unknown;
  on(
    event: 'action',
    listener: (details: { actionIndex: number }) => void,
  ): unknown;
  on(
    event: 'failed',
    listener: (event: unknown, error: string) => void,
  ): unknown;
  show(): void;
}

export interface RunNotesDeps {
  /** Whether the person wants them (Settings › Launcher). */
  wanted: () => boolean;
  make: (options: {
    title: string;
    body: string;
    buttons: readonly string[];
  }) => NoteWindow;
  /** It was clicked: shows the launcher, with how the run ended. */
  open: () => void;
  reveal: (files: string[]) => void;
  copy: (files: string[]) => void;
  log: (message: string, error: unknown) => void;
}

export class RunNotes {
  /** Those that can still be clicked: one collected as garbage can't. */
  private readonly shown = new Set<NoteWindow>();
  /** It was logged that macOS won't show them: not again. */
  private logged = false;

  constructor(private readonly deps: RunNotesDeps) {}

  /** A run has ended with the launcher hidden. */
  ended({ title, body, outputs, ms }: QuickNote): void {
    if (ms < NOTE_AFTER_MS || !this.deps.wanted()) return;
    const note = this.deps.make({
      title,
      body,
      buttons: outputs.length > 0 ? NOTE_BUTTONS : [],
    });
    this.shown.add(note);
    const gone = () => void this.shown.delete(note);
    note.on('click', () => {
      gone();
      this.deps.open();
    });
    note.on('action', ({ actionIndex }) => {
      gone();
      if (actionIndex === 0) this.deps.reveal(outputs);
      if (actionIndex === 1) this.deps.copy(outputs);
    });
    note.on('close', gone);
    note.on('failed', (_event, error) => {
      gone();
      if (this.logged) return;
      this.logged = true;
      this.deps.log('[launcher] notifications can’t be shown:', error);
    });
    note.show();
  }
}
