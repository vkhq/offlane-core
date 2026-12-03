// The commands for the Mac itself. Each is a fixed program with fixed
// arguments, or a constant script. No Electron import: what runs things is
// passed in, so unit tests do all of it without doing any of it.
import { execFile, spawn } from 'node:child_process';

import { Confirm } from '../../../../shared/launcher/confirm';
import type { SystemCommandId } from '../../../../shared/launcher/systemCommands';
import type { RunDone } from '../../../../shared/launcher/types';
import {
  runAppleScript,
  runOsascript,
  type RunScript,
  type ScriptResult,
} from '../applescript';

/** Runs a program, with no shell; its output. */
export type RunProgram = (
  file: string,
  args: readonly string[],
  input?: string,
) => Promise<string>;

export interface SystemDeps {
  hidePanel: () => Promise<void>;
  /** Quits Offlane, as ⌥⌘Q does. */
  quit: () => void;
  program?: RunProgram;
  script?: RunScript;
  /** Runs a script that goes on after Offlane has quit. */
  scriptApart?: (script: string) => void;
  confirm?: Confirm;
}

/** As long as the person may take over macOS's question, the first time. */
const ASK_TIMEOUT_MS = 60_000;

/** A sixteenth, as the volume keys go. */
const VOLUME_STEP = `set now to output volume of (get volume settings)
if now is missing value then return "fixed"
set volume output volume (now + (STEP))
return output volume of (get volume settings) as text`;

const SCRIPTS = {
  trashCount: 'tell application "Finder" to return count of items of trash',
  emptyTrash: `with timeout of 600 seconds
  tell application "Finder" to empty trash
end timeout`,
  volumeUp: VOLUME_STEP.replace('STEP', '6.25'),
  volumeDown: VOLUME_STEP.replace('STEP', '-6.25'),
  mute: `set volume output muted not (output muted of (get volume settings))
return output muted of (get volume settings) as text`,
  darkMode: `tell application "System Events" to tell appearance preferences
  set dark mode to not dark mode
end tell`,
  // Whether macOS lets Offlane ask: it does nothing.
  mayAsk:
    'tell application "System Events" to return dark mode of appearance preferences',
} as const;

/** Those that end the session, a moment after Offlane has begun to quit. */
const ENDINGS = {
  'command:system-restart': {
    again: 'restart',
    script: 'delay 1\ntell application "System Events" to restart',
  },
  'command:system-shut-down': {
    again: 'shut down',
    script: 'delay 1\ntell application "System Events" to shut down',
  },
  'command:system-log-out': {
    again: 'log out',
    script: 'delay 1\ntell application "System Events" to log out',
  },
} as const;

/** Every script here, for the tests to compile. */
export const ALL_SCRIPTS: readonly string[] = [
  ...Object.values(SCRIPTS),
  ...Object.values(ENDINGS).map(({ script }) => script),
];

const note = (toast: string): RunDone => ({ kind: 'done', hide: false, toast });

export class SystemCommands {
  private readonly program: RunProgram;
  private readonly script: RunScript;
  private readonly scriptApart: (script: string) => void;
  private readonly confirm: Confirm;
  /** Which app macOS wouldn't let Offlane control, this show. */
  private refusedApp: string | null = null;

  constructor(private readonly deps: SystemDeps) {
    this.program = deps.program ?? runProgram;
    this.script = deps.script ?? runOsascript;
    this.scriptApart = deps.scriptApart ?? runApart;
    this.confirm = deps.confirm ?? new Confirm();
  }

  /** Whether macOS has refused something since the panel last hid. */
  refused(): boolean {
    return this.refusedApp !== null;
  }

  /** The panel has hidden. */
  clear(): void {
    this.refusedApp = null;
  }

  async run(id: SystemCommandId): Promise<RunDone> {
    switch (id) {
      case 'command:system-sleep':
        return this.away('/usr/bin/pmset', ['sleepnow']);
      case 'command:system-lock':
        return this.away('/usr/bin/pmset', ['displaysleepnow']);
      case 'command:system-empty-trash':
        return this.emptyTrash();
      case 'command:system-eject':
        return this.eject();
      case 'command:system-volume-up':
        return this.volume(SCRIPTS.volumeUp);
      case 'command:system-volume-down':
        return this.volume(SCRIPTS.volumeDown);
      case 'command:system-mute': {
        const muted = await this.ask(SCRIPTS.mute, 'sound');
        return typeof muted === 'string'
          ? note(muted === 'true' ? 'Muted' : 'Unmuted')
          : muted;
      }
      case 'command:system-dark-mode': {
        const done = await this.ask(SCRIPTS.darkMode, 'System Events');
        if (typeof done !== 'string') return done;
        return this.hidden();
      }
      case 'command:system-hidden-files':
        return this.hiddenFiles();
      case 'command:system-restart':
      case 'command:system-shut-down':
      case 'command:system-log-out':
        return this.end(id);
      default: {
        const unhandled: never = id;
        throw new Error(`Unhandled command ${String(unhandled)}`);
      }
    }
  }

  private async hidden(): Promise<RunDone> {
    await this.deps.hidePanel();
    return { kind: 'done', hide: true };
  }

  /** Runs a program once the panel is out of the way. */
  private async away(file: string, args: string[]): Promise<RunDone> {
    const done = await this.hidden();
    await this.program(file, args);
    return done;
  }

  /** A script's output; or, if macOS refused it, what to say. */
  private async ask(script: string, app: string): Promise<string | RunDone> {
    const result: ScriptResult = await runAppleScript(
      script,
      ASK_TIMEOUT_MS,
      this.script,
    );
    if (result.kind === 'ok') return result.output;
    if (result.kind === 'failed') {
      console.error(`[launcher] ${app}: ${result.message}`);
      throw new Error(`${app} didn’t answer`);
    }
    this.refusedApp = app;
    return {
      kind: 'done',
      hide: false,
      refused: `Allow Offlane to control ${app}`,
    };
  }

  /** Asks for a second ↵, saying what it will do. */
  private again(id: string, what: string): RunDone {
    this.confirm.note(id);
    return {
      kind: 'done',
      hide: false,
      confirm: true,
      toast: `Press ↵ again to ${what}`,
    };
  }

  private async emptyTrash(): Promise<RunDone> {
    const id = 'command:system-empty-trash';
    if (!this.confirm.again(id)) {
      const answer = await this.ask(SCRIPTS.trashCount, 'Finder');
      if (typeof answer !== 'string') return answer;
      const count = Number(answer);
      if (count === 0) return note('The Trash is empty');
      // Only once it has been seen how many: not while they were counted.
      return this.again(
        id,
        `delete ${count === 1 ? '1 item' : `${count} items`} for good`,
      );
    }
    // Finder may take minutes, and shows its own progress.
    const done = await this.hidden();
    void runAppleScript(SCRIPTS.emptyTrash, 610_000, this.script).then(
      (result) => {
        if (result.kind !== 'ok') {
          console.error('[launcher] Empty Trash failed:', result);
        }
      },
    );
    return done;
  }

  private async volume(script: string): Promise<RunDone> {
    const now = await this.ask(script, 'sound');
    if (typeof now !== 'string') return now;
    return note(
      now === 'fixed'
        ? 'This output’s volume can’t be changed here'
        : `Volume ${now}%`,
    );
  }

  private async hiddenFiles(): Promise<RunDone> {
    const key = ['com.apple.finder', 'AppleShowAllFiles'];
    // Unset, as it is at first, is an error.
    const now = await this.program('/usr/bin/defaults', ['read', ...key]).catch(
      () => '',
    );
    const shown = /^(?:1|true|yes)$/i.test(now.trim());
    const done = await this.hidden();
    await this.program('/usr/bin/defaults', [
      'write',
      ...key,
      '-bool',
      shown ? 'false' : 'true',
    ]);
    // Finder reads it as it starts, which it does again at once.
    await this.program('/usr/bin/killall', ['Finder']);
    return done;
  }

  private async eject(): Promise<RunDone> {
    const plist = await this.program('/usr/sbin/diskutil', [
      'list',
      '-plist',
      'external',
    ]);
    const json = await this.program(
      '/usr/bin/plutil',
      ['-convert', 'json', '-o', '-', '-'],
      plist,
    );
    const disks = ejectable(JSON.parse(json));
    if (disks.length === 0) return note('There are no disks to eject');
    const failed: string[] = [];
    // One at a time, as diskutil would rather.
    for (const { id, name } of disks) {
      try {
        await this.program('/usr/sbin/diskutil', ['eject', id]);
      } catch (error) {
        console.error(`[launcher] ejecting ${id} failed:`, error);
        failed.push(name);
      }
    }
    if (failed.length > 0) {
      return note(
        `${failed.join(', ')} couldn’t be ejected; something may be using it`,
      );
    }
    return note(
      disks.length === 1
        ? `Ejected ${disks[0].name}`
        : `Ejected ${disks.length} disks`,
    );
  }

  private async end(id: keyof typeof ENDINGS): Promise<RunDone> {
    const { again, script } = ENDINGS[id];
    if (!this.confirm.again(id)) return this.again(id, again);
    const may = await this.ask(SCRIPTS.mayAsk, 'System Events');
    if (typeof may !== 'string') return may;
    const done = await this.hidden();
    // Offlane first: it puts off its first quit to stop downloads, which
    // macOS takes for a refusal, and gives up.
    this.scriptApart(script);
    this.deps.quit();
    return done;
  }
}

/** A disk to eject: diskutil's id for it, and a name to call it. */
export interface Ejectable {
  id: string;
  name: string;
}

const wholeOf = (id: string) => /^disk\d+/.exec(id)?.[0];

/**
 * The disks to eject, of `diskutil list -plist external`: those with a volume
 * the person can see, in /Volumes. Others are in use behind the scenes (an
 * iOS simulator's system is an external disk image) and so left alone. An
 * APFS container goes with the disk it is on.
 */
export function ejectable(list: unknown): Ejectable[] {
  const found = new Map<string, string>();
  for (const disk of listOf(list, 'AllDisksAndPartitions')) {
    const volumes = [
      disk,
      ...listOf(disk, 'Partitions'),
      ...listOf(disk, 'APFSVolumes'),
    ];
    const mounts = volumes.flatMap(({ MountPoint }) =>
      typeof MountPoint === 'string' ? [MountPoint] : [],
    );
    const seen = mounts.find((mount) => /^\/Volumes\/[^./]/.test(mount));
    // The system's own disk, if it started from an external one.
    if (!seen || mounts.some((mount) => /^\/(?:$|System\/)/.test(mount))) {
      continue;
    }
    const stores = listOf(disk, 'APFSPhysicalStores');
    for (const { DeviceIdentifier } of stores.length > 0 ? stores : [disk]) {
      const id =
        typeof DeviceIdentifier === 'string' ? wholeOf(DeviceIdentifier) : null;
      if (id && !found.has(id)) found.set(id, seen.slice('/Volumes/'.length));
    }
  }
  return [...found].map(([id, name]) => ({ id, name }));
}

function listOf(value: unknown, key: string): Record<string, unknown>[] {
  if (!value || typeof value !== 'object') return [];
  const list = (value as Record<string, unknown>)[key];
  return Array.isArray(list)
    ? list.filter((one) => one && typeof one === 'object')
    : [];
}

const runProgram: RunProgram = (file, args, input) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      file,
      [...args],
      { encoding: 'utf8', timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    // A program that goes before it has read it all is told of by its exit.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });

const runApart = (script: string) => {
  const child = spawn('/usr/bin/osascript', ['-e', script], {
    detached: true,
    stdio: 'ignore',
  });
  child.on('error', (error) =>
    console.error('[launcher] osascript failed:', error),
  );
  child.unref();
};
