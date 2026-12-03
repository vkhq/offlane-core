import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { runAppleScript } from '../../main/launcher/service/applescript';
import {
  ALL_SCRIPTS,
  ejectable,
  SystemCommands,
} from '../../main/launcher/service/features/system';
import { describeActions } from '../../shared/launcher/commands';
import { Confirm } from '../../shared/launcher/confirm';
import { SYSTEM_COMMANDS } from '../../shared/launcher/systemCommands';

const REFUSED = 'execution error: Not authorized to send Apple events. (-1743)';

/** The commands, with everything they would do noted instead. */
function setup(
  answers: {
    script?: (script: string) => string | { failure: string };
    program?: (call: string) => string;
  } = {},
) {
  const done: string[] = [];
  let now = 0;
  const system = new SystemCommands({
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
      if (!/count of items/.test(script)) done.push(`script: ${script}`);
      return typeof answer === 'string'
        ? { stdout: `${answer}\n`, failure: null }
        : { stdout: '', failure: answer.failure };
    },
  });
  return { system, done, wait: (ms: number) => void (now += ms) };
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

  test('those that end or delete things are marked so', () => {
    const marked = SYSTEM_COMMANDS.filter((command) => 'confirm' in command);
    assert.deepEqual(
      marked.map(({ title }) => title),
      ['Empty Trash', 'Restart', 'Shut Down', 'Log Out'],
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
