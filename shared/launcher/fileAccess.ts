// SPDX-License-Identifier: GPL-3.0-or-later
// Asking for access to files, the first time the launcher's files view
// opens: what the view says, which every launcher draws alike from this
// description, and what each choice and each check of access leads to, as
// a pure state machine. Until the person answers, no index is made and no
// folder is read, so macOS asks them for nothing. The core keeps the wait
// (src/launcher/fileAccess.ts). No Electron, Node or React imports, so
// main, the app's pages and the unit tests all load it.

/** Where System Settings lists the apps with Full Disk Access. */
export const FULL_DISK_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFilesAccess';

/** How often access is checked while the person is in System Settings… */
export const CHECK_EVERY_MS = 1_000;
/** …and for how long, before the view stops waiting. */
export const WAIT_UP_TO_MS = 3 * 60_000;

/** What the person can choose in the view. */
export const FILE_ACCESS_CHOICES = ['fullDisk', 'homeOnly', 'notNow'] as const;
export type FileAccessChoice = (typeof FILE_ACCESS_CHOICES)[number];

/** One of the view's buttons, in the order drawn. */
export interface FileAccessButton {
  choice: FileAccessChoice;
  label: string;
  /** The key that chooses it, as symbols, if any: ↵ for the first, Esc for
   *  the last. */
  keys?: string[];
}

/**
 * The view shown in place of the files view until the person has answered,
 * as the core describes it: a launcher draws it as it is, deciding nothing.
 */
export interface FileAccessView {
  title: string;
  body: string;
  buttons: FileAccessButton[];
  /** One line under the buttons. */
  note: string;
  /** Whether the core is waiting for Full Disk Access to be turned on: a
   *  launcher may say so, and the first button opens System Settings
   *  again. */
  waiting: boolean;
}

export const FILE_ACCESS_TITLE = 'Search Your Files with Offlane';
export const FILE_ACCESS_BODY =
  'Offlane keeps its own list of your files’ names, on this Mac only, so that finding them is instant. To list every folder, give Offlane Full Disk Access.';
export const FILE_ACCESS_NOTE = 'Turn on Offlane in the list that opens.';
/** The line in place of the note while access is waited for. */
export const FILE_ACCESS_WAITING =
  'Waiting for Full Disk Access to be turned on…';

/** The view as it is drawn now. */
export function fileAccessView(waiting: boolean): FileAccessView {
  return {
    title: FILE_ACCESS_TITLE,
    body: FILE_ACCESS_BODY,
    buttons: [
      { choice: 'fullDisk', label: 'Allow Full Disk Access', keys: ['↵'] },
      { choice: 'homeOnly', label: 'Home Folder Only' },
      { choice: 'notNow', label: 'Not Now', keys: ['Esc'] },
    ],
    note: waiting ? FILE_ACCESS_WAITING : FILE_ACCESS_NOTE,
    waiting,
  };
}

/** A choice from a launcher, which is untrusted: null for anything that
 *  isn't one of the three. */
export function checkFileAccessChoice(raw: unknown): FileAccessChoice | null {
  return FILE_ACCESS_CHOICES.find((choice) => choice === raw) ?? null;
}

/**
 * What a launcher does next, after a choice or once the wait ends: show the
 * files view (the index has been started), go back to the results, or show
 * the access view as given.
 */
export type FileAccessAnswer =
  | { next: 'files' }
  | { next: 'back' }
  | { next: 'view'; view: FileAccessView };

/** Where asking stands. Answered is the launcher's own setting (the index
 *  asked for); the rest lasts only while the core runs. */
export type FileAccessState =
  | { kind: 'unasked' }
  | { kind: 'waiting'; since: number }
  | { kind: 'answered' };

/** What happened. */
export type FileAccessEvent =
  | { type: 'choose'; choice: FileAccessChoice; now: number }
  /** Access was checked while waiting: `granted` is null when it couldn't
   *  be told, which counts as not yet. */
  | { type: 'checked'; granted: boolean | null; now: number }
  /** The panel hid, or the core is stopping. */
  | { type: 'hidden' };

/** What the core does about it, in this order. */
export type FileAccessTask =
  /** Opens System Settings at Full Disk Access, keeping the panel. */
  | 'openSettings'
  /** Checks access every CHECK_EVERY_MS from now. */
  | 'startWait'
  | 'stopWait'
  /** Notes the index as asked for, and starts it at once. */
  | 'startIndex'
  /** Shows the panel again, in front of System Settings. */
  | 'bringBack';

export interface FileAccessStep {
  state: FileAccessState;
  tasks: FileAccessTask[];
  /** What the launcher is told, if anything. */
  answer: FileAccessAnswer | null;
}

/**
 * The next state, what the core does, and what the launcher is told. Once
 * answered, the view is never shown again, whatever comes: only deleting
 * the index makes it unasked again, which the state is read from.
 */
export function nextFileAccess(
  state: FileAccessState,
  event: FileAccessEvent,
): FileAccessStep {
  const stay = (answer: FileAccessAnswer | null = null): FileAccessStep => ({
    state,
    tasks: [],
    answer,
  });
  if (state.kind === 'answered') {
    return stay(event.type === 'choose' ? { next: 'files' } : null);
  }
  const waiting = state.kind === 'waiting';
  const stopping: FileAccessTask[] = waiting ? ['stopWait'] : [];
  switch (event.type) {
    case 'choose':
      if (event.choice === 'fullDisk') {
        // Chosen again while waiting: Settings is opened again, and the
        // three minutes start afresh.
        return {
          state: { kind: 'waiting', since: event.now },
          tasks: [...stopping, 'openSettings', 'startWait'],
          answer: { next: 'view', view: fileAccessView(true) },
        };
      }
      if (event.choice === 'homeOnly') {
        return {
          state: { kind: 'answered' },
          tasks: [...stopping, 'startIndex'],
          answer: { next: 'files' },
        };
      }
      return {
        state: { kind: 'unasked' },
        tasks: stopping,
        answer: { next: 'back' },
      };
    case 'checked':
      if (!waiting) return stay();
      if (event.granted === true) {
        return {
          state: { kind: 'answered' },
          tasks: ['stopWait', 'startIndex', 'bringBack'],
          answer: { next: 'files' },
        };
      }
      if (event.now - state.since >= WAIT_UP_TO_MS) {
        // Not given in time: the view stays, no longer waiting, and
        // nothing is indexed.
        return {
          state: { kind: 'unasked' },
          tasks: ['stopWait'],
          answer: { next: 'view', view: fileAccessView(false) },
        };
      }
      return stay();
    case 'hidden':
      return waiting
        ? { state: { kind: 'unasked' }, tasks: ['stopWait'], answer: null }
        : stay();
  }
}
