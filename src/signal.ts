// SPDX-License-Identifier: GPL-3.0-or-later
// Signalling a program the core started, safely. Node answers
// `child.kill()` on a program that never started (its spawn failed: not
// found, not executable) by sending the signal to process 0, which is this
// process's own group, so asking a helper that failed to start to stop
// would stop the core and whoever started it. Only a program that did start
// and hasn't ended is signalled.
//
// No Electron import.
import type { ChildProcess } from 'node:child_process';

/** Whether `child` started and is still running. */
export function running(child: ChildProcess): boolean {
  return (
    child.pid !== undefined &&
    child.pid > 0 &&
    child.exitCode === null &&
    child.signalCode === null
  );
}

/** Sends `signal` to `child` if it started and is still running. */
export function stopChild(
  child: ChildProcess,
  signal: NodeJS.Signals = 'SIGTERM',
): boolean {
  return running(child) ? child.kill(signal) : false;
}
