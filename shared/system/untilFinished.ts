// SPDX-License-Identifier: GPL-3.0-or-later
// What the Mac can be kept awake until: the commands running in the
// person's terminals, newest first, and the apps that are open. A command
// is a process a shell started (`npm run build`, a long copy), by its
// program's or script's name and the folder it runs in: never by its
// arguments. Pure: the processes and apps are passed in, so it is tested on
// fixed lists.
import { type ProcessInfo, startedAt } from './processes';

/** A terminal's shell. */
const SHELLS = /^(zsh|bash|sh|fish|dash|tcsh|csh|ksh|nu)$/;

/** What holds a terminal's work without being a command of its own. */
const HOLDERS = /^(login|tmux|screen|ssh|sshd|su|sudo|caffeinate)$/;

/** The most commands offered. */
export const MAX_COMMANDS = 20;

/**
 * The commands running in the person's terminals, newest first: each of
 * their processes in a terminal's window that a shell started (an app may
 * start shells of its own, out of sight), that isn't a shell itself, an app,
 * one of macOS's, one of Offlane's, or what holds a terminal (tmux, ssh).
 * What a command starts in turn isn't listed apart: it ends with it.
 */
export function terminalCommands(
  all: readonly ProcessInfo[],
  uid: number,
): ProcessInfo[] {
  const byPid = new Map(all.map((one) => [one.pid, one]));
  return all
    .filter((one) => {
      if (!one.terminal || one.uid !== uid) return false;
      if (one.system || one.own || one.isApp) return false;
      if (SHELLS.test(one.name) || HOLDERS.test(one.name)) return false;
      const parent = byPid.get(one.ppid);
      return parent !== undefined && SHELLS.test(parent.name);
    })
    .map((one) => ({ one, at: startedAt(one.started) ?? 0 }))
    .sort((a, b) => b.at - a.at || b.one.pid - a.one.pid)
    .slice(0, MAX_COMMANDS)
    .map(({ one }) => one);
}

/** An app that is open, as the native part lists it. */
export interface OpenAppShown {
  pid: number;
  bundleId: string;
  /** Its .app bundle; empty where macOS doesn't say. */
  path: string;
}

/** The open apps that can be waited for, by name, each once: not
 *  Offlane's own, and not one macOS doesn't say where it is. */
export function openApps(
  apps: readonly OpenAppShown[],
  ownBundleId: string,
): { pid: number; name: string }[] {
  const seen = new Set<number>();
  return apps
    .filter((app) => app.bundleId !== ownBundleId && app.path.endsWith('.app'))
    .map((app) => ({
      pid: app.pid,
      name: (app.path.split('/').at(-1) ?? '').slice(0, -4),
    }))
    .filter((app) => {
      if (app.name === '' || seen.has(app.pid)) return false;
      seen.add(app.pid);
      return true;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
