// SPDX-License-Identifier: GPL-3.0-or-later
// Start at Login is on by default. macOS keeps whether Offlane opens at
// login, and the face of the moment (the app, or the launcher) registers it
// and says how it stands; the core never touches macOS itself. What the core
// keeps is whether it has made its one first-run choice, as a note in its
// own folder:
//
// - no note, on a Mac where Offlane never ran: the first run. The note says
//   `pending` at once, so a first run that ends early is still the first.
// - `pending`: the first time a face says Start at Login is off, it is
//   turned on, and macOS shows its usual notice. Said to be on, or waiting
//   for the person's approval, it is left so. Either way the note then says
//   `done`.
// - `done`, or no note where Offlane ran before (an update from a version
//   that kept none): nothing is ever turned on, so a person who turned it
//   off is never turned back on.
//
// No Electron import: what it does comes in as arguments, so its tests run
// under plain Node.

import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

import type { OpenAtLogin } from '../../shared/launcher/types';

/** The note's name, in the core's own folder. */
export const LOGIN_NOTE = 'start-at-login';

/** What the note says. */
export type LoginNote = 'pending' | 'done';

/** Files any earlier run of Offlane leaves in its data folder: one found
 *  means this isn't the first run. */
export const EARLIER_RUN_FILES: readonly string[] = [
  'settings.json',
  'launcher.json',
  'sessions.db',
  'tool-settings.json',
  path.join('tools', 'jobs.json'),
  path.join('core', 'grants.json'),
];

/** Whether Offlane ran before with `userData` as its data folder. */
export function ranBefore(userData: string): boolean {
  return EARLIER_RUN_FILES.some((file) =>
    existsSync(path.join(userData, file)),
  );
}

/** The note in `dir`, or null if there is none that can be read. Never read
 *  through a link. */
export function readLoginNote(dir: string): LoginNote | null {
  let text = '';
  try {
    const fd = openSync(
      path.join(dir, LOGIN_NOTE),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const buffer = Buffer.alloc(16);
      text = buffer.subarray(0, readSync(fd, buffer, 0, 16, 0)).toString();
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  return text === 'pending' || text === 'done' ? text : null;
}

/** Writes the note in `dir`. Never through a link; readable by the person
 *  alone. */
export function writeLoginNote(dir: string, note: LoginNote): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(
    path.join(dir, LOGIN_NOTE),
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, note);
  } finally {
    closeSync(fd);
  }
}

export interface LoginDefaultDeps {
  /** The core's own folder, where the note is kept. */
  dir: string;
  /** Whether Offlane ran before, looked at before anything of this run is
   *  written. */
  ranBefore: boolean;
  /** Start at Login as the face of the moment has it: null with no face. */
  state(): OpenAtLogin | null;
  /** Asks the face to turn Start at Login on. */
  turnOn(): void;
  log(line: string): void;
}

/** The first-run default for Start at Login, made once and remembered. */
export class LoginDefault {
  readonly #deps: LoginDefaultDeps;
  #note: LoginNote;

  constructor(deps: LoginDefaultDeps) {
    this.#deps = deps;
    const found = readLoginNote(deps.dir);
    this.#note = found ?? (deps.ranBefore ? 'done' : 'pending');
    if (found === null) this.#write();
  }

  /** What the note says now. */
  get note(): LoginNote {
    return this.#note;
  }

  /** A face said how Start at Login stands: on the first run, it is turned
   *  on if it is off. */
  reported(): void {
    if (this.#note !== 'pending') return;
    const state = this.#deps.state();
    if (state === null) return;
    if (state === 'off') {
      this.#deps.turnOn();
      this.#deps.log('First run: turned Start at Login on.');
    }
    this.#note = 'done';
    this.#write();
  }

  #write() {
    try {
      writeLoginNote(this.#deps.dir, this.#note);
    } catch (error) {
      // Kept in memory for this run; the next start decides again.
      this.#deps.log(
        `The Start at Login note couldn't be kept: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
