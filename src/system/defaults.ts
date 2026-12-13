// SPDX-License-Identifier: GPL-3.0-or-later
// Reads and writes the person's own settings with macOS's `defaults`, for
// Hidden Switches. It is started by its full path, with its arguments as
// they are and no shell, in the C locale, with a time limit and a limit on
// what it prints. Its home folder is passed on, as that is where the
// person's settings are. Which keys, and what is written to them, come only
// from the fixed table in shared/system/switches.ts; nothing is logged of
// what a key holds.
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';

import {
  DEFAULTS_FILE,
  type HiddenSwitch,
  type ReadValue,
  readSwitchValue,
} from '../../shared/system/switches';
import type { ProgramOutput } from './processes';

/** How long `defaults` may take, and the most it may print. */
const DEFAULTS_LIMIT_MS = 5000;
const DEFAULTS_MAX_BYTES = 256 * 1024;

/** Runs `defaults` with these arguments to its end. It rejects where it
 *  couldn't be started, took too long or printed too much. */
export function runDefaults(args: readonly string[]): Promise<ProgramOutput> {
  return new Promise((resolve, reject) => {
    execFile(
      DEFAULTS_FILE,
      [...args],
      {
        shell: false,
        env: {
          LC_ALL: 'C',
          LANG: 'C',
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          HOME: homedir(),
        },
        timeout: DEFAULTS_LIMIT_MS,
        maxBuffer: DEFAULTS_MAX_BYTES,
      },
      (error, stdout) => {
        if (!error) {
          resolve({ stdout: String(stdout), code: 0 });
          return;
        }
        const { code, killed } = error as { code?: unknown; killed?: boolean };
        // An exit status is an answer: 1 is "not set".
        if (typeof code === 'number' && !killed) {
          resolve({ stdout: String(stdout), code });
          return;
        }
        reject(new Error('defaults didn’t finish'));
      },
    );
  });
}

/** What a switch's key holds now. */
export async function readDefault(one: HiddenSwitch): Promise<ReadValue> {
  const type = await runDefaults(['read-type', one.domain, one.key]);
  const read =
    type.code === 0 ? await runDefaults(['read', one.domain, one.key]) : null;
  return readSwitchValue(type, read);
}
