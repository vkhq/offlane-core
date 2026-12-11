// SPDX-License-Identifier: GPL-3.0-or-later
// Starts the file index's process as a Node child, for tests on any machine:
// the real entry (src/launcher/fileIndex/process.ts), or the stand-in beside
// this file, through tsx. What it gives looks as Electron's UtilityProcess
// does to the core, so the core's own code starts and stops it unchanged.
import { type ChildProcess, fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';

const root = path.resolve(__dirname, '..', '..');

/** The real entry of the index's process. */
export const REAL_ENTRY = path.join(
  root,
  'src',
  'launcher',
  'fileIndex',
  'process.ts',
);
/** The stand-in, with the disk's free space and its watch faked. */
export const STAND_IN = path.join(__dirname, 'fileIndexChild.ts');

/** A Node child, shaped as a UtilityProcess. */
export interface IndexChild extends EventEmitter {
  readonly pid: number | undefined;
  readonly child: ChildProcess;
  readonly stdout: ChildProcess['stdout'];
  readonly stderr: ChildProcess['stderr'];
  postMessage(message: unknown): void;
  kill(): boolean;
}

/** Starts `entry` as a Node child, with `env` added to this process's. */
export function startIndexChild(
  entry: string,
  env: Record<string, string> = {},
): IndexChild {
  const child = fork(entry, [], {
    cwd: root,
    execArgv: ['--import', 'tsx'],
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const events = new EventEmitter();
  child.on('message', (message) => events.emit('message', message));
  child.on('spawn', () => events.emit('spawn'));
  child.on('exit', (code) => events.emit('exit', code ?? 1));
  // Its words are no part of the test; they are read so it never waits.
  child.stdout?.resume();
  child.stderr?.resume();
  return Object.assign(events, {
    get pid() {
      return child.pid;
    },
    child,
    stdout: child.stdout,
    stderr: child.stderr,
    postMessage: (message: unknown) => {
      if (child.connected) child.send(message as object);
    },
    kill: () => child.kill(),
  });
}
