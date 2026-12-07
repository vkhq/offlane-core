// SPDX-License-Identifier: GPL-3.0-or-later
// Has macOS open something for the person: a file shown in Finder, or a
// link in the app that takes it. Run by itself, never through a shell, so
// nothing in a link or a name is read as a command. No Electron import.
import { execFile } from 'node:child_process';

/** How long macOS may take before the call gives up. */
const OPEN_MS = 15_000;

/**
 * Runs `/usr/bin/open` with `args`; rejects if it failed. What is opened
 * must be an absolute path or a link with its scheme, so that it can't be
 * read as an option: anything else is refused before `open` is run.
 */
export function macOpen(args: readonly string[]): Promise<void> {
  const target = args.at(-1) ?? '';
  if (!/^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(target)) {
    return Promise.reject(new Error('macOS couldn’t open it.'));
  }
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/open', [...args], { timeout: OPEN_MS }, (error) => {
      if (error) reject(new Error('macOS couldn’t open it.'));
      else resolve();
    });
  });
}
