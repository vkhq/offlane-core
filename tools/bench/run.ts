// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's speed bench. For each checkout given, it starts that
// commit's core over the same made-up home of about half a million files
// and folders, turns the file index on and lets its first look end, then
// times searches in the files view and the main search, warm, many times
// each: the core's own time to its answer (from its trace line), the round
// trip on the socket, and, where files come after the answer, the time to
// the last of them. Then it times them again while a second look runs, in a
// core that can be asked for one. It reports what it measured; a checkout
// that can't be driven is noted, never a failure.
//
//   node --import tsx tools/bench/run.ts --work <dir> \
//     --ref before=<checkout> --ref after=<checkout> \
//     [--entries 500000] [--seed 1] [--runs 30] \
//     [--json <file>] [--markdown <file>] [--summary <file>]
//
// Each checkout must have its packages installed. The home is made once in
// <dir>/home and kept for the next run with the same seed and size; each
// core's data folder is made and removed here.

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';

import { HOME_ENTRIES, planHome, writeHome } from './home';
import {
  coreSent,
  markdown,
  type RefResult,
  rows,
  type Sample,
} from './report';
import { BenchClient } from './wire';

/** The searches timed: the files view's, then the main search's. */
export const QUERIES = ['f report', 'f pdf', 'f ', 'safari', '6ft', 'zzqx'];

/** Untimed runs of each query first, so every cache is warm. */
const WARM_RUNS = 3;
/** How long files may take to come after an answer, in a core that sends
 *  them later; the oldest waited up to 5 s for Spotlight. */
const LATER_WITHIN_MS = 6_000;
/** How long a core has to start serving. */
const START_WITHIN_MS = 120_000;
/** How long the first look may take before the bench measures anyway. */
const FIRST_LOOK_WITHIN_MS = 30 * 60_000;
/** How many second looks are started, at most, to time searches during. */
const MOST_LOOKS = 10;
/** A pause between searches, as between a person's keys. */
const BETWEEN_MS = 20;
/** The topic of files that come after an answer. */
const RESULTS_TOPIC = 'launcher:results';
/** What the core asks of its screen. */
const SCREEN_TOPIC = 'launcher:screen';
const NO_SUCH_METHOD = -32601;

interface Options {
  work: string;
  refs: { name: string; dir: string }[];
  entries: number;
  seed: number;
  runs: number;
  json?: string;
  markdown?: string;
  summary?: string;
}

/** Reads the command line; a problem is said in words. */
export function benchArgs(
  argv: readonly string[],
): Options | { problem: string } {
  const options: Options = {
    work: '',
    refs: [],
    entries: HOME_ENTRIES,
    seed: 1,
    runs: 30,
  };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) return { problem: `${flag} needs a value.` };
    const count = () => Number(value);
    switch (flag) {
      case '--work':
        options.work = path.resolve(value);
        break;
      case '--ref': {
        const at = value.indexOf('=');
        if (at <= 0) return { problem: '--ref takes <name>=<checkout>.' };
        options.refs.push({
          name: value.slice(0, at),
          dir: path.resolve(value.slice(at + 1)),
        });
        break;
      }
      case '--entries':
        options.entries = count();
        break;
      case '--seed':
        options.seed = count();
        break;
      case '--runs':
        options.runs = count();
        break;
      case '--json':
        options.json = path.resolve(value);
        break;
      case '--markdown':
        options.markdown = path.resolve(value);
        break;
      case '--summary':
        options.summary = path.resolve(value);
        break;
      default:
        return { problem: `${flag} isn’t an option of the bench.` };
    }
  }
  if (!options.work) return { problem: '--work is needed.' };
  if (options.refs.length === 0)
    return { problem: 'At least one --ref is needed.' };
  for (const [name, value] of [
    ['--entries', options.entries],
    ['--runs', options.runs],
  ] as const) {
    if (!Number.isInteger(value) || value < 1) {
      return { problem: `${name} takes a whole number above 0.` };
    }
  }
  if (!Number.isInteger(options.seed)) {
    return { problem: '--seed takes a whole number.' };
  }
  return options;
}

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Makes the home, unless the one there was made from the same seed and
 *  size. */
export async function homeFor(
  options: Pick<Options, 'work' | 'seed' | 'entries'>,
): Promise<string> {
  const home = path.join(options.work, 'home');
  const stamp = path.join(options.work, 'home.json');
  const wanted = JSON.stringify({
    seed: options.seed,
    entries: options.entries,
  });
  // The stamp is read rather than looked for, and the home made rather than
  // looked for, so that nothing is decided on what was there a moment
  // before.
  const made = await readFile(stamp, 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (made === wanted) return home;
  if (made !== null) {
    await rm(home, { recursive: true, force: true });
    await rm(stamp, { force: true });
  }
  // Only a home the bench made is ever removed: a folder of that name it
  // didn't make may be someone's own, so making it fails where it is there.
  await mkdir(home).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(
      `${home} wasn’t made by the bench; give an empty folder with --work.`,
    );
  });
  const began = performance.now();
  const plan = planHome(options.seed, options.entries);
  await writeHome(home, plan);
  // A stamp written by anything else meanwhile is not written over.
  await writeFile(stamp, wanted, { flag: 'wx' });
  console.error(
    `Made a home of ${plan.entries.length} entries in ${Math.round(
      (performance.now() - began) / 1000,
    )} s.`,
  );
  return home;
}

/** A core started for the bench, and the core's own times by trace id. */
interface Host {
  child: ChildProcess;
  socket: string;
  version: string;
  /** Whether the core keeps its file index in a process of its own. */
  indexProcess: boolean;
  sent: Map<string, number>;
  ended: Promise<void>;
}

function startHost(dir: string, home: string, data: string, secret: string) {
  // Built by scripts/build-file-index.sh beside its loader, where the
  // index's process finds it when run from source.
  const native = existsSync(path.join(dir, 'src', 'native', 'file_index.node'));
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      path.join(__dirname, 'host.ts'),
      '--root',
      dir,
      '--home',
      home,
      '--data',
      data,
    ],
    {
      cwd: dir,
      env: {
        ...process.env,
        OFFLANE_DEV_SECRET: secret,
        OFFLANE_TRACE: 'launcher',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  const sent = new Map<string, number>();
  const ended = new Promise<void>((resolve) =>
    child.once('exit', () => resolve()),
  );
  const ready = new Promise<Host>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('The core didn’t start serving in time.')),
      START_WITHIN_MS,
    );
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`The core ended before serving (exit ${code}).`));
    });
    const lines = createInterface({ input: child.stdout! });
    lines.on('line', (line) => {
      const traced = coreSent(line);
      if (traced) {
        sent.set(traced.id, traced.sent);
        return;
      }
      if (line.startsWith('bench-host ')) {
        clearTimeout(timer);
        const said = JSON.parse(line.slice('bench-host '.length)) as {
          socket: string;
          version: string;
          indexProcess: boolean;
        };
        resolve({ child, ...said, sent, ended });
      }
    });
  });
  return { ready, native, child, ended };
}

async function stopHost(child: ChildProcess, ended: Promise<void>) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const killed = setTimeout(() => child.kill('SIGKILL'), 15_000);
  await ended;
  clearTimeout(killed);
}

type Status = { state?: string; files?: number; firstLook?: boolean };

async function status(client: BenchClient): Promise<Status> {
  const { result } = await client.call<{ fileIndexStatus?: Status }>(
    'launcher.settings.get',
  );
  return result.fileIndexStatus ?? {};
}

/** Measures one checkout; whatever fails is noted in the result. */
async function measure(
  ref: { name: string; dir: string },
  home: string,
  options: Options,
): Promise<RefResult> {
  const result: RefResult = {
    name: ref.name,
    commit: '',
    version: '',
    listed: null,
    firstLookMs: null,
    native: false,
    idle: [],
    looking: [],
    notes: [],
  };
  try {
    result.commit = execFileSync('git', ['-C', ref.dir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
  } catch {
    result.notes.push('Its commit couldn’t be read.');
  }
  const data = await mkdtemp(path.join(options.work, 'd-'));
  const secret = randomBytes(32).toString('hex');
  const started = startHost(ref.dir, home, data, secret);
  result.native = started.native;
  let client: BenchClient | null = null;
  const idle: Sample[] = [];
  const looking: Sample[] = [];
  const traceIds = new Map<Sample, string>();
  let host: Host | null = null;
  try {
    host = await started.ready;
    result.version = host.version;
    client = await BenchClient.open(host.socket);
    await client.hello(secret);
    const done = new Map<number, number>();
    const screen = client;
    client.listen((event) => {
      if (event.topic === SCREEN_TOPIC) {
        // As the Classic page does: effects asked for are taken as carried
        // out, and hotkeys as registered, so nothing waits on the bench.
        const asked = event.data as { request?: unknown; id?: unknown };
        const answer =
          asked.request === 'effects'
            ? 'launcher.carriedOut'
            : asked.request === 'registerHotkey'
              ? 'launcher.hotkeyResult'
              : null;
        if (answer) {
          screen.call(answer, { id: asked.id, ok: true }).catch(() => {});
        }
        return;
      }
      if (event.topic !== RESULTS_TOPIC) return;
      const chunk = event.data as { requestId?: unknown; done?: unknown };
      if (typeof chunk.requestId === 'number' && chunk.done === true) {
        done.set(chunk.requestId, event.at);
      }
    });
    // The bench is the Classic launcher's screen, shown, as while a person
    // types: files found are told to the screen alone.
    await client.call('subscribe', { topics: [RESULTS_TOPIC, SCREEN_TOPIC] });
    await client.call('launcher.attach');
    await client.call('launcher.shown');
    const doneBy = async (id: number, within: number) => {
      const end = performance.now() + within;
      while (!done.has(id) && performance.now() < end) await wait(1);
      return done.get(id) ?? null;
    };

    // The index on, as the person turns it on, and its first look let end.
    const asked = performance.now();
    await client.call('launcher.settings.set', { fileIndex: true });
    let now = await status(client);
    while (!(
      now.state === 'ready' &&
      now.firstLook !== true &&
      (now.files ?? 0) > 0
    )) {
      if (performance.now() - asked > FIRST_LOOK_WITHIN_MS) {
        result.notes.push(
          `The first look hadn’t ended after ${FIRST_LOOK_WITHIN_MS / 60_000} minutes (state ${now.state ?? 'unknown'}, ${now.files ?? 0} listed); measured anyway.`,
        );
        break;
      }
      if (now.state === 'failed') {
        result.notes.push('The index failed to start; measured anyway.');
        break;
      }
      await wait(250);
      now = await status(client);
    }
    if (now.state === 'ready') {
      result.firstLookMs = performance.now() - asked;
    }
    result.listed = typeof now.files === 'number' ? now.files : null;

    let requestId = 0;
    const later = new Map<string, boolean>();
    const once = async (query: string, into: Sample[] | null) => {
      requestId += 1;
      const id = requestId;
      const traceId = randomBytes(4).toString('hex');
      const began = performance.now();
      const answered = await client!.call('launcher.search', {
        requestId: id,
        query,
        traceId,
      });
      const answer = answered.at - began;
      let whole = answer;
      const expected = later.get(query);
      if (expected !== false) {
        const at = await doneBy(id, LATER_WITHIN_MS);
        if (expected === undefined) later.set(query, at !== null);
        if (at !== null) whole = Math.max(answer, at - began);
      }
      if (into) {
        const sample: Sample = { query, sent: null, answer, whole };
        traceIds.set(sample, traceId);
        into.push(sample);
      }
      await wait(BETWEEN_MS);
    };

    for (let run = 0; run < WARM_RUNS; run += 1) {
      for (const query of QUERIES) await once(query, null);
    }
    for (let run = 0; run < options.runs; run += 1) {
      for (const query of QUERIES) await once(query, idle);
    }

    // While a second look runs: rounds that began and ended within a look
    // are kept, others dropped, until there are enough or looks run out.
    let looks = 0;
    let kept = 0;
    let canLook = true;
    const lookAgain = async () => {
      try {
        await client!.call('launcher.fileIndex.lookAgain');
      } catch (error) {
        canLook = false;
        result.notes.push(
          String(error).includes(String(NO_SUCH_METHOD))
            ? 'This core has no Look Again, so nothing was timed during a second look.'
            : `Look Again failed: ${String(error)}`,
        );
        return false;
      }
      looks += 1;
      const end = performance.now() + 10_000;
      while (performance.now() < end) {
        if ((await status(client!)).state === 'looking') return true;
        await wait(20);
      }
      return false;
    };
    while (canLook && kept < options.runs && looks < MOST_LOOKS) {
      if ((await status(client)).state !== 'looking') {
        if (!(await lookAgain())) continue;
      }
      const round: Sample[] = [];
      for (const query of QUERIES) await once(query, round);
      if ((await status(client)).state === 'looking') {
        looking.push(...round);
        kept += 1;
      }
    }
    if (canLook && kept < options.runs) {
      result.notes.push(
        `Only ${kept} rounds landed inside a second look, over ${looks} looks.`,
      );
    }
  } catch (error) {
    result.notes.push(
      `Stopped early: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    client?.close();
    await stopHost(started.child, started.ended);
    await rm(data, { recursive: true, force: true, maxRetries: 5 });
  }
  if (host) {
    for (const [sample, id] of traceIds) {
      sample.sent = host.sent.get(id) ?? null;
    }
    if (traceIds.size > 0 && host.sent.size === 0) {
      result.notes.push(
        'The core wrote no trace lines, so its own times are missing.',
      );
    }
  }
  result.idle = idle.length > 0 ? rows(QUERIES, idle) : [];
  result.looking = looking.length > 0 ? rows(QUERIES, looking) : [];
  if (host && !host.indexProcess) {
    result.notes.push(
      'This core keeps its file index inside itself, with no native part: folders are read by Node.',
    );
  } else if (host && !result.native) {
    result.notes.push(
      'The index’s native part wasn’t there, so folders were read by Node and changes weren’t heard from FSEvents.',
    );
  }
  return result;
}

async function main(): Promise<void> {
  const options = benchArgs(process.argv.slice(2));
  if ('problem' in options) {
    console.error(options.problem);
    process.exitCode = 2;
    return;
  }
  await mkdir(options.work, { recursive: true });
  const home = await homeFor(options);
  const results: RefResult[] = [];
  for (const ref of options.refs) {
    console.error(`Measuring ${ref.name} (${ref.dir})…`);
    results.push(await measure(ref, home, options));
  }
  const text = [
    `## Launcher speed bench`,
    '',
    `${options.entries.toLocaleString('en-GB')} files and folders (seed ${options.seed}), on ${process.platform} ${process.arch}, Node ${process.version}. Queries are sent as the Classic launcher sends them (\`launcher.search\`).`,
    '',
    ...results.map((result) => markdown(result, options.runs)),
  ].join('\n');
  console.log(text);
  if (options.markdown) await writeFile(options.markdown, `${text}\n`);
  if (options.summary) await appendFile(options.summary, `${text}\n`);
  if (options.json) {
    await writeFile(
      options.json,
      `${JSON.stringify(
        {
          entries: options.entries,
          seed: options.seed,
          runs: options.runs,
          queries: QUERIES,
          platform: `${process.platform}-${process.arch}`,
          node: process.version,
          refs: results,
        },
        null,
        2,
      )}\n`,
    );
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    // The bench reports; it never fails a build.
    console.error(
      error instanceof Error ? (error.stack ?? error.message) : error,
    );
  });
}
