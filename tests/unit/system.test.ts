import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { runAppleScript } from '../../src/launcher/applescript';
import { AUTO_DARK_JOB } from '../../src/launcher/features/autoDark';
import { holdWith, StayAwake } from '../../src/launcher/features/awake';
import {
  ALL_SCRIPTS,
  ejectable,
  SystemCommands,
} from '../../src/launcher/features/system';
import { Scheduler } from '../../src/launcher/scheduler';
import { Views } from '../../src/launcher/views';
import type { ExcludedApp } from '../../shared/launcher/clipboard';
import { describeActions } from '../../shared/launcher/commands';
import { Confirm } from '../../shared/launcher/confirm';
import {
  SYSTEM_COMMANDS,
  type SystemCommandId,
} from '../../shared/launcher/systemCommands';
import { DND_SHORTCUTS } from '../../shared/launcher/systemState';
import type { Job } from '../../shared/launcher/timers';
import type { RunDone } from '../../shared/launcher/types';

const REFUSED = 'execution error: Not authorized to send Apple events. (-1743)';

/** Noon at Greenwich on the shortest day of 2026. */
const NOON = Date.parse('2026-12-21T12:00:00Z');

/** The commands, with everything they would do noted instead. */
function setup(
  answers: {
    script?: (script: string) => string | { failure: string };
    program?: (call: string) => string;
    zone?: string;
    kept?: ExcludedApp[];
    /** Whether a speed test is under way as one is asked for. */
    testing?: boolean;
  } = {},
) {
  const done: string[] = [];
  let now = NOON;
  let jobs: Job[] = [];
  let kept: ExcludedApp[] = answers.kept ?? [];
  let changes = 0;
  /** What ends each thing keeping the Mac awake, as the program would. */
  const ends: (() => void)[] = [];
  // Never armed: nothing here waits for a time to come.
  const scheduler = new Scheduler({
    load: () => jobs,
    save: (next) => void (jobs = next),
    run: () => {},
  });
  const views = new Views(() => {});
  const raw = new SystemCommands({
    hidePanel: async () => void done.push('hide'),
    quit: () => void done.push('quit'),
    confirm: new Confirm(() => now),
    scriptApart: (script) => void done.push(`apart: ${script}`),
    program: async (file, args) => {
      const call = [path.basename(file), ...args].join(' ');
      done.push(call);
      return answers.program?.(call) ?? '';
    },
    script: async (script) => {
      const answer = answers.script?.(script) ?? '';
      if (!/count of items|every process whose background/.test(script)) {
        done.push(`script: ${script}`);
      }
      return typeof answer === 'string'
        ? { stdout: `${answer}\n`, failure: null }
        : { stdout: '', failure: answer.failure };
    },
    views,
    scheduler,
    kept: { get: () => kept, set: (apps) => void (kept = apps) },
    ownBundleId: 'app.offlane.desktop',
    hold: (args, ended) => {
      done.push(`caffeinate ${args.join(' ')}`);
      ends.push(ended);
      return () => void done.push(`stopped ${args.join(' ')}`);
    },
    changed: () => void (changes += 1),
    locale: () => 'en-GB',
    timeZone: () => answers.zone ?? 'Europe/London',
    now: () => now,
    openWindow: (window) => void done.push(`window ${window}`),
    testConnection: () => {
      done.push('networkQuality');
      return answers.testing ? 'running' : 'started';
    },
  });
  /** A command that answers at once, and with no view. */
  const run = async (id: SystemCommandId): Promise<RunDone> => {
    const result = await raw.run(id);
    assert.equal(result.kind, 'done', id);
    return result as RunDone;
  };
  const system = {
    run,
    refused: () => raw.refused(),
    clear: () => raw.clear(),
  };
  return {
    system,
    raw,
    views,
    done,
    ends,
    jobs: () => jobs,
    kept: () => kept,
    changes: () => changes,
    wait: (ms: number) => void (now += ms),
  };
}

describe('scripts', () => {
  test('an answer, a refusal, and any other failure are told apart', async () => {
    const run = (failure: string | null) =>
      runAppleScript('x', 1, async () => ({ stdout: ' 5\n', failure }));
    assert.deepEqual(await run(null), { kind: 'ok', output: '5' });
    assert.deepEqual(await run(REFUSED), { kind: 'refused' });
    assert.deepEqual(await run('no such thing (-1728)\n'), {
      kind: 'failed',
      message: 'no such thing (-1728)',
    });
  });

  test('every one compiles', { skip: process.platform !== 'darwin' }, () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'scripts-'));
    try {
      for (const script of ALL_SCRIPTS) {
        // Compiled, never run.
        execFileSync('/usr/bin/osacompile', [
          '-o',
          path.join(dir, 'one.scpt'),
          '-e',
          script,
        ]);
      }
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('commands', () => {
  test('sleep and lock, once the panel is gone', async () => {
    const { system, done } = setup();
    assert.deepEqual(await system.run('command:system-sleep'), {
      kind: 'done',
      hide: true,
    });
    await system.run('command:system-lock');
    assert.deepEqual(done, [
      'hide',
      'pmset sleepnow',
      'hide',
      'pmset displaysleepnow',
    ]);
  });

  test('volume says what it is now, and stays open', async () => {
    const { system, done } = setup({ script: () => '25' });
    assert.deepEqual(await system.run('command:system-volume-up'), {
      kind: 'done',
      hide: false,
      toast: 'Volume 25%',
    });
    assert.match(done[0], /now \+ \(6\.25\)/);
    await system.run('command:system-volume-down');
    assert.match(done[1], /now \+ \(-6\.25\)/);
    const fixed = setup({ script: () => 'fixed' });
    assert.match(
      (await fixed.system.run('command:system-volume-up')).toast ?? '',
      /can’t be changed/,
    );
    const muted = setup({ script: () => 'true' });
    assert.equal(
      (await muted.system.run('command:system-mute')).toast,
      'Muted',
    );
  });

  test('hidden files turn the other way, unset being off', async () => {
    const write = async (now: string | null) => {
      const { system, done } = setup({
        program: (call) => {
          if (!call.startsWith('defaults read')) return '';
          if (now === null) throw new Error('does not exist');
          return now;
        },
      });
      await system.run('command:system-hidden-files');
      assert.equal(done.at(-1), 'killall Finder');
      return done.at(-2)?.split(' ').at(-1);
    };
    assert.equal(await write(null), 'true');
    assert.equal(await write('0\n'), 'true');
    for (const on of ['1\n', 'TRUE\n', 'YES'])
      assert.equal(await write(on), 'false');
  });

  test('a script that fails says so, with the panel open', async () => {
    const { system, done } = setup({
      script: () => ({ failure: 'timed out' }),
    });
    await assert.rejects(
      system.run('command:system-dark-mode'),
      /System Events didn’t answer/,
    );
    assert.ok(!done.includes('hide'));
  });

  test('one macOS refuses offers the way to allow it, until the panel hides', async () => {
    for (const { id, title } of SYSTEM_COMMANDS.filter(({ id: one }) =>
      /trash|dark/.test(one),
    )) {
      const { system, done } = setup({ script: () => ({ failure: REFUSED }) });
      const result = await system.run(id);
      assert.match(result.refused ?? '', /^Allow Offlane to control /, title);
      assert.ok(!result.hide && !done.includes('hide'));
      assert.ok(system.refused());
      system.clear();
      assert.ok(!system.refused());
    }
  });
});

describe('asked for twice', () => {
  const counting = (count: string) =>
    setup({ script: (script) => (/count/.test(script) ? count : '') });

  test('Empty Trash says how much, and empties on the second ↵', async () => {
    const { system, done } = counting('12');
    const first = await system.run('command:system-empty-trash');
    assert.ok(first.confirm && !first.hide);
    assert.equal(first.toast, 'Press ↵ again to delete 12 items for good');
    assert.deepEqual(done, []);
    assert.ok((await system.run('command:system-empty-trash')).hide);
    assert.equal(done[0], 'hide');
    assert.match(done[1], /empty trash/);
    // A third asks afresh.
    assert.ok((await system.run('command:system-empty-trash')).confirm);
  });

  test('an empty one is left, and too late is asked again', async () => {
    const empty = counting('0');
    for (let n = 0; n < 2; n += 1) {
      const result = await empty.system.run('command:system-empty-trash');
      assert.equal(result.toast, 'The Trash is empty');
    }
    assert.deepEqual(empty.done, []);
    const { system, done, wait } = counting('1');
    const first = await system.run('command:system-empty-trash');
    assert.match(first.toast ?? '', /delete 1 item for good/);
    wait(2001);
    assert.ok((await system.run('command:system-empty-trash')).confirm);
    assert.deepEqual(done, []);
  });

  test('a second ↵ while they are counted isn’t the second', async () => {
    const { system, done } = counting('3');
    const both = await Promise.all([
      system.run('command:system-empty-trash'),
      system.run('command:system-empty-trash'),
    ]);
    assert.ok(both.every(({ confirm }) => confirm));
    assert.deepEqual(done, []);
  });

  test('restart, shut down and log out: Offlane quits first', async () => {
    for (const [id, what] of [
      ['command:system-restart', 'restart'],
      ['command:system-shut-down', 'shut down'],
      ['command:system-log-out', 'log out'],
    ] as const) {
      const { system, done } = setup({ script: () => 'false' });
      const first = await system.run(id);
      assert.equal(first.toast, `Press ↵ again to ${what}`);
      assert.deepEqual(done, []);
      await system.run(id);
      const [asked, ...rest] = done;
      assert.match(asked, /dark mode of appearance preferences/);
      assert.deepEqual(rest, [
        'hide',
        `apart: delay 1\ntell application "System Events" to ${what}`,
        'quit',
      ]);
    }
  });

  test('refused, they leave Offlane running', async () => {
    const { system, done } = setup({ script: () => ({ failure: REFUSED }) });
    await system.run('command:system-restart');
    const result = await system.run('command:system-restart');
    assert.ok(result.refused);
    assert.ok(!done.some((one) => /quit|apart|hide/.test(one)));
  });

  test('one asked for isn’t another', async () => {
    const { system, done } = setup({ script: () => '4' });
    await system.run('command:system-restart');
    assert.ok((await system.run('command:system-shut-down')).confirm);
    assert.deepEqual(done, []);
  });

  test('those that end, delete or close things are marked so', () => {
    const marked = SYSTEM_COMMANDS.filter((command) => 'confirm' in command);
    assert.deepEqual(
      marked.map(({ title }) => title),
      [
        'Empty Trash',
        'Restart',
        'Shut Down',
        'Log Out',
        'Quit All Apps',
        'Toggle Desktop Icons',
      ],
    );
    for (const { id } of SYSTEM_COMMANDS) {
      const [run] = describeActions({ kind: 'command', itemId: id, id });
      assert.equal(
        run.destructive ?? false,
        marked.some((one) => one.id === id),
        id,
      );
    }
  });
});

describe('ejecting', () => {
  const disk = (id: string, more: object) => ({
    DeviceIdentifier: id,
    ...more,
  });
  const partition = (id: string, MountPoint?: string) => ({
    DeviceIdentifier: id,
    ...(MountPoint && { MountPoint }),
  });
  const list = (...disks: object[]) => ({ AllDisksAndPartitions: disks });
  const ids = (value: unknown) => ejectable(value).map(({ id }) => id);

  test('a disk with a volume in /Volumes, once however many it has', () => {
    assert.deepEqual(
      ejectable(
        list(
          disk('disk9', {
            Partitions: [
              partition('disk9s1'),
              partition('disk9s2', '/Volumes/USB'),
              partition('disk9s3', '/Volumes/More'),
            ],
          }),
        ),
      ),
      [{ id: 'disk9', name: 'USB' }],
    );
    // With no partitions at all.
    assert.deepEqual(ids(list(disk('disk6', { MountPoint: '/Volumes/A' }))), [
      'disk6',
    ]);
  });

  test('an APFS container goes with the disk it is on', () => {
    assert.deepEqual(
      ids(
        list(
          disk('disk4', { Partitions: [partition('disk4s1')] }),
          disk('disk5', {
            APFSPhysicalStores: [{ DeviceIdentifier: 'disk4s1' }],
            APFSVolumes: [partition('disk5s1', '/Volumes/Work')],
          }),
        ),
      ),
      ['disk4'],
    );
  });

  test('what is in use behind the scenes is left alone', () => {
    const at = (MountPoint: string) =>
      ids(
        list(
          disk('disk12', { Partitions: [partition('disk12s1')] }),
          disk('disk13', {
            APFSPhysicalStores: [{ DeviceIdentifier: 'disk12s1' }],
            APFSVolumes: [partition('disk13s1', MountPoint)],
          }),
        ),
      );
    for (const mount of [
      '/Library/Developer/CoreSimulator/Volumes/iOS_22D8075',
      '/Library/Developer/CoreSimulator/Cryptex/Images/bundle/x',
      '/System/Volumes/Data',
      '/Volumes/.timemachine/x',
      '/',
    ]) {
      assert.deepEqual(at(mount), [], mount);
    }
    // Nor the disk the Mac started from, whatever else is on it.
    assert.deepEqual(
      ids(
        list(
          disk('disk2', {
            APFSPhysicalStores: [{ DeviceIdentifier: 'disk1s2' }],
            APFSVolumes: [
              partition('disk2s1', '/'),
              partition('disk2s5', '/Volumes/Recovery'),
            ],
          }),
        ),
      ),
      [],
    );
  });

  test('anything odd is none', () => {
    for (const odd of [null, 1, {}, list(), { AllDisksAndPartitions: 'x' }]) {
      assert.deepEqual(ids(odd), []);
    }
    assert.deepEqual(
      ids(list(disk('--help', { MountPoint: '/Volumes/A' }))),
      [],
    );
  });

  test('each is ejected, and one that can’t be is named', async () => {
    const found = JSON.stringify(
      list(
        disk('disk6', { MountPoint: '/Volumes/A' }),
        disk('disk7', { MountPoint: '/Volumes/B' }),
      ),
    );
    const run = (fail: string) => {
      const { system, done } = setup({
        program: (call) => {
          if (call === `diskutil eject ${fail}`) throw new Error('busy');
          return call.startsWith('plutil') ? found : '';
        },
      });
      return system
        .run('command:system-eject')
        .then(({ toast }) => [toast, done.filter((one) => /eject/.test(one))]);
    };
    const both = ['diskutil eject disk6', 'diskutil eject disk7'];
    assert.deepEqual(await run(''), ['Ejected 2 disks', both]);
    assert.deepEqual(await run('disk6'), [
      'A couldn’t be ejected; something may be using it',
      both,
    ]);
  });
});

/** What the script that lists open apps answers. */
const listed = (...apps: [pid: number, bundleId: string, name: string][]) =>
  apps.map((app) => app.join('\t')).join('\n');

const OPEN = listed(
  [100, 'com.apple.finder', 'Finder'],
  [200, 'app.offlane.desktop', 'Offlane'],
  [300, 'com.apple.Safari', 'Safari'],
  [400, 'com.apple.Notes', 'Notes'],
  [500, 'com.apple.mail', 'Mail'],
);

const apps = (open: string) => (script: string) =>
  /every process whose background/.test(script) ? open : 'false';

describe('round two', () => {
  test('the desktop, the screen saver and the displays, once the panel is gone', async () => {
    const { system, done } = setup();
    for (const id of [
      'command:system-show-desktop',
      'command:system-screen-saver',
      'command:system-sleep-displays',
    ] as const) {
      assert.deepEqual(await system.run(id), { kind: 'done', hide: true });
    }
    assert.deepEqual(done, [
      'hide',
      'Mission Control 1',
      'hide',
      'open -a ScreenSaverEngine',
      'hide',
      'pmset displaysleepnow',
    ]);
  });

  test('every app is hidden after the panel; refused, nothing is', async () => {
    const { system, done } = setup({ script: () => 'false' });
    assert.ok((await system.run('command:system-hide-all')).hide);
    assert.equal(done[1], 'hide');
    assert.match(done[2], /set visible of \(every process/);
    const refused = setup({ script: () => ({ failure: REFUSED }) });
    const result = await refused.system.run('command:system-hide-all');
    assert.match(result.refused ?? '', /System Events/);
    assert.ok(!refused.done.includes('hide'));
  });

  test('desktop icons turn the other way on the second ↵, unset being shown', async () => {
    const toggle = async (now: string | null) => {
      const { system, done } = setup({
        program: (call) => {
          if (!call.startsWith('defaults read')) return '';
          if (now === null) throw new Error('does not exist');
          return now;
        },
      });
      const first = await system.run('command:system-desktop-icons');
      assert.ok(first.confirm && !first.hide);
      assert.ok(!done.some((one) => /write|killall|hide/.test(one)));
      await system.run('command:system-desktop-icons');
      assert.deepEqual(done.slice(-3, -2), ['hide']);
      assert.equal(done.at(-1), 'killall Finder');
      return [first.toast, done.at(-2)];
    };
    assert.deepEqual(await toggle(null), [
      'Press ↵ again to hide desktop icons, which restarts Finder',
      'defaults write com.apple.finder CreateDesktop -bool false',
    ]);
    assert.deepEqual(await toggle('0\n'), [
      'Press ↵ again to show desktop icons, which restarts Finder',
      'defaults write com.apple.finder CreateDesktop -bool true',
    ]);
    assert.match((await toggle('true\n'))[1] ?? '', /-bool false$/);
  });

  test('Wi-Fi turns the other way, on the port the Mac names', async () => {
    const ports = `Hardware Port: Ethernet\nDevice: en5\nEthernet Address: aa\n
Hardware Port: Wi-Fi\nDevice: en1\nEthernet Address: bb\n`;
    const toggle = async (power: string) => {
      const { system, done } = setup({
        program: (call) => {
          if (/listallhardwareports/.test(call)) return ports;
          return /getairportpower/.test(call) ? power : '';
        },
      });
      const { toast, hide } = await system.run('command:system-wifi');
      assert.equal(hide, false);
      assert.equal(done[1], 'networksetup -getairportpower en1');
      return [toast, done[2]];
    };
    assert.deepEqual(await toggle('Wi-Fi Power (en1): On\n'), [
      'Wi-Fi is off',
      'networksetup -setairportpower en1 off',
    ]);
    assert.deepEqual(await toggle('Wi-Fi Power (en1): Off\n'), [
      'Wi-Fi is on',
      'networksetup -setairportpower en1 on',
    ]);
  });

  test('a Mac with no Wi-Fi says so, and one that won’t say fails plainly', async () => {
    const none = setup({
      program: () => 'Hardware Port: Ethernet\nDevice: en0\n',
    });
    assert.equal(
      (await none.system.run('command:system-wifi')).toast,
      'This Mac has no Wi-Fi',
    );
    assert.equal(none.done.length, 1);
    for (const power of ['en1 is not a Wi-Fi interface.', null]) {
      const { system, done } = setup({
        program: (call) => {
          if (/listall/.test(call))
            return 'Hardware Port: Wi-Fi\nDevice: en1\n';
          if (power === null) throw new Error('/usr/sbin/networksetup failed');
          return power;
        },
      });
      await assert.rejects(
        system.run('command:system-wifi'),
        (error: Error) => {
          assert.equal(error.message, 'Wi-Fi couldn’t be changed');
          return true;
        },
      );
      assert.ok(!done.some((one) => /setairportpower/.test(one)));
    }
  });
});

describe('Quit All Apps', () => {
  test('says how many, and on the second ↵ quits all but Finder and Offlane', async () => {
    const { system, done } = setup({ script: apps(OPEN) });
    const first = await system.run('command:system-quit-all');
    assert.equal(first.toast, 'Press ↵ again to quit 3 apps');
    assert.ok(first.confirm);
    assert.deepEqual(done, []);
    assert.ok((await system.run('command:system-quit-all')).hide);
    const [hide, call] = done as string[];
    assert.equal(hide, 'hide');
    // The script is one argument; the bundle ids, those after it.
    assert.match(call, /^osascript -e on run ids\n/);
    assert.equal(
      call.slice(call.indexOf('end run') + 'end run '.length),
      'com.apple.Safari com.apple.Notes com.apple.mail',
    );
    // A third asks afresh.
    assert.ok((await system.run('command:system-quit-all')).confirm);
  });

  test('the apps to keep are ticked in a form, and left open', async () => {
    const { system, raw, views, done, kept } = setup({ script: apps(OPEN) });
    const pushed = await raw.run('command:system-quit-all-keep');
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'form');
    // Neither Finder nor Offlane is there to untick.
    assert.deepEqual(
      pushed.view.fields.map(({ id, label, kind }) => [id, label, kind]),
      [
        ['com.apple.Safari', 'Safari', 'checkbox'],
        ['com.apple.Notes', 'Notes', 'checkbox'],
        ['com.apple.mail', 'Mail', 'checkbox'],
      ],
    );
    const saved = await views.submit(pushed.viewId, {
      'com.apple.Safari': false,
      'com.apple.Notes': true,
      'com.apple.mail': true,
    });
    assert.deepEqual(saved, {
      kind: 'done',
      hide: false,
      pop: true,
      toast: 'Quit All Apps keeps Finder and 2 apps',
    });
    assert.deepEqual(kept(), [
      { bundleId: 'com.apple.Notes', name: 'Notes' },
      { bundleId: 'com.apple.mail', name: 'Mail' },
    ]);
    const first = await system.run('command:system-quit-all');
    assert.equal(first.toast, 'Press ↵ again to quit Safari');
    await system.run('command:system-quit-all');
    assert.match(done.at(-1) ?? '', /end run com\.apple\.Safari$/);
  });

  test('an app kept that isn’t open now is still there to untick', async () => {
    const { raw, views, kept } = setup({ script: apps(OPEN) });
    const first = await raw.run('command:system-quit-all-keep');
    assert.ok(first.kind === 'push');
    await views.submit(first.viewId, {
      'com.apple.Safari': true,
      'com.apple.Notes': false,
      'com.apple.mail': false,
    });
    const closed = setup({
      script: apps(listed([100, 'com.apple.finder', 'Finder'])),
      kept: kept(),
    });
    const again = await closed.raw.run('command:system-quit-all-keep');
    assert.ok(again.kind === 'push' && again.view.type === 'form');
    assert.deepEqual(
      again.view.fields.map((field) => [field.id, field.value]),
      [['com.apple.Safari', true]],
    );
    // What the form didn’t offer is never kept.
    await assert.rejects(
      closed.views.submit(again.viewId, { 'com.evil.app': true }),
      /Not what the form asks for/,
    );
  });

  test('with nothing to quit, or refused, nothing is quit', async () => {
    const none = setup({
      script: apps(listed([100, 'com.apple.finder', 'Finder'])),
    });
    for (let n = 0; n < 2; n += 1) {
      assert.equal(
        (await none.system.run('command:system-quit-all')).toast,
        'There are no apps to quit',
      );
    }
    assert.deepEqual(none.done, []);
    const refused = setup({ script: () => ({ failure: REFUSED }) });
    await refused.system.run('command:system-quit-all');
    const result = await refused.system.run('command:system-quit-all');
    assert.match(result.refused ?? '', /System Events/);
    assert.deepEqual(refused.done, []);
    const form = await refused.raw.run('command:system-quit-all-keep');
    assert.ok(form.kind === 'done' && form.refused);
  });

  test('a second ↵ while they are listed isn’t the second', async () => {
    const { system, done } = setup({ script: apps(OPEN) });
    const both = await Promise.all([
      system.run('command:system-quit-all'),
      system.run('command:system-quit-all'),
    ]);
    assert.ok(both.every(({ confirm }) => confirm));
    assert.deepEqual(done, []);
  });
});

describe('Offlane’s windows and the speed test', () => {
  test('the Activity Board and Disk Tidy open once the panel has gone', async () => {
    const { system, done } = setup();
    assert.deepEqual(await system.run('command:system-activity-board'), {
      kind: 'done',
      hide: true,
    });
    await system.run('command:system-disk-tidy');
    assert.deepEqual(done, ['hide', 'window activity', 'hide', 'window tidy']);
  });

  test('a speed test says it has begun, or that one is under way', async () => {
    const started = await setup().system.run('command:system-speed-test');
    assert.equal(started.hide, false);
    assert.match(started.toast ?? '', /notification/);
    const again = await setup({ testing: true }).system.run(
      'command:system-speed-test',
    );
    assert.equal(again.toast, 'A speed test is already running');
  });

  test('without the screen or the test, they aren’t offered', async () => {
    const raw = new SystemCommands({
      hidePanel: async () => {},
      quit: () => {},
      views: new Views(() => {}),
      scheduler: new Scheduler({
        load: () => [],
        save: () => {},
        run: () => {},
      }),
    });
    for (const id of [
      'command:system-activity-board',
      'command:system-disk-tidy',
      'command:system-speed-test',
    ] as const) {
      await assert.rejects(raw.run(id), /isn’t offered/);
    }
  });
});

describe('Stay Awake', () => {
  test('until stopped, for a time, and each in place of the last', async () => {
    const { system, raw, done, changes } = setup();
    assert.equal(raw.awakeLine(), null);
    assert.equal(
      (await system.run('command:system-stay-awake')).toast,
      'The Mac stays awake until you stop it',
    );
    assert.equal(raw.awakeLine(), 'Staying Awake');
    assert.equal(
      (await system.run('command:system-stay-awake-15m')).toast,
      'The Mac stays awake until 12:15',
    );
    assert.equal(raw.awakeLine(), 'Staying Awake Until 12:15');
    await system.run('command:system-stay-awake-1h');
    await system.run('command:system-stay-awake-3h');
    assert.equal(raw.awakeLine(), 'Staying Awake Until 15:00');
    assert.deepEqual(done, [
      'caffeinate -di',
      'stopped -di',
      'caffeinate -di -t 900',
      'stopped -di -t 900',
      'caffeinate -di -t 3600',
      'stopped -di -t 3600',
      'caffeinate -di -t 10800',
    ]);
    assert.equal(changes(), 4);
  });

  test('stopping ends it, and says when there was nothing to stop', async () => {
    const { system, raw, done, changes } = setup();
    assert.equal(
      (await system.run('command:system-stay-awake-stop')).toast,
      'The Mac isn’t being kept awake',
    );
    await system.run('command:system-stay-awake');
    assert.equal(
      (await system.run('command:system-stay-awake-stop')).toast,
      'The Mac may sleep again',
    );
    assert.deepEqual(done, ['caffeinate -di', 'stopped -di']);
    assert.equal(raw.awakeLine(), null);
    assert.equal(changes(), 2);
  });

  test('one that ends by itself is gone; an old one ending changes nothing', async () => {
    const { system, raw, ends, changes } = setup();
    await system.run('command:system-stay-awake-15m');
    ends[0]();
    assert.equal(raw.awakeLine(), null);
    assert.equal(changes(), 2);
    await system.run('command:system-stay-awake-15m');
    await system.run('command:system-stay-awake');
    // The first's program going, late, isn't the second's.
    ends[1]();
    assert.equal(raw.awakeLine(), 'Staying Awake');
  });

  test('while an app runs: the one chosen, of those open, by its process', async () => {
    const { raw, views, done } = setup({ script: apps(OPEN) });
    const pushed = await raw.run('command:system-stay-awake-app');
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'form');
    const [field] = pushed.view.fields;
    assert.ok(field.kind === 'dropdown');
    // Offlane itself isn't offered: it runs as long as this does.
    assert.deepEqual(
      field.options.map(({ value, label }) => [value, label]),
      [
        ['100', 'Finder'],
        ['300', 'Safari'],
        ['400', 'Notes'],
        ['500', 'Mail'],
      ],
    );
    // A process that wasn’t offered is no choice.
    await assert.rejects(
      views.submit(pushed.viewId, { app: '1' }),
      /Not what the form asks for/,
    );
    assert.deepEqual(await views.submit(pushed.viewId, { app: '400' }), {
      kind: 'done',
      hide: false,
      pop: true,
      toast: 'The Mac stays awake while Notes runs',
    });
    assert.deepEqual(done, ['caffeinate -di -w 400']);
    assert.equal(raw.awakeLine(), 'Staying Awake While Notes Runs');
  });

  test('an app that quit while it was chosen isn’t waited for', async () => {
    let open = OPEN;
    const { raw, views, done } = setup({
      script: (script) => apps(open)(script),
    });
    const pushed = await raw.run('command:system-stay-awake-app');
    assert.ok(pushed.kind === 'push');
    open = listed([100, 'com.apple.finder', 'Finder']);
    assert.deepEqual(await views.submit(pushed.viewId, { app: '400' }), {
      kind: 'errors',
      errors: { app: 'That app has quit' },
    });
    assert.deepEqual(done, []);
  });

  test('refused the list of apps, nothing is kept awake', async () => {
    const { raw, done } = setup({ script: () => ({ failure: REFUSED }) });
    const result = await raw.run('command:system-stay-awake-app');
    assert.ok(result.kind === 'done' && result.refused);
    assert.deepEqual(done, []);
  });

  test('it ends as the core stops', async () => {
    const { system, raw, done } = setup();
    await system.run('command:system-stay-awake-3h');
    raw.stop();
    assert.equal(done.at(-1), 'stopped -di -t 10800');
    assert.equal(raw.awakeLine(), null);
    // Stopping twice is nothing more.
    raw.stop();
    assert.equal(done.length, 2);
  });

  test('the program really ends when stopped, and is noticed when it goes', async () => {
    // `sleep` stands in for what keeps the Mac awake: it too runs until
    // it is ended, or its time is up.
    const sleep = holdWith('/bin/sleep');
    const started = Date.now();
    await new Promise<void>((resolve) => {
      const awake = new StayAwake({
        hold: (args, ended) =>
          sleep(['30'], () => {
            ended();
            resolve();
          }),
      });
      awake.start({});
      assert.ok(awake.state());
      assert.ok(awake.stop());
      assert.equal(awake.state(), null);
    });
    // Stopped, it has gone long before its 30 seconds.
    assert.ok(Date.now() - started < 10_000);
    // One whose time is up says so itself.
    const ended = await new Promise<boolean>((resolve) => {
      const stop = sleep(['0.05'], () => resolve(true));
      setTimeout(() => {
        stop();
        resolve(false);
      }, 10_000).unref();
    });
    assert.ok(ended);
    // One that can’t start has ended too.
    await new Promise<void>((resolve) => {
      holdWith('/nonexistent/caffeinate')([], resolve);
    });
  });
});

describe('Do Not Disturb', () => {
  const having = (...names: string[]) =>
    setup({
      program: (call) => {
        if (call === 'shortcuts list') return `Other\n${names.join('\n')}\n`;
        if (call.endsWith('Off')) throw new Error('/usr/bin/shortcuts: failed');
        return '';
      },
    });

  test('without its shortcut, the command says how to add it', async () => {
    const { raw, done } = having(DND_SHORTCUTS.off);
    const result = await raw.run('command:system-dnd-on');
    assert.ok(result.kind === 'push' && result.view.type === 'detail');
    assert.match(result.view.markdown, /Offlane Do Not Disturb On/);
    assert.match(result.view.markdown, /Offlane Do Not Disturb Off/);
    assert.deepEqual(done, ['shortcuts list']);
  });

  test('with it, the shortcut is run; one that fails says which', async () => {
    const { system, done } = having(DND_SHORTCUTS.on, DND_SHORTCUTS.off);
    assert.equal(
      (await system.run('command:system-dnd-on')).toast,
      'Do Not Disturb is on',
    );
    assert.equal(done.at(-1), 'shortcuts run Offlane Do Not Disturb On');
    await assert.rejects(
      system.run('command:system-dnd-off'),
      (error: Error) => {
        assert.equal(
          error.message,
          'The shortcut “Offlane Do Not Disturb Off” didn’t run',
        );
        return true;
      },
    );
  });
});

describe('dark mode that follows the sun', () => {
  const darkScripts = (done: string[]) =>
    done.flatMap((one) => /set dark mode to (true|false)/.exec(one)?.[1] ?? []);

  test('turned on at noon it is light, and waits for sunset', async () => {
    const { system, done, jobs } = setup();
    const { toast } = await system.run('command:system-auto-dark');
    assert.match(toast ?? '', /^Dark mode follows the sun: dark from 15:5\d$/);
    assert.deepEqual(darkScripts(done), ['false']);
    assert.equal(jobs().length, 1);
    assert.equal(jobs()[0].kind, AUTO_DARK_JOB);
    const sunset = Date.parse('2026-12-21T15:52:00Z');
    assert.ok(Math.abs(jobs()[0].at - sunset) < 3 * 60_000);
  });

  test('at sunset it turns dark and waits for sunrise; then light again', async () => {
    const { system, raw, done, jobs, wait } = setup();
    await system.run('command:system-auto-dark');
    const [sunset] = jobs();
    wait(sunset.at - NOON);
    // As the scheduler does: the job is no longer kept by then.
    jobs().splice(0);
    assert.ok(raw.due(sunset));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(darkScripts(done), ['false', 'true']);
    const [sunrise] = jobs();
    assert.equal(jobs().length, 1);
    const expected = Date.parse('2026-12-22T08:04:00Z');
    assert.ok(Math.abs(sunrise.at - expected) < 3 * 60_000);
    wait(sunrise.at - sunset.at);
    jobs().splice(0);
    raw.due(sunrise);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(darkScripts(done), ['false', 'true', 'false']);
    assert.equal(jobs().length, 1);
  });

  test('another job is not its, and is left to others', () => {
    const { raw, jobs } = setup();
    assert.ok(!raw.due({ id: 'a', at: 0, kind: 'timer', payload: {} }));
    assert.deepEqual(jobs(), []);
  });

  test('turned off, nothing is left waiting and dark mode is left alone', async () => {
    const { system, done, jobs } = setup();
    await system.run('command:system-auto-dark');
    assert.equal(
      (await system.run('command:system-auto-dark')).toast,
      'Dark mode no longer follows the sun',
    );
    assert.deepEqual(jobs(), []);
    assert.deepEqual(darkScripts(done), ['false']);
  });

  test('a time zone that names no place is refused, with nothing kept', async () => {
    const { system, done, jobs } = setup({ zone: 'UTC' });
    const result = await system.run('command:system-auto-dark');
    assert.match(result.toast ?? '', /doesn’t say where the sun rises/);
    assert.deepEqual(jobs(), []);
    assert.deepEqual(done, []);
  });

  test('refused by macOS, it stays off and says how to allow it', async () => {
    const { system, jobs } = setup({ script: () => ({ failure: REFUSED }) });
    const result = await system.run('command:system-auto-dark');
    assert.equal(result.refused, 'Allow Offlane to control System Events');
    assert.ok(system.refused());
    assert.deepEqual(jobs(), []);
  });

  test('refused later, at sunset, it goes on waiting', async () => {
    let refuse = false;
    const { system, raw, jobs, wait } = setup({
      script: () => (refuse ? { failure: REFUSED } : ''),
    });
    await system.run('command:system-auto-dark');
    refuse = true;
    const [sunset] = jobs();
    wait(sunset.at - NOON);
    jobs().splice(0);
    raw.due(sunset);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(jobs().length, 1);
  });

  test('where the sun stays down it is dark, and looked at again in a day', async () => {
    const { system, done, jobs } = setup({ zone: 'Arctic/Longyearbyen' });
    const { toast } = await system.run('command:system-auto-dark');
    assert.equal(toast, 'Dark mode follows the sun');
    assert.deepEqual(darkScripts(done), ['true']);
    assert.equal(jobs()[0].at, NOON + 86_400_000);
  });
});
