// The commands for the Mac itself. Each is a fixed program with fixed
// arguments, or a constant script; where one needs something the Mac said
// (a Wi-Fi port, an app's bundle id), that is checked and handed on as an
// argument, never put into a script. No Electron import: what runs things
// is passed in, so unit tests do all of it without doing any of it.
import { execFile, spawn } from 'node:child_process';

import {
  type ExcludedApp,
  readExcluded,
} from '../../../shared/launcher/clipboard';
import { formatWall, wallTime } from '../../../shared/launcher/clock';
import { Confirm } from '../../../shared/launcher/confirm';
import type { AppWindow } from '../../../shared/launcher/effects';
import type { SystemCommandId } from '../../../shared/launcher/systemCommands';
import {
  appsToQuit,
  AWAKE_TIMES,
  awakeLine,
  type AwakeState,
  DND_HELP,
  DND_SHORTCUTS,
  hasShortcut,
  type OpenApp,
  openApps,
  readsOn,
  wifiDevice,
  wifiIsOn,
} from '../../../shared/launcher/systemState';
import type { Job } from '../../../shared/launcher/timers';
import type { RunDone, RunResult } from '../../../shared/launcher/types';
import type { FormField, FormResult } from '../../../shared/launcher/views';
import {
  runAppleScript,
  runOsascript,
  type RunScript,
  type ScriptResult,
} from '../applescript';
import type { Scheduler } from '../scheduler';
import type { Views } from '../views';
import { AutoDark } from './autoDark';
import { type AwakeRequest, type Hold, StayAwake } from './awake';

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
  /** The panel's views: some commands ask something first, in a form. */
  views: Pick<Views, 'push' | 'pushForm'>;
  /** Where the wait for the next sunrise or sunset is kept. */
  scheduler: Pick<Scheduler, 'schedule' | 'cancel' | 'list'>;
  /** The apps Quit All Apps leaves open, as the person chose them. */
  kept?: {
    get: () => readonly ExcludedApp[];
    set: (apps: ExcludedApp[]) => void;
  };
  /** Offlane's own bundle id: it never quits itself with the rest. */
  ownBundleId?: string;
  /** Starts what keeps the Mac awake. */
  hold?: Hold;
  /** Whether the Mac is kept awake has changed: the menu bar says so. */
  changed?: () => void;
  locale?: () => string;
  /** The Mac's time zone, as it is now. */
  timeZone?: () => string;
  now?: () => number;
  /** Asks the screen to open one of the app's own windows. Without it,
   *  neither the Activity Board nor Disk Tidy is offered here. */
  openWindow?: (window: AppWindow) => void;
  /** Starts macOS's own test of the connection's speed, which says how it
   *  went in a notification; whether one was already under way. Without
   *  it, Speed Test isn't offered here. */
  testConnection?: () => 'started' | 'running';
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
  darkOn:
    'tell application "System Events" to tell appearance preferences to set dark mode to true',
  darkOff:
    'tell application "System Events" to tell appearance preferences to set dark mode to false',
  // Whether macOS lets Offlane ask: it does nothing.
  mayAsk:
    'tell application "System Events" to return dark mode of appearance preferences',
  // Every app with windows of its own: a line each, of its process id, its
  // bundle id and its name.
  openApps: `set found to ""
tell application "System Events"
  repeat with proc in (every process whose background only is false)
    set appId to bundle identifier of proc
    if appId is not missing value then
      set found to found & (unix id of proc) & tab & appId & tab & (name of proc) & linefeed
    end if
  end repeat
end tell
return found`,
  hideAll:
    'tell application "System Events" to set visible of (every process whose visible is true) to false',
  // The apps to quit are its arguments, by bundle id: nothing is put into
  // the script itself. Each is asked and not waited for, as one with
  // changes to save answers only once the person has.
  quitEach: `on run ids
  repeat with appId in ids
    try
      ignoring application responses
        tell application id (appId as text) to quit
      end ignoring
    end try
  end repeat
end run`,
} as const;

/** Mission Control's own program, which moves every window aside when it
 *  is given 1. */
const MISSION_CONTROL =
  '/System/Applications/Mission Control.app/Contents/MacOS/Mission Control';

/** Finder's setting for whether the desktop shows what is in its folder. */
const DESKTOP_ICONS = ['com.apple.finder', 'CreateDesktop'] as const;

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
  private readonly awake: StayAwake;
  private readonly autoDark: AutoDark;

  constructor(private readonly deps: SystemDeps) {
    this.program = deps.program ?? runProgram;
    this.script = deps.script ?? runOsascript;
    this.scriptApart = deps.scriptApart ?? runApart;
    this.confirm = deps.confirm ?? new Confirm();
    this.awake = new StayAwake({
      hold: deps.hold,
      changed: deps.changed,
      now: deps.now,
    });
    this.autoDark = new AutoDark({
      scheduler: deps.scheduler,
      timeZone: () => this.timeZone(),
      setDark: (dark) => this.setDark(dark),
      now: deps.now,
    });
  }

  /** A scheduled job has come due: true if it was one of these commands'. */
  due(job: Job): boolean {
    return this.autoDark.due(job);
  }

  /** What the menu bar's menu says while the Mac is kept awake; null
   *  while it isn't. */
  awakeLine(): string | null {
    const state = this.awakeState();
    return state && awakeLine(state);
  }

  /** Lets the Mac sleep again, as the core stops or everything is reset:
   *  nothing these commands started is left running. */
  stop(): void {
    this.awake.stop();
  }

  /** Whether macOS has refused something since the panel last hid. */
  refused(): boolean {
    return this.refusedApp !== null;
  }

  /** The panel has hidden. */
  clear(): void {
    this.refusedApp = null;
  }

  async run(id: SystemCommandId): Promise<RunResult> {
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
      case 'command:system-quit-all':
        return this.quitAll();
      case 'command:system-quit-all-keep':
        return this.keptForm();
      case 'command:system-hide-all': {
        // Asked first, while the panel can still say it was refused.
        const may = await this.ask(SCRIPTS.mayAsk, 'System Events');
        if (typeof may !== 'string') return may;
        const done = await this.hidden();
        await this.ask(SCRIPTS.hideAll, 'System Events');
        return done;
      }
      case 'command:system-show-desktop':
        return this.away(MISSION_CONTROL, ['1']);
      case 'command:system-screen-saver':
        return this.away('/usr/bin/open', ['-a', 'ScreenSaverEngine']);
      case 'command:system-sleep-displays':
        return this.away('/usr/bin/pmset', ['displaysleepnow']);
      case 'command:system-desktop-icons':
        return this.desktopIcons();
      case 'command:system-wifi':
        return this.wifi();
      case 'command:system-stay-awake':
        return this.stayAwake({});
      case 'command:system-stay-awake-15m':
      case 'command:system-stay-awake-1h':
      case 'command:system-stay-awake-3h':
        return this.stayAwake({ ms: AWAKE_TIMES[id] });
      case 'command:system-stay-awake-app':
        return this.awakeForm();
      case 'command:system-stay-awake-stop':
        return note(
          this.awake.stop()
            ? 'The Mac may sleep again'
            : 'The Mac isn’t being kept awake',
        );
      case 'command:system-dnd-on':
        return this.doNotDisturb('on');
      case 'command:system-dnd-off':
        return this.doNotDisturb('off');
      case 'command:system-auto-dark':
        return this.followSun();
      case 'command:system-activity-board':
        return this.openWindow('activity');
      case 'command:system-disk-tidy':
        return this.openWindow('tidy');
      case 'command:system-speed-test':
        return this.speedTest();
      default: {
        const unhandled: never = id;
        throw new Error(`Unhandled command ${String(unhandled)}`);
      }
    }
  }

  // ---- Asked for earlier: Sleep Later, as it comes due

  /** Puts the Mac to sleep now, with nothing asked. */
  async sleepNow(): Promise<void> {
    await this.program('/usr/bin/pmset', ['sleepnow']);
  }

  /** Shuts the Mac down now, with nothing asked: Offlane quits first, as
   *  Shut Down's own row does. */
  shutDownNow(): void {
    this.scriptApart(ENDINGS['command:system-shut-down'].script);
    this.deps.quit();
  }

  /** One of the app's own windows, once the panel is out of its way. */
  private async openWindow(window: AppWindow): Promise<RunDone> {
    const { openWindow } = this.deps;
    if (!openWindow) throw new Error('That isn’t offered');
    const done = await this.hidden();
    openWindow(window);
    return done;
  }

  /** The test takes a while, and its notification says how it went, so
   *  the panel only says it has begun. */
  private speedTest(): RunDone {
    const { testConnection } = this.deps;
    if (!testConnection) throw new Error('That isn’t offered');
    return testConnection() === 'running'
      ? note('A speed test is already running')
      : {
          ...note(
            'Testing the connection: a notification will say how it went',
          ),
          slow: true,
        };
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

  // ---- Apps

  /** The apps that are open; or, if macOS refused to say, what to say. */
  private async openApps(): Promise<OpenApp[] | RunDone> {
    const listed = await this.ask(SCRIPTS.openApps, 'System Events');
    return typeof listed === 'string' ? openApps(listed) : listed;
  }

  private own(): string {
    return this.deps.ownBundleId ?? '';
  }

  private async quitAll(): Promise<RunDone> {
    const id = 'command:system-quit-all';
    // Before they are counted: a second ↵ meanwhile isn't the second.
    const second = this.confirm.again(id);
    const open = await this.openApps();
    if (!Array.isArray(open)) return open;
    const kept = (this.deps.kept?.get() ?? []).map(({ bundleId }) => bundleId);
    const apps = appsToQuit(open, kept, this.own());
    if (apps.length === 0) return note('There are no apps to quit');
    if (!second) {
      return this.again(
        id,
        `quit ${apps.length === 1 ? apps[0].name : `${apps.length} apps`}`,
      );
    }
    const done = await this.hidden();
    await this.program('/usr/bin/osascript', [
      '-e',
      SCRIPTS.quitEach,
      ...apps.map(({ bundleId }) => bundleId),
    ]);
    return done;
  }

  /** A form of the apps there are to keep: those kept already, then those
   *  open now, each to tick. */
  private async keptForm(): Promise<RunResult> {
    const { kept } = this.deps;
    if (!kept) throw new Error('There is nowhere to keep them');
    const open = await this.openApps();
    if (!Array.isArray(open)) return open;
    const before = kept.get();
    const names = new Map<string, string>();
    for (const { bundleId, name } of before) names.set(bundleId, name);
    // Finder is always kept, and Offlane never quits itself.
    for (const { bundleId, name } of appsToQuit(open, [], this.own())) {
      if (!names.has(bundleId)) names.set(bundleId, name);
    }
    if (names.size === 0) return note('There are no apps open to choose from');
    const ticked = new Set(before.map(({ bundleId }) => bundleId));
    const fields = [...names].map(
      ([bundleId, name]): FormField => ({
        id: bundleId,
        kind: 'checkbox',
        label: name,
        value: ticked.has(bundleId),
      }),
    );
    fields[0].hint = 'Finder is always kept. Ticked apps are left open too.';
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: 'Apps Quit All Apps Keeps',
        submit: 'Save',
        fields,
      },
      (values): FormResult => {
        // Read as what is kept on disk is, so only apps are kept.
        const chosen =
          readExcluded(
            [...names]
              .filter(([bundleId]) => values[bundleId] === true)
              .map(([bundleId, name]) => ({ bundleId, name })),
          ) ?? [];
        kept.set(chosen);
        const count = chosen.length === 1 ? '1 app' : `${chosen.length} apps`;
        return {
          kind: 'done',
          hide: false,
          pop: true,
          toast:
            chosen.length === 0
              ? 'Quit All Apps keeps only Finder'
              : `Quit All Apps keeps Finder and ${count}`,
        };
      },
    );
  }

  // ---- Finder and the network

  private async desktopIcons(): Promise<RunDone> {
    const id = 'command:system-desktop-icons';
    const second = this.confirm.again(id);
    // Unset, as it is at first, is an error: the icons show.
    const now = await this.program('/usr/bin/defaults', [
      'read',
      ...DESKTOP_ICONS,
    ]).catch(() => '1');
    const shown = readsOn(now);
    if (!second) {
      return this.again(
        id,
        `${shown ? 'hide' : 'show'} desktop icons, which restarts Finder`,
      );
    }
    const done = await this.hidden();
    await this.program('/usr/bin/defaults', [
      'write',
      ...DESKTOP_ICONS,
      '-bool',
      shown ? 'false' : 'true',
    ]);
    // Finder reads it as it starts, which it does again at once.
    await this.program('/usr/bin/killall', ['Finder']);
    return done;
  }

  private async wifi(): Promise<RunDone> {
    const tool = '/usr/sbin/networksetup';
    try {
      const device = wifiDevice(
        await this.program(tool, ['-listallhardwareports']),
      );
      if (!device) return note('This Mac has no Wi-Fi');
      const on = wifiIsOn(
        await this.program(tool, ['-getairportpower', device]),
      );
      if (on === null) throw new Error('Neither on nor off');
      await this.program(tool, ['-setairportpower', device, on ? 'off' : 'on']);
      return note(on ? 'Wi-Fi is off' : 'Wi-Fi is on');
    } catch (error) {
      console.error('[launcher] Wi-Fi couldn’t be changed:', error);
      throw new Error('Wi-Fi couldn’t be changed', { cause: error });
    }
  }

  // ---- Stay Awake

  private timeZone(): string {
    return (
      this.deps.timeZone?.() ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    );
  }

  /** "15:42", as the Mac writes it. */
  private timeText(at: number): string {
    return formatWall(wallTime(at, this.timeZone()), this.deps.locale?.(), {
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  /** How the Mac is being kept awake, with the time it ends as the Mac
   *  writes it; null while it isn't. */
  awakeState(): AwakeState | null {
    const state = this.awake.state();
    return (
      state && {
        app: state.app,
        until: state.until === null ? null : this.timeText(state.until),
      }
    );
  }

  /** Keeps the Mac awake as asked, in place of how it was being kept, and
   *  says so. */
  stayAwake(request: AwakeRequest): RunDone {
    this.awake.start(request);
    const { until, app } = this.awakeState() ?? { until: null, app: null };
    if (app) return note(`The Mac stays awake while ${app} runs`);
    const awake = until
      ? `The Mac stays awake until ${until}`
      : 'The Mac stays awake until you stop it';
    return note(
      request.screenOff ? `${awake}, but the screen may turn off` : awake,
    );
  }

  /** Asks which app, of those open. */
  private async awakeForm(): Promise<RunResult> {
    const others = (apps: OpenApp[]) =>
      apps.filter(({ bundleId }) => bundleId !== this.own());
    const open = await this.openApps();
    if (!Array.isArray(open)) return open;
    const apps = others(open);
    if (apps.length === 0) return note('There are no apps open');
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: 'Stay Awake While an App Runs',
        submit: 'Stay Awake',
        untitled: true,
        fields: [
          {
            id: 'app',
            kind: 'dropdown',
            label: 'App',
            value: String(apps[0].pid),
            options: apps.map(({ pid, name }) => ({
              value: String(pid),
              label: name,
            })),
            hint: 'The Mac may sleep again once this app quits.',
          },
        ],
      },
      async (values): Promise<FormResult> => {
        // Asked again: only an app that is open now is waited for.
        const now = await this.openApps();
        if (!Array.isArray(now)) return now;
        const app = others(now).find(({ pid }) => String(pid) === values.app);
        if (!app)
          return { kind: 'errors', errors: { app: 'That app has quit' } };
        return { ...this.stayAwake({ app }), pop: true };
      },
    );
  }

  // ---- Do Not Disturb

  private async doNotDisturb(
    to: keyof typeof DND_SHORTCUTS,
  ): Promise<RunResult> {
    const tool = '/usr/bin/shortcuts';
    const name = DND_SHORTCUTS[to];
    let list: string;
    try {
      list = await this.program(tool, ['list']);
    } catch (error) {
      console.error('[launcher] Shortcuts couldn’t be listed:', error);
      throw new Error('Shortcuts didn’t answer', { cause: error });
    }
    // Not added yet: how to, in place of doing nothing.
    if (!hasShortcut(list, name)) {
      return this.deps.views.push({
        type: 'detail',
        title: 'Do Not Disturb',
        markdown: DND_HELP,
      });
    }
    try {
      await this.program(tool, ['run', name]);
    } catch (error) {
      console.error('[launcher] A shortcut failed:', error);
      throw new Error(`The shortcut “${name}” didn’t run`, { cause: error });
    }
    return note(to === 'on' ? 'Do Not Disturb is on' : 'Do Not Disturb is off');
  }

  // ---- Dark mode at sunset

  private async setDark(dark: boolean): Promise<'ok' | 'refused'> {
    const result = await runAppleScript(
      dark ? SCRIPTS.darkOn : SCRIPTS.darkOff,
      ASK_TIMEOUT_MS,
      this.script,
    );
    if (result.kind === 'failed') {
      console.error(`[launcher] System Events: ${result.message}`);
      throw new Error('System Events didn’t answer');
    }
    return result.kind === 'ok' ? 'ok' : 'refused';
  }

  private async followSun(): Promise<RunDone> {
    if (this.autoDark.isOn()) {
      this.autoDark.turnOff();
      return note('Dark mode no longer follows the sun');
    }
    const on = await this.autoDark.turnOn();
    if (on === 'nowhere') {
      return {
        ...note('This Mac’s time zone doesn’t say where the sun rises'),
        slow: true,
      };
    }
    if (on === 'refused') {
      this.refusedApp = 'System Events';
      return {
        kind: 'done',
        hide: false,
        refused: 'Allow Offlane to control System Events',
      };
    }
    if (on.next === null) return note('Dark mode follows the sun');
    return note(
      `Dark mode follows the sun: ${on.dark ? 'light' : 'dark'} from ${this.timeText(on.next)}`,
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
