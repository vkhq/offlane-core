// SPDX-License-Identifier: GPL-3.0-or-later
// The Mac's processes as `ps` and `lsof` print them, read from fixed texts:
// start times, owners, apps, scripts and folders. A command line is read
// only for its script's file name, and nothing else of it is kept. The
// runner is tried on programs the tests start themselves.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  appIn,
  folderArgs,
  isAppProgram,
  MAX_FOLDER_PIDS,
  programName,
  readFolders,
  readProcesses,
  readPsTable,
  readStart,
  runningFor,
  scriptOf,
  shownName,
  startedAt,
} from '../../../shared/system/processes';
import {
  type ProgramOutput,
  Processes,
  type RunProgram,
  runProgram,
} from '../../../src/system/processes';
import { PS_ARGS, PS_TABLE } from '../../fixtures/processes';

describe('ps', () => {
  test('a start time is read in the C locale, day padded or not', () => {
    assert.equal(
      readStart(['Mon', 'Dec', '1', '08:00:00', '2026']),
      '2026-12-01T08:00:00',
    );
    assert.equal(
      readStart(['Sat', 'Dec', '13', '9:05:07', '2026']),
      '2026-12-13T09:05:07',
    );
    assert.equal(readStart(['Sat', 'Dez', '13', '09:05:07', '2026']), null);
    assert.equal(readStart(['Sat', 'Dec', '32', '09:05:07', '2026']), null);
    assert.equal(readStart(['Sat', 'Dec', '13', '25:05:07', '2026']), null);
    assert.equal(readStart(['Dec', '13', '09:05:07', '2026']), null);
  });

  test('a start time is a moment in the Mac’s own time', () => {
    assert.equal(
      startedAt('2026-12-13T10:22:01'),
      new Date(2026, 11, 13, 10, 22, 1).getTime(),
    );
    assert.equal(startedAt('yesterday'), null);
  });

  test('how long something has run, in short words', () => {
    assert.equal(runningFor(40_000), '40 s');
    assert.equal(runningFor(12 * 60_000), '12 min');
    assert.equal(runningFor(2 * 3_600_000 + 5), '2 h');
    assert.equal(runningFor(26 * 3_600_000), '1 day');
    assert.equal(runningFor(3 * 86_400_000), '3 days');
    assert.equal(runningFor(-5), '0 s');
  });

  test('each line of the table, programs with spaces kept whole', () => {
    const rows = readPsTable(PS_TABLE);
    assert.equal(rows.length, 13);
    assert.deepEqual(rows[4], {
      pid: 615,
      ppid: 612,
      uid: 501,
      started: '2026-12-13T09:00:01',
      program:
        '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)',
    });
    assert.equal(rows[0].uid, 0);
  });

  test('lines that can’t be read are left out', () => {
    const rows = readPsTable(
      [
        'garbage',
        '  12   1  501 Sat Dec 13 10:00:00 2026',
        '  -4   1  501 Sat Dec 13 10:00:00 2026 /bin/x',
        '  13   1  501 Sat Foo 13 10:00:00 2026 /bin/x',
        '  14   1  501 Sat Dec 13 10:00:00 2026 /bin/ok',
      ].join('\n'),
    );
    assert.deepEqual(
      rows.map((row) => row.pid),
      [14],
    );
  });

  test('a program’s name, its app, and whether it is the app’s own', () => {
    assert.equal(programName('-zsh'), 'zsh');
    assert.equal(programName('/usr/sbin/cupsd'), 'cupsd');
    assert.equal(
      programName(
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      ),
      'Google Chrome',
    );
    // A title a program gave itself, which may be its whole command line.
    assert.equal(programName('npm exec serve --token=secret'), 'npm');
    assert.equal(programName('postgres: writer process'), 'postgres');
    assert.equal(programName('node'), 'node');
    assert.equal(
      appIn(
        '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper',
      ),
      'Visual Studio Code',
    );
    assert.equal(appIn('/usr/bin/python3'), null);
    // Tools an app or a framework carries aren't the app.
    for (const tool of [
      '/opt/homebrew/Cellar/python@3.13/3.13.1/Frameworks/Python.framework/Versions/3.13/Resources/Python.app/Contents/MacOS/Python',
      '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
      '/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python',
    ]) {
      assert.equal(appIn(tool), null, tool);
      assert.equal(isAppProgram(tool), false, tool);
    }
    assert.equal(
      isAppProgram('/Applications/Safari.app/Contents/MacOS/Safari'),
      true,
    );
    assert.equal(
      isAppProgram(
        '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper',
      ),
      false,
    );
    assert.equal(
      isAppProgram('/Applications/Safari.app/Contents/Helpers/x'),
      false,
    );
    assert.equal(isAppProgram('Safari'), false);
  });
});

describe('scripts', () => {
  test('the script a program runs is named, by its file name only', () => {
    assert.equal(scriptOf('node', 'node server.js --port 3000'), 'server.js');
    assert.equal(
      scriptOf(
        '/Users/someone/.nvm/bin/node',
        '/Users/someone/.nvm/bin/node /Users/someone/web/node_modules/.bin/next dev',
      ),
      'next',
    );
    assert.equal(
      scriptOf('/usr/bin/python3', '/usr/bin/python3 -m http.server 8000'),
      'http.server',
    );
    assert.equal(
      scriptOf('node', 'node --require ./setup.js --inspect app.mjs'),
      'app.mjs',
    );
    assert.equal(
      scriptOf('/opt/homebrew/bin/deno', 'deno run --allow-net main.ts'),
      'main.ts',
    );
    assert.equal(scriptOf('java', 'java -Xmx2g -jar build/app.jar'), 'app.jar');
    assert.equal(scriptOf('ruby', 'ruby bin/rails server'), 'rails');
  });

  test('a script whose path has spaces is named whole', () => {
    assert.equal(
      scriptOf('node', 'node /Users/someone/My Projects/site/server.js'),
      'server.js',
    );
  });

  test('a program that runs no script, or code given inline, has none', () => {
    assert.equal(scriptOf('/usr/sbin/cupsd', '/usr/sbin/cupsd -l'), null);
    assert.equal(scriptOf('node', 'node -e "console.log(1)"'), null);
    assert.equal(scriptOf('sh', 'sh -c "sleep 5"'), null);
    assert.equal(scriptOf('node', 'node'), null);
    assert.equal(scriptOf('node', 'node --inspect'), null);
  });

  test('what doesn’t read as a file name is never kept', () => {
    assert.equal(scriptOf('node', 'node PASSWORD=abc'), null);
    assert.equal(scriptOf('node', 'node "x y"'), null);
  });
});

describe('the processes', () => {
  const processes = readProcesses(PS_TABLE, PS_ARGS, [
    '/Applications/Offlane.app',
  ]);
  const of = (pid: number) => {
    const found = processes.find((one) => one.pid === pid);
    assert.ok(found);
    return found;
  };

  test('which run in a terminal’s window, and none that has ended', () => {
    const inTerminal = processes
      .filter(({ terminal }) => terminal)
      .map(({ pid }) => pid);
    assert.deepEqual(inTerminal, [701, 702, 800, 801, 900, 910]);
    assert.ok(!processes.some(({ pid }) => pid === 1010));
  });

  test('each one with what may be shown of it', () => {
    assert.deepEqual(of(800), {
      pid: 800,
      ppid: 702,
      uid: 501,
      started: '2026-12-13T11:35:00',
      name: 'node',
      app: null,
      isApp: false,
      script: 'next',
      folder: null,
      terminal: true,
      system: false,
      own: false,
    });
    assert.equal(of(801).script, 'start-server.js');
    assert.equal(of(910).script, 'http.server');
    assert.equal(of(900).script, null);
    assert.equal(of(702).name, 'zsh');
  });

  test('apps, their helpers, macOS’s own and Offlane’s', () => {
    assert.equal(of(612).app, 'Visual Studio Code');
    assert.equal(of(612).isApp, true);
    assert.equal(of(615).app, 'Visual Studio Code');
    assert.equal(of(615).isApp, false);
    assert.equal(of(401).system, true);
    assert.equal(of(482).system, true);
    assert.equal(of(1).system, true);
    assert.equal(of(700).system, true);
    assert.equal(of(910).system, false);
    assert.equal(of(950).own, true);
    assert.equal(of(612).own, false);
  });

  test('nothing of a command line but a script’s name is kept', () => {
    const kept = JSON.stringify(processes);
    for (const secret of ['hunter2', 'token', 'secret', '--port', '-D']) {
      assert.ok(!kept.includes(secret), secret);
    }
  });

  test('without the command lines, there are no scripts', () => {
    const bare = readProcesses(PS_TABLE, null);
    assert.ok(bare.every((one) => one.script === null && !one.own));
  });

  test('what a process is called in a list', () => {
    assert.equal(shownName(of(612)), 'Visual Studio Code');
    assert.equal(shownName(of(615)), 'Code Helper (Plugin)');
    assert.equal(shownName(of(800)), 'next');
    assert.equal(shownName(of(900)), 'postgres');
    // A package manager's own script goes by the manager's name.
    for (const [script, name] of [
      ['npm-cli.js', 'npm'],
      ['npx-cli.js', 'npx'],
      ['yarn.js', 'yarn'],
      ['pnpm.cjs', 'pnpm'],
    ]) {
      assert.equal(shownName({ ...of(800), script }), name);
    }
  });
});

describe('folders', () => {
  test('only where each is, and its name', () => {
    const folders = readFolders(
      [
        'p800',
        'fcwd',
        'n/Users/someone/web',
        'p801',
        'fcwd',
        'n/Users/someone/My Projects/offlane web',
        'p802',
        'fcwd',
        'n/',
        'pnope',
        'n/Users/someone/elsewhere',
        '',
      ].join('\n'),
    );
    assert.deepEqual(
      [...folders],
      [
        [800, 'web'],
        [801, 'offlane web'],
      ],
    );
  });

  test('lsof is asked only where each is, for at most so many', () => {
    assert.deepEqual(folderArgs([800, 801, 800, -1, 1.5]), [
      '-nP',
      '-a',
      '-d',
      'cwd',
      '-p',
      '800,801',
      '-F',
      'pn',
    ]);
    const many = Array.from({ length: 500 }, (_, at) => at + 1);
    assert.equal(folderArgs(many)[5].split(',').length, MAX_FOLDER_PIDS);
  });
});

/** A runner that answers from fixed texts, and notes what it was asked. */
function fakeRun(answers: Record<string, ProgramOutput | Error>) {
  const asked: string[] = [];
  const run: RunProgram = async (file, args, options) => {
    assert.ok(options.timeoutMs > 0 && options.maxBytes > 0);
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

describe('reading them', () => {
  test('ps twice, and lsof only for the folders asked for', async () => {
    const { run, asked } = fakeRun({
      '/bin/ps -axww -o pid=,ppid=': { stdout: PS_TABLE, code: 0 },
      '/bin/ps -axww -o pid=,args=': { stdout: PS_ARGS, code: 0 },
      '/usr/sbin/lsof': {
        stdout: 'p800\nfcwd\nn/Users/someone/web\n',
        code: 1,
      },
    });
    const processes = new Processes({
      run,
      ownApps: () => ['/Applications/Offlane.app'],
    });
    const all = await processes.withFolders((one) => one.pid === 800);
    assert.equal(all.find((one) => one.pid === 800)?.folder, 'web');
    assert.equal(all.find((one) => one.pid === 801)?.folder, null);
    assert.equal(all.find((one) => one.pid === 950)?.own, true);
    assert.deepEqual(asked.at(-1), '/usr/sbin/lsof -nP -a -d cwd -p 800 -F pn');
  });

  test('without scripts, no command line is read', async () => {
    const { run, asked } = fakeRun({
      '/bin/ps -axww -o pid=,ppid=': { stdout: PS_TABLE, code: 0 },
    });
    const all = await new Processes({ run }).list({ scripts: false });
    assert.equal(all.length, 13);
    assert.equal(asked.length, 1);
  });

  test('command lines that can’t be read only leave the scripts out', async () => {
    const { run } = fakeRun({
      '/bin/ps -axww -o pid=,ppid=': { stdout: PS_TABLE, code: 0 },
      '/bin/ps -axww -o pid=,args=': new Error('ps didn’t finish (too slow)'),
    });
    const all = await new Processes({ run }).list();
    assert.ok(all.every((one) => one.script === null));
  });

  test('a table that can’t be read is a failure, said plainly', async () => {
    const { run } = fakeRun({
      '/bin/ps -axww -o pid=,ppid=': { stdout: '', code: 1 },
      '/bin/ps -axww -o pid=,args=': { stdout: '', code: 1 },
    });
    await assert.rejects(new Processes({ run }).list(), {
      message: 'The processes couldn’t be read',
    });
  });

  test('folders that can’t be read are none, and none are asked for none', async () => {
    const { run, asked } = fakeRun({
      '/usr/sbin/lsof': new Error('lsof didn’t finish (too slow)'),
    });
    const processes = new Processes({ run });
    assert.equal((await processes.folders([800])).size, 0);
    assert.equal((await processes.folders([])).size, 0);
    assert.equal(asked.length, 1);
  });
});

describe('the runner', () => {
  const node = process.execPath;
  const limits = { timeoutMs: 10_000, maxBytes: 1024 * 1024 };

  test('runs a program by its path, its arguments as they are', async () => {
    const out = await runProgram(
      node,
      [
        '-e',
        'process.stdout.write(JSON.stringify(process.argv.slice(1)))',
        '$(echo hi)',
        'a b;c',
      ],
      limits,
    );
    assert.equal(out.code, 0);
    assert.deepEqual(JSON.parse(out.stdout), ['$(echo hi)', 'a b;c']);
  });

  test('in the C locale, and with nothing else of the core’s settings', async () => {
    process.env.OFFLANE_TEST_SECRET = 'x';
    try {
      const out = await runProgram(
        node,
        [
          '-e',
          'process.stdout.write(JSON.stringify([process.env.LC_ALL, process.env.OFFLANE_TEST_SECRET ?? null]))',
        ],
        limits,
      );
      assert.deepEqual(JSON.parse(out.stdout), ['C', null]);
    } finally {
      delete process.env.OFFLANE_TEST_SECRET;
    }
  });

  test('an exit status is an answer, with what was printed', async () => {
    const out = await runProgram(
      node,
      ['-e', 'process.stdout.write("half"); process.exit(1)'],
      limits,
    );
    assert.deepEqual(out, { stdout: 'half', code: 1 });
  });

  test('only by a full path', async () => {
    await assert.rejects(runProgram('node', ['-e', '1'], limits), {
      message: 'A program is only run by its full path',
    });
  });

  test('one too slow is stopped, and what it printed isn’t said', async () => {
    await assert.rejects(
      runProgram(
        node,
        ['-e', 'process.stdout.write("hunter2"); setTimeout(() => {}, 60000)'],
        { timeoutMs: 300, maxBytes: 1024 },
      ),
      (error: Error) => {
        assert.match(error.message, /too slow/);
        assert.ok(!error.message.includes('hunter2'));
        return true;
      },
    );
  });

  test('one that prints too much is stopped', async () => {
    await assert.rejects(
      runProgram(node, ['-e', 'process.stdout.write("x".repeat(5000))'], {
        timeoutMs: 10_000,
        maxBytes: 1000,
      }),
      /too much output/,
    );
  });

  test('one that isn’t there is a failure', async () => {
    await assert.rejects(
      runProgram('/nonexistent/program', [], limits),
      /ENOENT/,
    );
  });
});
