// SPDX-License-Identifier: GPL-3.0-or-later
// Back Up Now: whether Time Machine is backing up, how far it has got and
// where to, as `tmutil status` and `tmutil destinationinfo` print it, and
// what starting or stopping a backup is asked with. Pure: what was printed
// is passed in, so every rule is tested from fixed texts. No Electron,
// Node or React imports.
import { writeDuration } from '../launcher/travel';

/** The program, and how it is asked. */
export const TMUTIL_FILE = '/usr/bin/tmutil';
export const TM_STATUS_ARGS: readonly string[] = ['status'];
export const TM_DESTINATIONS_ARGS: readonly string[] = ['destinationinfo'];
export const TM_START_ARGS: readonly string[] = ['startbackup'];
export const TM_STOP_ARGS: readonly string[] = ['stopbackup'];

/** How long `tmutil` may take, and the most it may print. */
export const TM_LIMIT_MS = 15_000;
export const TM_MAX_BYTES = 256 * 1024;

/** How often a backup under way is read again while its view shows. */
export const TM_POLL_MS = 2000;

/** The System Settings pane Time Machine is set up in. */
export const TM_SETTING =
  'x-apple.systempreferences:com.apple.Time-Machine-Settings.extension';

/** A backup, as `tmutil status` says it is now. */
export interface BackupStatus {
  running: boolean;
  /** Being stopped. */
  stopping: boolean;
  /** What it is doing, as macOS names it: "Copying". */
  phase: string | null;
  /** How far it has got, from 0 to 1; null before it knows. */
  share: number | null;
  /** About how long is left, in seconds. */
  left: number | null;
}

/** A value of `tmutil status`'s, by its key, wherever it is: quotes
 *  around it are dropped. */
function valueOf(text: string, key: string): string | null {
  const found = new RegExp(
    `(?:^|\\s|")${key}"?\\s*=\\s*"?([^";\\n]*)"?;`,
    'm',
  ).exec(text);
  return found ? found[1].trim() : null;
}

const numberOf = (text: string, key: string): number | null => {
  const value = valueOf(text, key);
  if (value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

/**
 * What `tmutil status` printed: a property list in the old text form, such
 * as `Running = 1;`, `BackupPhase = Copying;` and `Percent = "0.42";`,
 * which may sit in a `Progress` dictionary of its own. Null where it holds
 * no `Running` at all.
 */
export function readBackupStatus(text: string): BackupStatus | null {
  const running = numberOf(text, 'Running');
  if (running === null) return null;
  const percent = numberOf(text, 'Percent');
  const left = numberOf(text, 'TimeRemaining');
  const phase = valueOf(text, 'BackupPhase');
  return {
    running: running === 1,
    stopping: numberOf(text, 'Stopping') === 1,
    phase: phase && /^[A-Za-z]+$/.test(phase) ? phase : null,
    share: percent !== null && percent >= 0 && percent <= 1 ? percent : null,
    left: left !== null && left > 0 ? Math.round(left) : null,
  };
}

/** The backup disks, by name, as `tmutil destinationinfo` lists them: a
 *  `Name : …` line for each. None where none is set up. */
export function readDestinations(text: string): string[] {
  const names: string[] = [];
  for (const line of text.split('\n')) {
    const found = /^Name\s*:\s*(.+)$/.exec(line.trim());
    if (found && !names.includes(found[1].trim())) names.push(found[1].trim());
  }
  return names;
}

/** What each phase is said as. */
const PHASES: Record<string, string> = {
  Starting: 'Starting',
  MountingBackupVol: 'Starting',
  MountingDiskImage: 'Starting',
  PreparingSourceVolumes: 'Preparing',
  FindingChanges: 'Looking for changes',
  FindingBackupVol: 'Finding the backup disk',
  Copying: 'Copying',
  ThinningPreBackup: 'Making room',
  ThinningPostBackup: 'Tidying old backups',
  Finishing: 'Finishing',
  HealthCheckFsck: 'Checking the backup',
  HealthCheckCopyHFSMeta: 'Checking the backup',
};

/** What the backup's row is titled. */
export function backupTitle(status: BackupStatus | null): string {
  if (status === null) return 'Time Machine';
  if (!status.running) return 'Not Backing Up';
  if (status.stopping) return 'Stopping the Backup…';
  const phase =
    status.phase === null
      ? 'Backing up'
      : (PHASES[status.phase] ?? 'Backing up');
  return status.share === null
    ? `${phase}…`
    : `${phase}: ${Math.floor(status.share * 100)}%`;
}

/** What it says under its title: how long is left, and to where. */
export function backupText(
  status: BackupStatus | null,
  destinations: readonly string[],
): string {
  if (destinations.length === 0) return 'No backup disk is set up';
  const to = `To ${destinations.join(', ')}`;
  if (status === null) return `${to} · Its progress couldn’t be read`;
  if (!status.running) return to;
  return status.left === null
    ? to
    : `About ${writeDuration(status.left)} left · ${to}`;
}

/** What ↵ does now: start a backup, or stop the one under way; nothing
 *  without a disk to back up to, or while one is stopping. */
export function backupMove(
  status: BackupStatus | null,
  destinations: readonly string[],
): 'start' | 'stop' | null {
  if (destinations.length === 0) return null;
  if (status?.running) return status.stopping ? null : 'stop';
  return 'start';
}
