import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { readShellPath, stopShellReads } from '../../src/engine/external';

describe('the PATH of the person’s shell', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'offlane-shell-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const shell = (name: string, script: string) => {
    const file = path.join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
    return file;
  };

  test('read, whatever else it prints', async () => {
    const file = shell('talks', 'echo hello; PATH=/one:/two; eval "$2"');
    assert.deepEqual(await readShellPath(file), ['/one', '/two']);
  });

  test('a shell that signals its whole process group stops only itself', async () => {
    const file = shell(
      'signals',
      "printf '__OFFLANE_PATH__/one__OFFLANE_PATH__'; kill -TERM 0; sleep 1",
    );
    assert.deepEqual(await readShellPath(file), ['/one']);
    // Still here to say so: the signal never reached this process.
    assert.ok(process.pid > 0);
  });

  test('a shell that hangs and ignores being stopped doesn’t hold it up', async () => {
    const file = shell('hangs', "trap '' TERM; sleep 20 & wait; exec sleep 20");
    const began = Date.now();
    assert.deepEqual(await readShellPath(file, 300), []);
    assert.ok(Date.now() - began < 5000);
  });

  test('a shell still being read is killed when the process ends', () => {
    const pidFile = path.join(dir, 'pid');
    const file = shell('waits', `echo $$ > '${pidFile}'; exec sleep 30`);
    const source = path.resolve(__dirname, '../../src/engine/external.ts');
    // A process that starts reading, then ends before the shell answers.
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        `import(${JSON.stringify(source)}).then((m) => {
          const readShellPath = m.readShellPath ?? m.default.readShellPath;
          void readShellPath(${JSON.stringify(file)}, 20000);
          const wait = () => {
            try { if (require('node:fs').readFileSync(${JSON.stringify(pidFile)}, 'utf8').trim()) process.exit(0); else throw 0; }
            catch { setTimeout(wait, 20); }
          };
          wait();
        })`,
      ],
      { timeout: 10_000 },
    );
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(pid > 0);
    let alive = true;
    for (let tries = 0; tries < 50 && alive; tries += 1) {
      try {
        process.kill(pid, 0);
        execFileSync('sleep', ['0.05']);
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, 'the shell is gone with the process');
  });

  const gone = (pid: number) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  /** Whether a shell's number is in its file yet, not only the file. */
  const written = (file: string) =>
    existsSync(file) && readFileSync(file, 'utf8').endsWith('\n');
  const until = async (check: () => boolean, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (check()) return true;
      await new Promise((done) => setTimeout(done, 25));
    }
    return check();
  };

  test('a shell too slow is hung up first, so what it started can clean up', async () => {
    const lock = path.join(dir, 'lock');
    const file = shell(
      'locks',
      `touch '${lock}'; trap "rm -f '${lock}'; exit 0" HUP; sleep 20 & wait`,
    );
    const read = readShellPath(file, 1500);
    assert.ok(await until(() => existsSync(lock), 1400), 'it took its lock');
    assert.deepEqual(await read, []);
    assert.ok(await until(() => !existsSync(lock), 3000), 'its lock is gone');
  });

  test('a shell that ignores being hung up is killed a moment later', async () => {
    const pidFile = path.join(dir, 'stubborn-pid');
    const file = shell(
      'stubborn',
      `trap '' HUP TERM; echo $$ > '${pidFile}'; while :; do sleep 0.05; done`,
    );
    const read = readShellPath(file, 1500);
    assert.ok(await until(() => written(pidFile), 1400), 'it started');
    assert.deepEqual(await read, []);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(await until(() => gone(pid), 4000), 'it is gone');
  });

  test('stopping ends a shell still being read', async () => {
    const pidFile = path.join(dir, 'reading-pid');
    const file = shell('reading', `echo $$ > '${pidFile}'; exec sleep 30`);
    const reading = readShellPath(file, 20_000);
    assert.ok(await until(() => written(pidFile), 3000));
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    await stopShellReads();
    assert.ok(await until(() => gone(pid), 3000), 'it is gone');
    assert.deepEqual(await reading, []);
  });

  test('stopping kills a shell that ignores being hung up', async () => {
    const pidFile = path.join(dir, 'deaf-pid');
    const file = shell(
      'deaf',
      `trap '' HUP TERM; echo $$ > '${pidFile}'; while :; do sleep 0.05; done`,
    );
    const reading = readShellPath(file, 20_000);
    assert.ok(await until(() => written(pidFile), 3000));
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    const began = Date.now();
    await stopShellReads();
    assert.ok(Date.now() - began < 3000);
    assert.ok(await until(() => gone(pid), 2000), 'it is gone');
    assert.deepEqual(await reading, []);
  });

  test('a shell hung up for being slow is still killed if the process ends first', () => {
    const pidFile = path.join(dir, 'late-pid');
    const file = shell(
      'late',
      `trap '' HUP TERM; echo $$ > '${pidFile}'; while :; do sleep 0.05; done`,
    );
    const source = path.resolve(__dirname, '../../src/engine/external.ts');
    // A process whose read times out, and which ends at once after.
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        `import(${JSON.stringify(source)}).then((m) => {
          const readShellPath = m.readShellPath ?? m.default.readShellPath;
          readShellPath(${JSON.stringify(file)}, 800).then(() => process.exit(0));
        })`,
      ],
      { timeout: 10_000 },
    );
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    let alive = true;
    for (let tries = 0; tries < 60 && alive; tries += 1) {
      try {
        process.kill(pid, 0);
        execFileSync('sleep', ['0.05']);
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, 'the shell is gone with the process');
  });

  test('the shell isn’t given the terminal’s session to save', async () => {
    const seen = path.join(dir, 'seen');
    const file = shell(
      'session',
      `echo "[$TERM_PROGRAM][$TERM_SESSION_ID]" > '${seen}'; PATH=/one; eval "$2"`,
    );
    const was = [process.env.TERM_PROGRAM, process.env.TERM_SESSION_ID];
    process.env.TERM_PROGRAM = 'Apple_Terminal';
    process.env.TERM_SESSION_ID = 'w0t0p0:1';
    try {
      assert.deepEqual(await readShellPath(file), ['/one']);
    } finally {
      if (was[0] === undefined) delete process.env.TERM_PROGRAM;
      else process.env.TERM_PROGRAM = was[0];
      if (was[1] === undefined) delete process.env.TERM_SESSION_ID;
      else process.env.TERM_SESSION_ID = was[1];
    }
    assert.equal(readFileSync(seen, 'utf8').trim(), '[][]');
  });
});
