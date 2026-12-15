// SPDX-License-Identifier: GPL-3.0-or-later
// The processes of the app's own that the core's engines start the first
// time they are needed: the PDF and image workers, the Mac helper, and the
// hidden windows pages are printed to PDF in. Only
// src/electron/ may load Electron, so the core's composition gives what they
// need here, from the `electron` it is given; until it does (in tests, or
// under plain Node) there are none, and each engine says it only runs in the
// app, or, for the helper, that this Mac can't do it.
import type { CoreFork } from './electron/types';
import type { PrinterDeps } from './pdf/print';

export interface AppProcesses {
  /** Starts a worker from the core's own files, with the binary that runs
   *  the core (./electron/fork.ts). */
  fork: CoreFork;
  /** Calls `stop` when the core shuts down, to end what was started. */
  onShutdown(stop: () => void): void;
  /** Where the Mac helper's program is. */
  helper: string;
  /** Hidden windows to print pages to PDF in, and the paper to use; none
   *  where the core has no windows of Electron's (pdf/print.ts). */
  print?: PrinterDeps;
}

let given: AppProcesses | null = null;

/** Gives the core's engines the app's processes; null takes them away. */
export function setAppProcesses(next: AppProcesses | null): void {
  given = next;
}

/** The app's processes, or null where the core runs outside the app. */
export const appProcesses = (): AppProcesses | null => given;
