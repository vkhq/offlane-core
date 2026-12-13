// SPDX-License-Identifier: GPL-3.0-or-later
// What listens on this Mac, read from fixed texts of what `lsof` and
// `netstat` print: IPv4 and IPv6 joined, names with spaces, no listeners
// at all, and the ports `lsof` can't see. Then the list as it is put
// together, with the programs run and the processes faked.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  groupOf,
  isAirPlay,
  isLoopback,
  joinListening,
  localAddress,
  lsofAddress,
  lsofPortArgs,
  netstatAddress,
  reachOf,
  readLsofListening,
  readLsofPids,
  readNetstatListening,
} from '../../../shared/system/ports';
import { readProcesses } from '../../../shared/system/processes';
import { Ports } from '../../../src/system/ports';
import type { ProgramOutput, RunProgram } from '../../../src/system/processes';
import { PS_ARGS, PS_TABLE } from '../../fixtures/processes';

const LSOF = [
  'p800',
  'f22',
  'n*:3000',
  'f23',
  'n[::]:3000',
  'f24',
  'n127.0.0.1:3000->127.0.0.1:55555',
  'p900',
  'f7',
  'n127.0.0.1:5432',
  'f8',
  'n[::1]:5432',
  'f9',
  'n127.0.0.1:5432',
  'p615',
  'f40',
  'n127.0.0.1:9277',
  'p401',
  'f9',
  'n*:5000',
  'f10',
  'n*:7000',
  '',
].join('\n');

const NETSTAT = [
  'Active Internet connections (including servers)',
  'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)      rhiwat  shiwat    pid   epid state  options           gencnt    flags   flags1 usscnt rtncnt fltrs',
  'tcp4       0      0  127.0.0.1.3000         127.0.0.1.55555        ESTABLISHED  408241  146988    800      0 00102 00000004 000000000001a2b3 00000080 01000900      1      0 000001',
  'tcp46      0      0  *.3000                 *.*                    LISTEN       131072  131072    800      0 00000 00000006 000000000001a2b0 00000000 00000900      1      0 000001',
  'tcp4       0      0  *.631                  *.*                    LISTEN       131072  131072    482      0 00000 00000006 000000000000a2b0 00000000 00000800      1      0 000001',
  'tcp6       0      0  ::1.631                *.*                    LISTEN       131072  131072    482      0 00000 00000006 000000000000a2b1 00000000 00000800      1      0 000001',
  'tcp4       0      0  *.5000                 *.*                    LISTEN       131072  131072    401      0 00000 00000006 000000000000a2c0 00000000 00000800      1      0 000001',
  'tcp6       0      0  fe80::1%lo0.8021       *.*                    LISTEN       131072  131072    555      0 00000 00000006 000000000000a2c1 00000000 00000800      1      0 000001',
  'udp4       0      0  *.5353                 *.*                                 786896    9216    300      0 00000 00000000 000000000000a2c2 00000000 00000800      1      0 000001',
  '',
].join('\n');

describe('addresses', () => {
  test('as lsof writes them', () => {
    assert.deepEqual(lsofAddress('*:3000'), { host: '*', port: 3000 });
    assert.deepEqual(lsofAddress('[::1]:5432'), { host: '::1', port: 5432 });
    assert.deepEqual(lsofAddress('[fe80::1%lo0]:631'), {
      host: 'fe80::1%lo0',
      port: 631,
    });
    assert.equal(lsofAddress('*:0'), null);
    assert.equal(lsofAddress('*:70000'), null);
    assert.equal(lsofAddress(':80'), null);
  });

  test('as netstat writes them', () => {
    assert.deepEqual(netstatAddress('*.631'), { host: '*', port: 631 });
    assert.deepEqual(netstatAddress('127.0.0.1.5432'), {
      host: '127.0.0.1',
      port: 5432,
    });
    assert.deepEqual(netstatAddress('::1.3000'), { host: '::1', port: 3000 });
    assert.equal(netstatAddress('*.*'), null);
  });

  test('this Mac only, or open to the network', () => {
    for (const host of [
      '127.0.0.1',
      '127.1.2.3',
      '::1',
      'localhost',
      'fe80::1%lo0',
    ]) {
      assert.equal(isLoopback(host), true, host);
    }
    for (const host of ['*', '0.0.0.0', '::', '192.168.1.21', 'fe80::1%en0']) {
      assert.equal(isLoopback(host), false, host);
    }
    assert.equal(reachOf(['127.0.0.1', '::1']), 'local');
    assert.equal(reachOf(['127.0.0.1', '*']), 'network');
    assert.equal(reachOf([]), 'network');
  });

  test('one port is asked of lsof only as a number', () => {
    assert.deepEqual(lsofPortArgs(3000), [
      '-nP',
      '-iTCP:3000',
      '-sTCP:LISTEN',
      '-F',
      'p',
    ]);
    for (const bad of [0, 65536, 3.5, Number.NaN]) {
      assert.throws(() => lsofPortArgs(bad));
    }
  });

  test('a server is opened on this Mac', () => {
    assert.equal(localAddress(3000), 'http://localhost:3000');
  });
});

describe('lsof', () => {
  test('one entry for each process and port, its addresses joined', () => {
    assert.deepEqual(readLsofListening(LSOF), [
      { port: 3000, pid: 800, hosts: ['*', '::'], seenBy: 'lsof' },
      { port: 5432, pid: 900, hosts: ['127.0.0.1', '::1'], seenBy: 'lsof' },
      { port: 9277, pid: 615, hosts: ['127.0.0.1'], seenBy: 'lsof' },
      { port: 5000, pid: 401, hosts: ['*'], seenBy: 'lsof' },
      { port: 7000, pid: 401, hosts: ['*'], seenBy: 'lsof' },
    ]);
  });

  test('nothing listening reads as none', () => {
    assert.deepEqual(readLsofListening(''), []);
    assert.deepEqual(readLsofPids(''), []);
  });

  test('the processes on one port', () => {
    assert.deepEqual(
      readLsofPids('p800\nf22\np801\np800\npjunk\n'),
      [800, 801],
    );
  });
});

describe('netstat', () => {
  test('only what listens, with whose it is', () => {
    assert.deepEqual(readNetstatListening(NETSTAT), [
      { port: 3000, pid: 800, hosts: ['*'], seenBy: 'netstat' },
      { port: 631, pid: 482, hosts: ['*', '::1'], seenBy: 'netstat' },
      { port: 5000, pid: 401, hosts: ['*'], seenBy: 'netstat' },
      { port: 8021, pid: 555, hosts: ['fe80::1%lo0'], seenBy: 'netstat' },
    ]);
  });

  test('an older layout names the process with its number', () => {
    const older = [
      'Active Internet connections (including servers)',
      'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)     rhiwat shiwat  process:pid state    options',
      'tcp4       0      0  *.631                  *.*                    LISTEN      131072 131072  cupsd:482 0 0x0100 0x00000006',
      '',
    ].join('\n');
    assert.deepEqual(readNetstatListening(older), [
      { port: 631, pid: 482, hosts: ['*'], seenBy: 'netstat' },
    ]);
  });

  test('a layout with neither says no process', () => {
    const plain = [
      'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)',
      'tcp4       0      0  *.631                  *.*                    LISTEN',
    ].join('\n');
    assert.deepEqual(readNetstatListening(plain), [
      { port: 631, pid: null, hosts: ['*'], seenBy: 'netstat' },
    ]);
    assert.deepEqual(readNetstatListening('nothing here'), []);
  });

  test('it only adds what lsof couldn’t see', () => {
    const all = joinListening(
      readLsofListening(LSOF),
      readNetstatListening(NETSTAT),
    );
    assert.deepEqual(
      all.map((one) => [one.port, one.pid, one.seenBy]),
      [
        [3000, 800, 'lsof'],
        [5432, 900, 'lsof'],
        [9277, 615, 'lsof'],
        [5000, 401, 'lsof'],
        [7000, 401, 'lsof'],
        [631, 482, 'netstat'],
        [8021, 555, 'netstat'],
      ],
    );
    // A port lsof had, with no process said, isn't another entry.
    const unknown = joinListening(readLsofListening(LSOF), [
      { port: 3000, pid: null, hosts: ['*'], seenBy: 'netstat' },
    ]);
    assert.equal(unknown.length, 5);
  });
});

describe('the parts of the list', () => {
  const processes = readProcesses(PS_TABLE, PS_ARGS);
  const of = (pid: number) => processes.find((one) => one.pid === pid) ?? null;

  test('servers, apps, and macOS’s', () => {
    assert.equal(groupOf(of(800), 501), 'servers');
    assert.equal(groupOf(of(615), 501), 'apps');
    assert.equal(groupOf(of(401), 501), 'macos');
    assert.equal(groupOf(of(482), 501), 'macos');
    assert.equal(groupOf(null, 501), 'macos');
    // Another user's server is not the person's own.
    assert.equal(groupOf(of(800), 502), 'macos');
  });

  test('AirPlay Receiver on 5000 and 7000', () => {
    assert.equal(isAirPlay(5000, of(401)), true);
    assert.equal(isAirPlay(7000, of(401)), true);
    assert.equal(isAirPlay(3000, of(401)), false);
    assert.equal(isAirPlay(5000, of(800)), false);
    assert.equal(isAirPlay(5000, null), false);
  });
});

function fakeRun(answers: Record<string, ProgramOutput | Error>) {
  const asked: string[] = [];
  const run: RunProgram = async (file, args) => {
    const key = `${file} ${args.join(' ')}`;
    asked.push(key);
    const answer = Object.entries(answers).find(([start]) =>
      key.startsWith(start),
    )?.[1];
    if (!answer) throw new Error(`not expected: ${key}`);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { run, asked };
}

function fakeProcesses() {
  const asked: number[][] = [];
  const all = readProcesses(PS_TABLE, PS_ARGS);
  return {
    asked,
    processes: {
      list: async () => all,
      withFolders: async (wanted: (one: (typeof all)[number]) => boolean) => {
        const pids = all.filter(wanted).map((one) => one.pid);
        asked.push(pids);
        return all.map((one) =>
          one.pid === 800 ? { ...one, folder: 'offlane web' } : one,
        );
      },
    },
  };
}

describe('the list', () => {
  test('every port, in its part, with what listens on it', async () => {
    const { run } = fakeRun({
      '/usr/sbin/lsof': { stdout: LSOF, code: 0 },
      '/usr/sbin/netstat -anv -p tcp': { stdout: NETSTAT, code: 0 },
    });
    const { processes, asked } = fakeProcesses();
    const ports = await new Ports({
      processes,
      uid: 501,
      run,
      log: () => {},
    }).list();
    assert.deepEqual(
      ports.map((one) => [
        one.group,
        one.port,
        one.reach,
        one.seenBy,
        one.airPlay,
      ]),
      [
        ['servers', 3000, 'network', 'lsof', false],
        ['servers', 5432, 'local', 'lsof', false],
        ['apps', 9277, 'local', 'lsof', false],
        ['macos', 631, 'network', 'netstat', false],
        ['macos', 5000, 'network', 'lsof', true],
        ['macos', 7000, 'network', 'lsof', true],
        ['macos', 8021, 'local', 'netstat', false],
      ],
    );
    assert.equal(ports[0].process?.folder, 'offlane web');
    assert.equal(ports[0].process?.script, 'next');
    assert.equal(ports[6].process, null);
    // Folders are read only for the person's own, which lsof saw.
    assert.deepEqual(asked, [[401, 615, 800, 900]]);
  });

  test('nothing listening: lsof ends with 1, and that is none', async () => {
    const { run } = fakeRun({
      '/usr/sbin/lsof': { stdout: '', code: 1 },
      '/usr/sbin/netstat': {
        stdout: NETSTAT.split('\n').slice(0, 2).join('\n'),
        code: 0,
      },
    });
    const { processes, asked } = fakeProcesses();
    const ports = await new Ports({ processes, uid: 501, run }).list();
    assert.deepEqual(ports, []);
    assert.equal(asked.length, 0);
  });

  test('netstat failing leaves what lsof saw', async () => {
    const { run } = fakeRun({
      '/usr/sbin/lsof': { stdout: LSOF, code: 0 },
      '/usr/sbin/netstat': new Error('netstat didn’t finish (too slow)'),
    });
    const { processes } = fakeProcesses();
    const ports = await new Ports({
      processes,
      uid: 501,
      run,
      log: () => {},
    }).list();
    assert.equal(ports.length, 5);
  });

  test('neither read is a failure, said plainly', async () => {
    const { run } = fakeRun({
      '/usr/sbin/lsof': { stdout: 'lsof: oops', code: 2 },
      '/usr/sbin/netstat': new Error('netstat didn’t finish (ENOENT)'),
    });
    const { processes } = fakeProcesses();
    await assert.rejects(
      new Ports({ processes, uid: 501, run, log: () => {} }).list(),
      { message: 'The ports couldn’t be read' },
    );
  });

  test('who is on one port, asked as a number', async () => {
    const { run, asked } = fakeRun({
      '/usr/sbin/lsof -nP -iTCP:3000': { stdout: 'p800\nf22\n', code: 0 },
      '/usr/sbin/lsof -nP -iTCP:4000': { stdout: '', code: 1 },
    });
    const { processes } = fakeProcesses();
    const ports = new Ports({ processes, uid: 501, run, log: () => {} });
    assert.deepEqual(await ports.listeners(3000), [800]);
    assert.deepEqual(await ports.listeners(4000), []);
    assert.deepEqual(await ports.listeners(-1), []);
    assert.equal(asked.length, 2);
  });
});
