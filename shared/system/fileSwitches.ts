// SPDX-License-Identifier: GPL-3.0-or-later
// Lock, Hide, Make Runnable: three switches on a file the person holds in
// the launcher. Locked and Hidden are its flags, read with `stat` and set
// with `chflags`; Runnable is its mode, which only a file has. Each is said
// as it is now, and turned the other way. The path is a full one, passed
// as an argument of its own. No Electron, Node or React imports.

export const STAT_FILE = '/usr/bin/stat';
export const CHFLAGS_FILE = '/usr/bin/chflags';
export const FLAGS_LIMIT_MS = 5000;
export const FLAGS_MAX_BYTES = 4096;

export type FileSwitchId = 'lock' | 'hide' | 'run';

export interface FileSwitch {
  id: FileSwitchId;
  title: string;
  /** What a file with it on is, in a sentence: "hidden in Finder". */
  said: string;
  /** What it does, in plain words. */
  what: string;
  /** What turning it on and off are called: "lock", "unlock". */
  on: string;
  off: string;
  /** The flag that is it, for those that are flags. */
  flag?: 'uchg' | 'hidden';
}

export const FILE_SWITCHES: readonly FileSwitch[] = [
  {
    id: 'lock',
    title: 'Locked',
    said: 'locked',
    what: 'Nothing can change, rename or delete it until it is unlocked',
    on: 'lock',
    off: 'unlock',
    flag: 'uchg',
  },
  {
    id: 'hide',
    title: 'Hidden in Finder',
    said: 'hidden in Finder',
    what: 'Finder doesn’t show it, unless hidden files are shown',
    on: 'hide',
    off: 'show',
    flag: 'hidden',
  },
  {
    id: 'run',
    title: 'Runnable',
    said: 'runnable',
    what: 'It can be run as a program or a script',
    on: 'make runnable',
    off: 'make not runnable',
  },
];

/** stat's arguments: a file's flags, by name. */
export function flagsArgs(path: string): string[] {
  if (!path.startsWith('/')) throw new Error('Only a full path is read');
  return ['-f', '%Sf', '--', path];
}

/** The flags in what stat printed: names with commas between, or "-"
 *  for none. */
export function readFlags(text: string): string[] {
  const said = text.trim();
  if (said === '' || said === '-') return [];
  return said
    .split(',')
    .map((one) => one.trim())
    .filter(Boolean);
}

/** chflags's arguments, to turn a flag on or off. */
export function chflagsArgs(
  flag: 'uchg' | 'hidden',
  on: boolean,
  path: string,
): string[] {
  if (!path.startsWith('/')) throw new Error('Only a full path is changed');
  // No "--": macOS's chflags reads it as a file's name. A full path never
  // starts with "-".
  return [on ? flag : `no${flag}`, path];
}

/** The terminal command a switch stands for, as the footer shows it. */
export function switchCommand(one: FileSwitch, on: boolean): string {
  return one.flag
    ? `chflags ${on ? one.flag : `no${one.flag}`}`
    : `chmod ${on ? '+x' : '-x'}`;
}

/** What a file is now, for its switches. */
export interface FileState {
  flags: readonly string[];
  /** Its mode's permission bits. */
  mode: number;
  /** Only a file can be made runnable. */
  file: boolean;
}

/** Whether a switch is on. */
export function isOn(one: FileSwitch, state: FileState): boolean {
  if (one.flag) return state.flags.includes(one.flag);
  return (state.mode & 0o111) !== 0;
}

/** Whether a switch is offered: Runnable only for a file. */
export const offered = (one: FileSwitch, state: FileState): boolean =>
  one.id !== 'run' || state.file;

/** A mode made runnable, for each who may read it, or made not runnable
 *  for anyone. */
export function runnableMode(mode: number, on: boolean): number {
  const bits = mode & 0o7777;
  return on ? bits | ((bits & 0o444) >> 2) : bits & ~0o111;
}
