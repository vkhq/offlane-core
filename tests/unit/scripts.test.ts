import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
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
import {
  scriptFallbackItemId,
  scriptIdOf,
  scriptTemplate,
} from '../../shared/launcher/scripts';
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
  offlane = false,
  found,
}: {
  timeoutMs?: number;
  watch?: () => never;
  /** Whether the folder is the scripts folder of an Offlane folder. */
  offlane?: boolean;
  found?: (listed: readonly { id: string; file: string }[]) => void;
} = {}) {
  const top = path.join(root, String((dirs += 1)));
  const offlaneFolder = path.join(top, 'Offlane');
  const folder = offlane ? path.join(offlaneFolder, 'support', 'scripts') : top;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  const approvals = new Map<string, string>();
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  const calls: string[] = [];
  const state = { visible: true, folder: folder as string | null };
  /** What inline scripts said, as the face is told. */
  const said: Record<string, string>[] = [];
  /** What waits to run an inline script again: never by the clock here. */
  const waits: { call: () => void; ms: number; cleared: boolean }[] = [];
  const scripts = new ScriptCommands({
    folder: () => state.folder,
    home: () => root,
    offlaneFolder: () => offlaneFolder,
    ...(found && { found }),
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
    said: (subtitles) => void said.push(subtitles),
    timers: {
      set: (call, ms) => {
        const wait = { call, ms, cleared: false };
        waits.push(wait);
        return wait;
      },
      clear: (wait) => {
        (wait as { cleared: boolean }).cleared = true;
      },
    },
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
  /** What a listed script's row says under its title. */
  const subtitleOf = (title: string) =>
    scripts.search(title).find(({ item }) => item.title === title)?.item
      .subtitle;
  /** Those still waiting to run an inline script again. */
  const waiting = () => waits.filter(({ cleared }) => !cleared);
  return {
    folder,
    scripts,
    views,
    patches,
    calls,
    state,
    said,
    waits,
    waiting,
    subtitleOf,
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

/** An inline script that says how many times it has run. */
const counter = (title: string, extra = '') =>
  `#!/bin/sh\n# @offlane.title ${title}\n# @offlane.mode inline\n${extra}\necho x >> "$0.count"\necho "run $(wc -l < "$0.count" | tr -d ' ')"\n`;

/** Waits up to three seconds for something to be so. */
async function until(so: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 150; tries += 1) {
    if (so()) return;
    await wait(20);
  }
  assert.fail(`never ${what}`);
}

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

  test('ids are hashes of their place, the same each time', async () => {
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

describe('an inline script', () => {
  test('↵ runs it and its last line is in its row, with no note; the face is told', async () => {
    const {
      scripts,
      write,
      approveAndRun,
      run,
      subtitleOf,
      said,
      idOf,
      calls,
    } = await setUp();
    write('tick.sh', counter('Ticker'));
    await scripts.sync();
    assert.equal(subtitleOf('Ticker'), 'Script');
    assert.deepEqual(await approveAndRun('Ticker'), {
      kind: 'done',
      hide: false,
    });
    assert.equal(subtitleOf('Ticker'), 'run 1');
    const itemId = `script:${idOf('Ticker')}`;
    assert.deepEqual(said, [{ [itemId]: 'run 1' }]);
    assert.deepEqual(await run('Ticker'), { kind: 'done', hide: false });
    assert.deepEqual(said.at(-1), { [itemId]: 'run 2' });
    assert.ok(calls.includes(`learn ${itemId}`));
  });

  test('once approved, it is run as the launcher shows, once each show', async () => {
    const { scripts, write, approveAndRun, subtitleOf, calls, waiting } =
      await setUp();
    write('tick.sh', counter('Ticker'));
    await scripts.sync();
    await approveAndRun('Ticker');
    const learnt = calls.filter((call) => call.startsWith('learn')).length;
    scripts.clear();
    scripts.shown();
    await until(() => subtitleOf('Ticker') === 'run 2', 'run as it showed');
    // Read again in the same show, it isn't run again; and nothing waits.
    await scripts.scan();
    await wait(150);
    assert.equal(subtitleOf('Ticker'), 'run 2');
    assert.equal(waiting().length, 0);
    scripts.clear();
    // What it said is kept for the next show, and then read again.
    assert.equal(subtitleOf('Ticker'), 'run 2');
    scripts.shown();
    await until(() => subtitleOf('Ticker') === 'run 3', 'run the next show');
    // Nobody asked for those runs: nothing is learnt from them.
    assert.equal(
      calls.filter((call) => call.startsWith('learn')).length,
      learnt,
    );
  });

  test('one that asks to be refreshed is run again after that long, while the launcher shows', async () => {
    const { scripts, write, approveAndRun, subtitleOf, waiting } =
      await setUp();
    write('tick.sh', counter('Ticker', '# @offlane.refresh 30s'));
    await scripts.sync();
    scripts.shown();
    await approveAndRun('Ticker');
    assert.deepEqual(
      waiting().map(({ ms }) => ms),
      [30_000],
    );
    waiting()[0].call();
    await until(() => subtitleOf('Ticker') === 'run 2', 'run again');
    await until(() => waiting().length === 2, 'waiting again');
  });

  test('refreshing stops when the launcher hides', async () => {
    const { scripts, write, approveAndRun, subtitleOf, waits, waiting } =
      await setUp();
    write('tick.sh', counter('Ticker', '# @offlane.refresh 10s'));
    await scripts.sync();
    scripts.shown();
    await approveAndRun('Ticker');
    assert.equal(waiting().length, 1);
    scripts.clear();
    assert.equal(waiting().length, 0);
    // Even one that fires all the same runs nothing.
    for (const { call } of waits) call();
    await wait(200);
    assert.equal(subtitleOf('Ticker'), 'run 1');
    assert.equal(scripts.isRunning(), false);
    assert.equal(waiting().length, 0);
  });

  test('one running to refresh its row is stopped as the launcher hides, and says nothing', async () => {
    const { folder, scripts, write, approveAndRun, subtitleOf, said } =
      await setUp();
    const pidFile = path.join(folder, 'pid');
    write(
      'slow.sh',
      `#!/bin/sh\n# @offlane.title Slow\n# @offlane.mode inline\nif [ -f "$0.go" ]; then echo $$ > "${pidFile}"; sleep 30; fi\necho ready\n`,
    );
    await scripts.sync();
    await approveAndRun('Slow');
    scripts.clear();
    writeFileSync(path.join(folder, 'slow.sh.go'), '');
    const told = said.length;
    scripts.shown();
    await until(() => existsSync(pidFile), 'started');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    scripts.clear();
    assert.equal(await endsSoon(pid), true);
    await until(() => !scripts.isRunning(), 'stopped');
    assert.equal(subtitleOf('Slow'), 'ready');
    assert.equal(said.length, told);
  });

  test('one that isn’t approved, or has changed since, is never run unasked', async () => {
    const { folder, scripts, write, approveAndRun, subtitleOf } = await setUp();
    const file = write('tick.sh', counter('Ticker'));
    await scripts.sync();
    scripts.shown();
    await wait(200);
    assert.equal(existsSync(`${file}.count`), false);
    await approveAndRun('Ticker');
    assert.equal(subtitleOf('Ticker'), 'run 1');
    scripts.clear();
    writeFileSync(
      file,
      `${counter('Ticker')}echo changed > "${folder}/proof"\n`,
    );
    await scripts.scan();
    scripts.shown();
    await until(() => subtitleOf('Ticker') === 'Script', 'forgotten');
    await wait(150);
    assert.equal(existsSync(path.join(folder, 'proof')), false);
    assert.equal(readFileSync(`${file}.count`, 'utf8'), 'x\n');
  });

  test('one that fails says so in its row, and in a note when the person ran it', async () => {
    const { scripts, write, approveAndRun, subtitleOf } = await setUp();
    write(
      'bad.sh',
      '#!/bin/sh\n# @offlane.title Bad\n# @offlane.mode inline\necho no >&2\nexit 3\n',
    );
    await scripts.sync();
    assert.equal(
      toastOf(await approveAndRun('Bad')),
      'Bad failed (exit code 3): no',
    );
    assert.equal(subtitleOf('Bad'), 'Couldn’t refresh');
  });

  test('its row holds one plain line, cut short', async () => {
    const { scripts, write, approveAndRun, subtitleOf } = await setUp();
    write(
      'long.sh',
      `#!/bin/sh\n# @offlane.title Long\n# @offlane.mode inline\nprintf '\\033[31m%s\\033[0m\\n' "${'y'.repeat(200)}"\n`,
    );
    await scripts.sync();
    await approveAndRun('Long');
    assert.equal(subtitleOf('Long'), 'y'.repeat(80));
  });

  test('only the first ten are kept fresh', async () => {
    const { scripts, write, approvals, folder } = await setUp();
    for (let index = 0; index < 12; index += 1) {
      write(`t${String(index).padStart(2, '0')}.sh`, counter(`Tick ${index}`));
    }
    await scripts.sync();
    // Approved as they are, as if each had been run before.
    for (let index = 0; index < 12; index += 1) {
      const file = path.join(folder, `t${String(index).padStart(2, '0')}.sh`);
      approvals.set(
        file,
        createHash('sha256').update(readFileSync(file)).digest('hex'),
      );
    }
    scripts.shown();
    await until(
      () => existsSync(path.join(folder, 't09.sh.count')),
      'run the tenth',
    );
    await until(() => !scripts.isRunning(), 'done');
    await wait(100);
    assert.equal(existsSync(path.join(folder, 't10.sh.count')), false);
    assert.equal(existsSync(path.join(folder, 't11.sh.count')), false);
  });

  test('turned off, what they said is forgotten and nothing waits', async () => {
    const {
      folder,
      scripts,
      write,
      approveAndRun,
      state,
      waiting,
      subtitleOf,
    } = await setUp();
    write('tick.sh', counter('Ticker', '# @offlane.refresh 10s'));
    await scripts.sync();
    scripts.shown();
    await approveAndRun('Ticker');
    assert.equal(waiting().length, 1);
    state.folder = null;
    await scripts.sync();
    assert.equal(waiting().length, 0);
    state.folder = folder;
    await scripts.sync();
    assert.equal(subtitleOf('Ticker'), 'Script');
  });
});

describe('a script offered for what was typed', () => {
  const taker = (title: string, extra = '# @offlane.fallback true') =>
    `#!/bin/sh\n# @offlane.title ${title}\n${extra}\necho "got $# <$1>"\n`;

  /** Asks for a row's Open as the page does. */
  const open = (
    scripts: ScriptCommands,
    itemId: string,
    query: string,
  ): Promise<RunResult> => {
    const checked = checkRunRequest(
      { itemId, action: 'open', query },
      new Set(),
      { has: (id) => scripts.has(id) },
    );
    assert.ok(checked?.kind === 'fallback', 'refused');
    return scripts.runTyped(checked.itemId, checked.query);
  };

  test('only those that ask are listed, by name, five at most', async () => {
    const { scripts, write } = await setUp();
    write('a.sh', taker('Alpha', ''));
    for (const name of ['b', 'c', 'd', 'e', 'f', 'g']) {
      write(`${name}.sh`, taker(`Take ${name}`));
    }
    await scripts.sync();
    const rows = scripts.fallbacks();
    assert.deepEqual(
      rows.map(({ title }) => title),
      ['Take b', 'Take c', 'Take d', 'Take e', 'Take f'],
    );
    for (const row of rows) {
      assert.equal(row.source, 'fallback');
      assert.equal(row.subtitle, 'Script');
      assert.deepEqual(row.actions, ['open']);
      assert.match(row.id, /^fallback:script:[0-9a-f]{32}$/);
    }
  });

  test('↵ gives it what was typed as its one argument, once trusted, and learns nothing', async () => {
    const { scripts, write, calls } = await setUp();
    write('t.sh', taker('Take'));
    await scripts.sync();
    const [row] = scripts.fallbacks();
    const asked = await open(scripts, row.id, ' two  words; $(id) ');
    assert.equal(asked.kind === 'done' && asked.confirm, true);
    assert.match(toastOf(asked), /^“t\.sh” is new/);
    const done = await open(scripts, row.id, ' two  words; $(id) ');
    assert.equal(toastOf(done), 'got 1 <two words; $(id)>');
    assert.deepEqual(
      calls.filter((call) => call.startsWith('learn')),
      [],
    );
  });

  test('refused: one that doesn’t ask to be, one not listed this show, and nothing typed', async () => {
    const { scripts, write, idOf } = await setUp();
    write('t.sh', taker('Take'));
    write('p.sh', taker('Plain', ''));
    await scripts.sync();
    const [row] = scripts.fallbacks();
    const plain = scriptFallbackItemId(idOf('Plain'));
    // Its own row was handed out, but not one for what was typed.
    assert.equal(scripts.has(plain), false);
    assert.equal(
      checkRunRequest(
        { itemId: plain, action: 'open', query: 'x' },
        new Set(),
        {
          has: (id) => scripts.has(id),
        },
      ),
      null,
    );
    await assert.rejects(
      scripts.runTyped(plain, 'x'),
      /Plain isn’t offered for what is typed/,
    );
    await assert.rejects(open(scripts, row.id, '   '), /Type something first/);
    await assert.rejects(
      scripts.runTyped(scriptFallbackItemId('0'.repeat(32)), 'x'),
      /isn’t there any more/,
    );
    // The panel hid: the row handed out before can't be run.
    scripts.clear();
    assert.equal(scripts.has(row.id), false);
  });
});

describe('a new script', () => {
  test('is written from the template, the person’s alone, and listed', async () => {
    const { folder, scripts, approveAndRun } = await setUp();
    await scripts.sync();
    const file = await scripts.create();
    assert.equal(file, path.join(folder, 'my-script.sh'));
    assert.equal(readFileSync(file, 'utf8'), scriptTemplate());
    assert.equal(statSync(file).mode & 0o777, 0o700);
    assert.equal(
      toastOf(await approveAndRun('My Script')),
      'Hello from My Script',
    );
  });

  test('never over a file that is there: the next name, and title, instead', async () => {
    const { folder, scripts, write } = await setUp();
    write('my-script.sh', 'mine\n', 0o600);
    symlinkSync(
      path.join(root, 'elsewhere'),
      path.join(folder, 'my-script-2.sh'),
    );
    await scripts.sync();
    const file = await scripts.create();
    assert.equal(file, path.join(folder, 'my-script-3.sh'));
    assert.equal(
      readFileSync(path.join(folder, 'my-script.sh'), 'utf8'),
      'mine\n',
    );
    assert.equal(existsSync(path.join(root, 'elsewhere')), false);
    assert.equal(scripts.search('My Script')[0]?.item.title, 'My Script 3');
  });

  test('refused while script commands are off, or nothing in the folder would run', async () => {
    const { folder, scripts, state } = await setUp();
    await scripts.sync();
    chmodSync(folder, 0o777);
    await scripts.scan();
    await assert.rejects(scripts.create(), /Others can change/);
    chmodSync(folder, 0o700);
    state.folder = null;
    await scripts.sync();
    await assert.rejects(
      scripts.create(),
      /Turn on script commands in Settings › Launcher first/,
    );
    assert.deepEqual(readdirSync(folder), []);
  });
});

describe('scripts in the Offlane folder', () => {
  test('one that lost its executable mark is listed, and gets it back only once approved', async () => {
    const { scripts, write, run, calls } = await setUp({ offlane: true });
    const file = write('copied.sh', script('Copied', 'echo copied'), 0o600);
    await scripts.sync();
    const first = await run('Copied');
    assert.match(
      toastOf(first),
      /^“copied\.sh” is new: press ↵ again to trust it and run it$/,
    );
    // Asked about, not approved: no mark yet.
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(toastOf(await run('Copied')), 'copied');
    assert.equal(calls[0], 'approve copied.sh');
    assert.equal(statSync(file).mode & 0o777, 0o700);
  });

  test('approved, then its mark taken away, it is asked about again before running', async () => {
    const { scripts, write, run, approveAndRun } = await setUp({
      offlane: true,
    });
    const file = write('tidy.sh', script('Tidy', 'echo tidy'));
    await scripts.sync();
    await approveAndRun('Tidy');
    chmodSync(file, 0o600);
    // A hotkey never gives it back.
    await assert.rejects(run('Tidy', true), /Run Tidy from the launcher first/);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const asked = await run('Tidy');
    assert.match(
      toastOf(asked),
      /“tidy\.sh” isn’t marked to run: press ↵ again/,
    );
    assert.equal(toastOf(await run('Tidy')), 'tidy');
    assert.equal(statSync(file).mode & 0o777, 0o700);
  });

  test('only its owner’s mark is given; nothing others could use', async () => {
    const { scripts, write, approveAndRun } = await setUp({ offlane: true });
    const file = write('plain.sh', script('Plain', 'echo plain'), 0o400);
    await scripts.sync();
    assert.equal(toastOf(await approveAndRun('Plain')), 'plain');
    assert.equal(statSync(file).mode & 0o7777, 0o500);
  });

  test('an inline one without its mark is never run unasked', async () => {
    const { scripts, write, said, approvals } = await setUp({ offlane: true });
    const file = write('clock.sh', counter('Clock'), 0o600);
    await scripts.sync();
    approvals.set(
      file,
      createHash('sha256').update(readFileSync(file)).digest('hex'),
    );
    scripts.shown();
    await wait(300);
    assert.equal(existsSync(`${file}.count`), false);
    assert.deepEqual(said, []);
  });

  test('anywhere else, one without its mark isn’t listed, as before', async () => {
    const { scripts, write, titles } = await setUp();
    write('copied.sh', script('Copied', 'echo copied'), 0o600);
    await scripts.sync();
    assert.deepEqual(titles(), []);
  });

  test('its id comes from its place in the Offlane folder, wherever that is', async () => {
    const one = await setUp({ offlane: true });
    const two = await setUp({ offlane: true });
    one.write('a.sh', script('Alpha', 'echo a'));
    two.write('a.sh', script('Alpha', 'echo a'));
    await one.scripts.sync();
    await two.scripts.sync();
    assert.equal(one.idOf('Alpha'), two.idOf('Alpha'));
  });

  test('what is listed is told, by id and where it really is', async () => {
    const listed: (readonly { id: string; file: string }[])[] = [];
    const { folder, write, idOf, scripts } = await setUp({
      found: (each) => void listed.push(each),
    });
    write('a.sh', script('Alpha', 'echo a'));
    await scripts.sync();
    assert.deepEqual(listed.at(-1), [
      { id: idOf('Alpha'), file: path.join(folder, 'a.sh') },
    ]);
  });
});
