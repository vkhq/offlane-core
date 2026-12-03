import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  SCRIPT_PATH,
  ScriptCommands,
} from '../../src/launcher/features/scripts';
import { Views } from '../../src/launcher/views';
import { checkRunRequest } from '../../shared/launcher/commands';
import { scriptIdOf } from '../../shared/launcher/scripts';
import type { RunResult } from '../../shared/launcher/types';
import type {
  DetailView,
  FormView,
  ViewPatch,
} from '../../shared/launcher/views';

// Small scripts of the tests' own, run with /bin/sh in a temporary folder
// that goes when they are done.
// As it really is: macOS's is reached through a link.
const root = realpathSync(
  mkdtempSync(path.join(tmpdir(), 'launcher-scripts-')),
);
const made: ScriptCommands[] = [];
after(() => {
  for (const scripts of made) scripts.stop();
  rmSync(root, { recursive: true, force: true });
});
let dirs = 0;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether a process has ended: gone, or ended and not yet reaped, as one
 *  left by a killed parent is where nothing reaps it. */
function ended(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    return /\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}

/** Waits up to two seconds for a process to end; whether it did. */
async function endsSoon(pid: number): Promise<boolean> {
  for (let tries = 0; tries < 100; tries += 1) {
    if (ended(pid)) return true;
    await wait(20);
  }
  return false;
}

/** A folder of scripts, and the feature over it. */
async function setUp({
  timeoutMs = 5000,
  watch,
}: {
  timeoutMs?: number;
  watch?: () => never;
} = {}) {
  const folder = path.join(root, String((dirs += 1)));
  mkdirSync(folder, { mode: 0o700 });
  chmodSync(folder, 0o700);
  const approvals = new Map<string, string>();
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  const calls: string[] = [];
  const state = { visible: true, folder: folder as string | null };
  const scripts = new ScriptCommands({
    folder: () => state.folder,
    key: () => 'a test key',
    approved: (file) => approvals.get(file),
    approve: (file, hash) => {
      calls.push(`approve ${path.basename(file)}`);
      approvals.set(file, hash);
    },
    views,
    learnt: () => ({ frecency: {}, affinity: {}, aliases: {} }),
    recordUse: (itemId) => void calls.push(`learn ${itemId}`),
    hidePanel: async () => void calls.push('hide'),
    visible: () => state.visible,
    tell: (title, body) => void calls.push(`tell ${title}: ${body}`),
    timeoutMs,
    ...(watch && { watch }),
  });
  made.push(scripts);
  /** Writes a script; executable by its owner alone, unless said. */
  const write = (name: string, body: string, mode = 0o700) => {
    const file = path.join(folder, name);
    writeFileSync(file, body);
    chmodSync(file, mode);
    return file;
  };
  const titles = () => scripts.search('a').map(({ item }) => item.title);
  /** The id of the listed script with this title. */
  const idOf = (title: string) => {
    const hit = scripts.search(title).find(({ item }) => item.title === title);
    assert.ok(hit, `no script ${title}`);
    return scriptIdOf(hit.item.id) ?? '';
  };
  const run = (title: string, hotkey = false) => {
    const id = idOf(title);
    const checked = checkRunRequest(
      { itemId: `script:${id}`, action: 'run-script', query: '' },
      new Set(),
      { has: (itemId) => scripts.has(itemId) },
    );
    assert.ok(checked?.kind === 'script');
    return scripts.run(checked, { hotkey });
  };
  /** Runs it twice, as the person approving it would. */
  const approveAndRun = async (title: string) => {
    const first = await run(title);
    assert.equal(first.kind === 'done' && first.confirm, true);
    return run(title);
  };
  return {
    folder,
    scripts,
    views,
    patches,
    calls,
    state,
    approvals,
    write,
    titles,
    idOf,
    run,
    approveAndRun,
  };
}

const script = (title: string, body: string, mode = 'compact') =>
  `#!/bin/sh\n# @offlane.title ${title}\n# @offlane.mode ${mode}\n${body}\n`;

const toastOf = (result: RunResult) =>
  result.kind === 'done' ? (result.toast ?? '') : '';

describe('which scripts are listed', () => {
  test('only executable files of the person’s, in the folder itself, that say what they are', async () => {
    const { folder, scripts, write, titles } = await setUp();
    write('a.sh', script('Alpha', 'echo a'));
    write('b.sh', script('Also not run', 'echo b'), 0o600);
    write('c.sh', script('Anyone may change', 'echo c'), 0o722);
    write('d.sh', '#!/bin/sh\necho no title\n');
    write('.e.sh', script('A hidden one', 'echo e'));
    write(
      'f.sh',
      `${script('A big one', 'echo f')}#${'x'.repeat(1024 * 1024)}`,
    );
    mkdirSync(path.join(folder, 'sub'));
    writeFileSync(path.join(folder, 'sub', 'g.sh'), script('A nested one', ''));
    chmodSync(path.join(folder, 'sub', 'g.sh'), 0o700);
    // A link to a script outside, and one to a script inside.
    const outside = path.join(root, `outside-${dirs}.sh`);
    writeFileSync(outside, script('Away', 'echo away'));
    chmodSync(outside, 0o700);
    symlinkSync(outside, path.join(folder, 'h.sh'));
    symlinkSync(path.join(folder, 'a.sh'), path.join(folder, 'i.sh'));
    await scripts.sync();
    assert.deepEqual(titles(), ['Alpha']);
    assert.deepEqual(scripts.status(), { count: 1 });
  });

  test('a named pipe in the folder doesn’t hold it up', async () => {
    const { folder, scripts, write, titles } = await setUp();
    write('a.sh', script('Alpha', 'echo a'));
    execFileSync('mkfifo', [path.join(folder, 'pipe')]);
    chmodSync(path.join(folder, 'pipe'), 0o700);
    await scripts.sync();
    assert.deepEqual(titles(), ['Alpha']);
  });

  test('a file’s name is shown plain when it is asked about', async () => {
    const { scripts, write, run } = await setUp();
    write('safe\u202ehs.exe\n.sh', script('Odd Name', 'echo odd'));
    await scripts.sync();
    const asked = await run('Odd Name');
    assert.match(toastOf(asked), /^“safe hs\.exe \.sh” is new/);
  });

  test('nothing, when others can change what is in the folder', async () => {
    const { folder, scripts, write, titles } = await setUp();
    write('a.sh', script('Alpha', 'echo a'));
    chmodSync(folder, 0o777);
    await scripts.sync();
    assert.deepEqual(titles(), []);
    assert.match(scripts.status().problem ?? '', /Others can change/);
    chmodSync(folder, 0o700);
  });

  test('at most 200', async () => {
    const { scripts, write } = await setUp();
    for (let index = 0; index < 205; index += 1) {
      write(`s${String(index).padStart(3, '0')}.sh`, script(`S ${index}`, ''));
    }
    await scripts.sync();
    assert.equal(scripts.status().count, 200);
  });

  test('read again while being read, both end with it listed', async () => {
    const { scripts, write } = await setUp();
    write('one.sh', script('One', ''));
    await scripts.sync();
    write('two.sh', script('Another', ''));
    const first = scripts.scan();
    void scripts.scan();
    await first;
    assert.equal(scripts.status().count, 2);
  });

  test('read again as the folder changes, or on show if it can’t be watched', async () => {
    const watched = await setUp();
    await watched.scripts.sync();
    assert.deepEqual(watched.titles(), []);
    watched.write('a.sh', script('Added', 'echo a'));
    for (
      let tries = 0;
      tries < 200 && watched.titles().length === 0;
      tries += 1
    ) {
      await wait(50);
    }
    assert.deepEqual(watched.titles(), ['Added']);

    const unwatched = await setUp({
      watch: () => {
        throw new Error('no watching here');
      },
    });
    await unwatched.scripts.sync();
    unwatched.write('a.sh', script('Added later', 'echo a'));
    unwatched.scripts.refresh();
    await unwatched.scripts.idle();
    assert.deepEqual(unwatched.titles(), ['Added later']);
  });

  test('ids are keyed hashes of where they are, the same each time', async () => {
    const { scripts, write, idOf, folder } = await setUp();
    write('a.sh', script('Alpha', 'echo a'));
    await scripts.sync();
    const id = idOf('Alpha');
    assert.match(id, /^[0-9a-f]{32}$/);
    assert.equal(id.includes(folder), false);
    await scripts.sync();
    assert.equal(idOf('Alpha'), id);
  });
});

describe('trusting a script', () => {
  test('a new one is asked about by name; the second ↵ approves and runs it', async () => {
    const { scripts, write, run, calls } = await setUp();
    write('hello.sh', script('Hello', 'echo hi'));
    await scripts.sync();
    const first = await run('Hello');
    assert.equal(first.kind === 'done' && first.confirm, true);
    assert.match(toastOf(first), /^“hello\.sh” is new: press ↵ again/);
    assert.deepEqual(calls, []);
    const second = await run('Hello');
    assert.equal(toastOf(second), 'hi');
    assert.equal(calls[0], 'approve hello.sh');
    // Approved: it runs at once.
    assert.equal(toastOf(await run('Hello')), 'hi');
  });

  test('changed, it is asked about again; what is approved is what was shown', async () => {
    const { scripts, write, run, approveAndRun, approvals } = await setUp();
    const file = write('hello.sh', script('Hello', 'echo one'));
    await scripts.sync();
    await approveAndRun('Hello');
    write('hello.sh', script('Hello', 'echo two'));
    const asked = await run('Hello');
    assert.match(toastOf(asked), /“hello\.sh” has changed/);
    // Changed again before the second ↵: that isn't what was shown.
    write('hello.sh', script('Hello', 'echo three'));
    const again = await run('Hello');
    assert.equal(again.kind === 'done' && again.confirm, true);
    assert.equal(toastOf(await run('Hello')), 'three');
    assert.equal(approvals.size, 1);
    assert.ok(approvals.has(file));
  });

  test('a hotkey runs nothing not approved, and says to run it from the launcher', async () => {
    const { scripts, write, run, calls } = await setUp();
    write('hello.sh', script('Hello', 'touch ran'));
    await scripts.sync();
    await assert.rejects(
      run('Hello', true),
      /Run Hello from the launcher first/,
    );
    assert.deepEqual(calls, []);
  });

  test('swapped between being asked for and running, it doesn’t run', async () => {
    const { scripts, write, run, views, folder } = await setUp();
    write(
      'greet.sh',
      `#!/bin/sh\n# @offlane.title Greet\n# @offlane.argument1 {"placeholder": "Name"}\necho "hi $1"\n`,
    );
    await scripts.sync();
    await run('Greet');
    const form = await run('Greet');
    assert.equal(form.kind, 'push');
    const { viewId, view } = form as Extract<RunResult, { kind: 'push' }>;
    assert.equal((view as FormView).fields[0].label, 'Name');
    // Another file put in its place while the form is filled in.
    const other = path.join(folder, 'other');
    writeFileSync(other, '#!/bin/sh\n# @offlane.title Greet\ntouch pwned\n');
    chmodSync(other, 0o700);
    renameSync(other, path.join(folder, 'greet.sh'));
    await assert.rejects(views.submit(viewId, { arg0: 'Sam' }), /has changed/);
    assert.throws(() => readFileSync(path.join(folder, 'pwned')));
  });
});

describe('running a script', () => {
  test('as itself, no shell: its arguments as they are, in its folder, with a small environment', async () => {
    const { scripts, write, run, views, folder, patches } = await setUp();
    write(
      'show.sh',
      `#!/bin/sh\n# @offlane.title Show\n# @offlane.mode full\n# @offlane.argument1 {"placeholder": "One"}\n# @offlane.argument2 {"placeholder": "Two", "optional": true}\nprintf '[%s]\\n' "$1" "$2"\npwd\nenv | sort\n`,
    );
    await scripts.sync();
    await run('Show');
    const form = (await run('Show')) as Extract<RunResult, { kind: 'push' }>;
    const shown = (await views.submit(form.viewId, {
      arg0: 'a b; $(touch pwned) `id`',
      arg1: '',
    })) as Extract<RunResult, { kind: 'push' }>;
    assert.equal(shown.kind, 'push');
    const text = await outputOf(scripts, patches, shown.viewId);
    const lines = text.trim().split('\n');
    assert.deepEqual(lines.slice(0, 3), [
      '[a b; $(touch pwned) `id`]',
      '[]',
      folder,
    ]);
    const env = lines.slice(3).filter(
      // What the shell itself adds.
      (line) => !/^(?:PWD|_)=/.test(line),
    );
    assert.deepEqual(
      env.map((line) => line.split('=')[0]),
      ['HOME', 'LANG', 'PATH', 'SHLVL'].filter((name) =>
        env.some((line) => line.startsWith(`${name}=`)),
      ),
    );
    assert.ok(env.includes(`PATH=${SCRIPT_PATH}`));
    assert.equal(
      env.some((line) => /^(?:SECRET|NODE|npm_)/.test(line)),
      false,
    );
    assert.throws(() => readFileSync(path.join(folder, 'pwned')));
  });

  /** Waits for a full view's run to end; its text then. */
  async function outputOf(
    scripts: ScriptCommands,
    patches: ViewPatch[],
    viewId: string,
  ) {
    for (let tries = 0; tries < 100 && scripts.isRunning(); tries += 1) {
      await wait(20);
    }
    await wait(300);
    const last = patches
      .filter((patch) => patch.viewId === viewId && patch.op === 'replace')
      .at(-1);
    return last?.op === 'replace'
      ? ((last.payload as DetailView).text ?? '')
      : '';
  }

  test('full output is streamed into its view, as text', async () => {
    const { scripts, write, approveAndRun, patches } = await setUp();
    write(
      'colour.sh',
      script(
        'Colour',
        `printf '\\033[31mred\\033[0m\\n'\nsleep 0.2\nprintf '\\033]0;title\\007# Not a heading\\n'`,
        'full',
      ),
    );
    await scripts.sync();
    const shown = await approveAndRun('Colour');
    assert.equal(shown.kind, 'push');
    const view = (shown as Extract<RunResult, { kind: 'push' }>)
      .view as DetailView;
    assert.equal(view.text, '');
    for (let tries = 0; tries < 100 && scripts.isRunning(); tries += 1) {
      await wait(20);
    }
    await wait(300);
    const appended = patches
      .flatMap((patch) => (patch.op === 'append-text' ? [patch.payload] : []))
      .join('');
    assert.equal(appended, 'red\n# Not a heading\n');
    const last = patches.at(-1);
    assert.equal(last?.op, 'replace');
    const final = last?.op === 'replace' ? (last.payload as DetailView) : null;
    assert.equal(final?.text, 'red\n# Not a heading\n');
    assert.equal(final?.markdown, '');
    assert.deepEqual(final?.metadata?.[1], {
      label: 'Status',
      value: 'Finished',
    });
  });

  test('silent hides first and says the last line; compact says it in the panel', async () => {
    const { scripts, write, approveAndRun, run, calls, state } = await setUp();
    write('quiet.sh', script('Quiet', 'echo one\necho done', 'silent'));
    write('small.sh', script('Small', 'echo first\necho last'));
    await scripts.sync();
    const quiet = await approveAndRun('Quiet');
    assert.deepEqual(quiet, { kind: 'done', hide: true });
    assert.deepEqual(calls.slice(-2), ['hide', 'tell Quiet: done']);
    assert.equal(toastOf(await approveAndRun('Small')), 'last');
    // The panel went meanwhile: said another way.
    state.visible = false;
    await run('Small');
    assert.equal(calls.at(-1), 'tell Small: last');
  });

  test('what went wrong is said in plain words, with the last line of its errors', async () => {
    const { scripts, write, approveAndRun } = await setUp();
    write(
      'fails.sh',
      script('Fails', 'echo working\necho "disk is full" >&2\nexit 3'),
    );
    write('bad.sh', '#!/no/such/shell\n# @offlane.title Bad Interpreter\n');
    write('killed.sh', script('Killed', 'kill -9 $$'));
    await scripts.sync();
    assert.equal(
      toastOf(await approveAndRun('Fails')),
      'Fails failed (exit code 3): disk is full',
    );
    assert.match(
      toastOf(await approveAndRun('Bad Interpreter')),
      /the program its first line names, \/no\/such\/shell, isn’t there/,
    );
    assert.match(
      toastOf(await approveAndRun('Killed')),
      /was stopped \(SIGKILL\)/,
    );
  });

  test('after its time, it and what it started are killed, and that is said', async () => {
    const { scripts, write, approveAndRun, folder } = await setUp({
      // Long enough to have started what it starts, on a busy machine.
      timeoutMs: 1500,
    });
    write(
      'slow.sh',
      script('Slow', 'sleep 30 &\necho $! > child.pid\nsleep 30'),
    );
    await scripts.sync();
    const started = Date.now();
    const result = await approveAndRun('Slow');
    assert.ok(Date.now() - started < 5000);
    assert.match(toastOf(result), /took over/);
    const child = Number(readFileSync(path.join(folder, 'child.pid'), 'utf8'));
    assert.ok(await endsSoon(child), 'what it started is gone too');
  });

  test('what it leaves running when it ends is stopped with it', async () => {
    const { scripts, write, approveAndRun, folder } = await setUp();
    write(
      'leaves.sh',
      script('Leaves', 'sleep 30 &\necho $! > child.pid\necho bye'),
    );
    await scripts.sync();
    assert.equal(toastOf(await approveAndRun('Leaves')), 'bye');
    const child = Number(readFileSync(path.join(folder, 'child.pid'), 'utf8'));
    assert.ok(await endsSoon(child));
  });

  test('its output is kept to 1 MB, and the rest said to be dropped', async () => {
    const { scripts, write, approveAndRun } = await setUp();
    write(
      'loud.sh',
      script(
        'Loud',
        'head -c 1100000 /dev/zero | tr "\\\\0" "y"\necho\necho end',
      ),
    );
    await scripts.sync();
    const result = await approveAndRun('Loud');
    assert.match(toastOf(result), /output past 1 MB was dropped/);
  });

  test('asked twice at once, it runs once', async () => {
    const { scripts, write, approveAndRun, run, folder } = await setUp();
    write('count.sh', script('Count', 'echo x >> runs\nsleep 0.3\necho done'));
    await scripts.sync();
    await approveAndRun('Count');
    const both = await Promise.allSettled([run('Count'), run('Count')]);
    assert.deepEqual(both.map(({ status }) => status).sort(), [
      'fulfilled',
      'rejected',
    ]);
    assert.equal(readFileSync(path.join(folder, 'runs'), 'utf8'), 'x\nx\n');
  });

  test('one run of a script at a time; turning off stops what runs', async () => {
    const { scripts, write, approveAndRun, run, folder } = await setUp();
    write('long.sh', script('Long', 'echo $$ > me.pid\nsleep 30', 'full'));
    await scripts.sync();
    await approveAndRun('Long');
    await assert.rejects(run('Long'), /Long is still running/);
    for (let tries = 0; tries < 50; tries += 1) {
      try {
        readFileSync(path.join(folder, 'me.pid'));
        break;
      } catch {
        await wait(20);
      }
    }
    const pid = Number(readFileSync(path.join(folder, 'me.pid'), 'utf8'));
    scripts.stop();
    for (let tries = 0; tries < 50 && scripts.isRunning(); tries += 1) {
      await wait(20);
    }
    assert.equal(scripts.isRunning(), false);
    assert.ok(await endsSoon(pid));
    assert.equal(scripts.status().count, 0);
  });

  test('one still being checked when everything is stopped never starts', async () => {
    const { scripts, write, run, folder } = await setUp();
    write('late.sh', script('Late', 'echo started > ran\nsleep 30'));
    write('wide.sh', script('Wide', 'echo started > ran\nsleep 30', 'full'));
    await scripts.sync();
    for (const title of ['Late', 'Wide']) {
      // Approved first, as the person would.
      const first = await run(title);
      assert.equal(first.kind === 'done' && first.confirm, true);
      // Asked to run, then everything stopped (a quit) while it is read and
      // hashed again just before it would start.
      const running = run(title);
      scripts.killAll();
      const result = await running;
      if (title === 'Late') assert.match(toastOf(result), /Late was stopped/);
      else assert.equal(result.kind, 'push');
      await wait(300);
      assert.equal(existsSync(path.join(folder, 'ran')), false);
      assert.equal(scripts.isRunning(), false);
    }
  });

  test('turned off, nothing is listed or run', async () => {
    const { scripts, write, state, titles } = await setUp();
    write('a.sh', script('Alpha', 'echo a'));
    await scripts.sync();
    assert.deepEqual(titles(), ['Alpha']);
    state.folder = null;
    await scripts.sync();
    assert.deepEqual(titles(), []);
  });
});
