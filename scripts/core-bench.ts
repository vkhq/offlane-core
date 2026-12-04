// SPDX-License-Identifier: GPL-3.0-or-later
// How fast the core answers, and how much memory it keeps, measured against
// the budgets a person would notice going over: a call there and back, the
// launcher's answer to a typed letter, a PDF's thumbnails through the socket
// compared with the same asked inside the process, what serving the socket
// costs in memory, and whether a core left running grows.
//
// It puts a core together as the core's own process does, under plain Node,
// with the launcher on over 500 apps, the PDF reader in a real worker
// process and a PDF of many pages made for it, serves it on a real socket in
// development mode, and asks through the client library, as the app does.
//
//   npx tsx scripts/core-bench.ts                  every budget, once
//   npx tsx scripts/core-bench.ts --json           the same, as JSON
//   npx tsx scripts/core-bench.ts --soak <hours>   a core of its own kept
//                                                  running, clients coming
//                                                  and going, its memory
//                                                  noted every few minutes
//   npx tsx scripts/core-bench.ts --pid <pid> --hours <h>
//                                                  a core already running
//                                                  (the app's own), watched
//                                                  from outside, with its
//                                                  workers
//   npx tsx scripts/core-bench.ts --socket <path>  round trips and launcher
//                                                  searches against a
//                                                  running development core
//
// `--every <minutes>` sets how often memory is noted (5 by default). Growth
// is judged only on what was noted after the first hour, so a soak or a
// watch needs two hours at the least, and 24 to say a core is flat.
//
// Every run exits with 1 when a budget was missed, so a script can rely on
// it. Timings mean something only on the Mac the app runs on, with nothing
// else busy: a shared machine in the cloud makes everything slower, and
// slower by different amounts each time.

import { type ChildProcess, execFile, fork } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getHeapSpaceStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { version } from '../package.json';
import { connectionOf, LOCAL_CONNECTION, ownerKey } from '../shared/core/owner';
import { scopesFor } from '../shared/core/principal';
import { ErrorCode } from '../shared/core/wire';
import type { PdfOpened } from '../shared/pdf/types';
import type { CallContext } from '../src/api/method';
import { connect, CoreCallError, type CoreClient } from '../src/client/client';
import { composeCore, type Core, type ToolModules } from '../src/compose';
import type { CoreFork } from '../src/electron/types';
import {
  FixturePasteboard,
  fixtureFinders,
  LAUNCHER_WORLD,
  type LauncherWorld,
  testElectron,
} from '../src/launcher/testServer';
import { loadEngine } from '../src/pdf/worker/engine';
import { DEV_SECRET_FILE, serveCore, type Serving } from '../src/serve';
import { judgeRunFolder, RunFolderError } from '../src/transport/folder';

// --- The budgets ----------------------------------------------------------------

const MiB = 1024 * 1024;

/** What the core must keep to, measured on the Mac the app runs on. */
export const BUDGETS = {
  /** A small method there and back over the socket, at the median. */
  roundTripMs: 2,
  /** The launcher's first answer to one typed letter, at the median, with
   *  500 items and the apps found already. */
  searchMs: 6,
  /** How much slower 60 thumbnails of a big PDF may come through the
   *  socket than asked inside the process: 15 %. */
  thumbnailsSlower: 0.15,
  /** What serving the socket, with clients connected, adds to the idle
   *  core's memory. */
  transportBytes: 20 * MiB,
  /** How much a core running with the app closed may grow in a day: about
   *  none. Judged by the trend over the samples, not the first and last
   *  alone, so a passing peak doesn't count. */
  growthPerDayBytes: 10 * MiB,
} as const;

/** How many apps the launcher searches through. */
export const BENCH_APPS = 500;

/** How many thumbnails a PDF board asks for at once. */
export const THUMBNAILS = 60;

/** The width a thumbnail is drawn at: the smallest the reader draws. */
const THUMBNAIL_WIDTH = 160;

/** How many pages the big PDF has. */
const PDF_PAGES = 240;

// --- Numbers ----------------------------------------------------------------------

/** The middle of `values`, or NaN for none. */
export function median(values: readonly number[]): number {
  return percentile(values, 0.5);
}

/** The value `share` of the way up `values` (0 to 1), by nearest rank. */
export function percentile(values: readonly number[], share: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const at = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(share * sorted.length) - 1),
  );
  return sorted[at];
}

/**
 * How fast `samples` grow, in bytes a day, by least squares over their
 * times: a line through every sample, so one high sample at the end, as a
 * collection about to happen leaves, moves it little. Zero for fewer than
 * two samples or no time between them.
 */
export function growthPerDay(
  samples: readonly { at: number; bytes: number }[],
): number {
  const n = samples.length;
  if (n < 2) return 0;
  const meanAt = samples.reduce((sum, s) => sum + s.at, 0) / n;
  const meanBytes = samples.reduce((sum, s) => sum + s.bytes, 0) / n;
  let across = 0;
  let spread = 0;
  for (const s of samples) {
    across += (s.at - meanAt) * (s.bytes - meanBytes);
    spread += (s.at - meanAt) ** 2;
  }
  if (spread === 0) return 0;
  return (across / spread) * 24 * 60 * 60 * 1000;
}

/** Milliseconds since `start`, from the high-resolution clock. */
const since = (start: bigint) => Number(process.hrtime.bigint() - start) / 1e6;

/** Collects garbage now, where this process may, so memory read after it
 *  is what is kept rather than what is waiting to be freed. */
export function collect(): void {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as (() => void) | undefined;
  gc?.();
  gc?.();
}

/** The heap's spaces that hold what the program keeps: objects, strings,
 *  large arrays. Left out are those holding compiled code, which grow
 *  for a while as a busy core is optimised, then stop. */
const DATA_SPACES = new Set(['new_space', 'old_space', 'large_object_space']);

/** What the program keeps on its heap, collected first, in bytes. */
export function keptBytes(): number {
  collect();
  return getHeapSpaceStatistics()
    .filter((space) => DATA_SPACES.has(space.space_name))
    .reduce((sum, space) => sum + space.space_used_size, 0);
}

// --- The core under test -------------------------------------------------------------

/** No tools: what is measured is the core's own answering. */
const NO_TOOLS: ToolModules = {
  handlers: new Map(),
  options: new Map(),
  names: new Map(),
  groups: new Map(),
  accepts: new Map(),
  needs: new Map(),
  requirements: new Map(),
  readiness: [],
  launches: new Map(),
};

/** `count` apps with names a person might have, each found by its first
 *  letters, spread over the alphabet as real ones are. */
export function benchWorld(count = BENCH_APPS): LauncherWorld {
  const words = [
    'Studio',
    'Notes',
    'Mail',
    'Photo',
    'Code',
    'Music',
    'Draw',
    'Read',
    'Talk',
    'Plan',
    'Sheet',
    'Book',
    'Map',
    'Clock',
    'Scan',
    'Type',
  ];
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const apps = Array.from({ length: count }, (_, i) => {
    const first = letters[i % letters.length].toUpperCase();
    const word = words[Math.floor(i / letters.length) % words.length];
    const name = `${first}${letters[(i * 7) % 26]}x ${word} ${i}`;
    return {
      name,
      bundleId: `app.example.bench${i}`,
      path: `/Applications/${name}.app`,
    };
  });
  return { ...LAUNCHER_WORLD, apps, files: [] };
}

/** The PDF worker's own entry, run under plain Node as Electron would run
 *  the built one. */
const PDF_WORKER = path.resolve(__dirname, '../src/pdf/worker/index.ts');

/**
 * Starts the core's workers as Node processes in place of Electron's: the
 * PDF worker from its source, through tsx. Nothing else is started here.
 */
export const nodeFork: CoreFork = (file, args) => {
  if (path.basename(file) !== 'pdf-worker.cjs') {
    throw new Error('Only the PDF worker runs in the benchmark.');
  }
  const child: ChildProcess = fork(PDF_WORKER, args, {
    execArgv: ['--import', 'tsx'],
    serialization: 'advanced',
    // What it says goes nowhere, so a report on standard output stays
    // whole; what goes wrong goes where this process's own errors go.
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  // What Electron's worker has that Node's lacks: postMessage.
  return Object.assign(child, {
    postMessage: (message: unknown) => {
      if (child.connected) child.send(message as never);
    },
  }) as unknown as ReturnType<CoreFork>;
};

/** A core, served, with what the measurements need of it. */
export type BenchCore = {
  core: Core;
  serving: Serving;
  /** Where clients connect. */
  socket: string;
  /** The development secret, as hex, as a development client reads it. */
  dev: string;
  /** Where its files are: data, a home folder, the big PDF. */
  folder: string;
  /** The big PDF, made for it. */
  pdf: string;
  /** An AI app's key, for a client of another kind than the app. */
  key: string;
  /** This process's memory before the socket was served, with the core
   *  ready and everything collected. */
  idleBytes: number;
  close(): Promise<void>;
};

/**
 * A PDF heavy enough that drawing its pages takes the reader real work:
 * every page full of shapes and lines of text.
 */
export async function makeBigPdf(file: string, pages = PDF_PAGES) {
  const engine = await loadEngine();
  const pdf = new engine.PDFDocument();
  const font = pdf.addSimpleFont(new engine.Font('Helvetica'));
  const resources = pdf.addObject({ Font: { F1: font } });
  for (let k = 0; k < pages; k++) {
    const parts: string[] = [];
    for (let i = 0; i < 300; i++) {
      const x = (i * 37 + k * 11) % 540;
      const y = (i * 53 + k * 7) % 780;
      const shade = ((i * 13 + k) % 100) / 100;
      parts.push(`${shade} 0.4 ${1 - shade} rg ${x} ${y} 40 18 re f`);
    }
    for (let line = 0; line < 40; line++) {
      parts.push(
        `BT /F1 9 Tf 40 ${800 - line * 19} Td (Page ${k + 1}, line ${line + 1}: the quick brown fox jumps over the lazy dog.) Tj ET`,
      );
    }
    const page = pdf.addPage([0, 0, 595, 842], 0, resources, parts.join('\n'));
    pdf.insertPage(-1, page);
  }
  await writeFile(file, pdf.saveToBuffer('compress').asUint8Array());
}

/** Every core started and not yet closed, so a run stopped part way
 *  removes what it made. */
const running = new Set<BenchCore>();

/** Unused parts of the core in the benchmark refuse plainly. */
const unused = () => {
  throw new Error('Not part of the benchmark.');
};

/**
 * Puts a core together and serves it, in a new temporary folder that
 * closing removes. Each connection is told apart as its own process, as a
 * real peer check tells them apart, so many clients come and go as they
 * would over days.
 */
export async function startBenchCore(
  options: { apps?: number; pdfPages?: number; tmpdir?: string } = {},
): Promise<BenchCore> {
  // Short, so the socket's path fits on a Mac, whose temporary folder is long.
  const folder = await realpath(
    await mkdtemp(path.join(options.tmpdir ?? os.tmpdir(), 'olb-')),
  );
  const home = path.join(folder, 'home');
  const userData = path.join(folder, 'data');
  await mkdir(home, { recursive: true });
  await mkdir(userData, { recursive: true });
  await mkdir(path.join(folder, 'tmp'));
  const pdf = path.join(home, 'Big.pdf');
  await makeBigPdf(pdf, options.pdfPages);

  const world = benchWorld(options.apps);
  const electron = {
    ...testElectron({
      folder,
      home,
      pasteboard: new FixturePasteboard(),
      log: () => {},
      quit: () => {},
    }),
    fork: nodeFork,
  };
  const core = composeCore({
    dataRoot: userData,
    isPackaged: false,
    target: `${process.platform}-${process.arch}`,
    electron,
    tools: NO_TOOLS,
    launcher: true,
    launcherAlone: true,
    pageOpen: (owner) =>
      connectionOf(owner) !== LOCAL_CONNECTION || owner === IN_PROCESS_OWNER,
    tempDir: path.join(folder, 'tmp'),
    feed: null,
    env: {},
    launcherFinders: fixtureFinders(home, world),
  });
  let serving: Serving | null = null;
  const end = async () => {
    await serving?.close().catch(() => {});
    await core.shutdown().catch(() => {});
    await rm(folder, { recursive: true, force: true });
  };
  try {
    core.start();
    // The apps found and the database open, as at login.
    await core.launcher?.service.warm();
    // An AI app given nothing to run: it lists what it may, and no more.
    const { key } = core.grants.create(
      core.grants.parseDraft({ name: 'Bench', tools: [], folders: [home] }),
    );

    collect();
    const idleBytes = process.memoryUsage().rss;

    const uid = process.getuid?.() ?? 0;
    let pid = 10_000;
    serving = await serveCore({
      core,
      userData,
      packaged: false,
      version,
      keychain: { encrypt: unused, decrypt: unused },
      log: () => {},
      onLost: () => {},
      tmpdir: folder,
      uid,
      verifyPeer: () => ({ uid, pid: (pid += 1), code: 'unknown' }),
    });
    const dev = (
      await readFile(path.join(path.dirname(serving.file), DEV_SECRET_FILE))
    ).toString('hex');
    let closing: Promise<void> | null = null;
    const bench: BenchCore = {
      core,
      serving,
      socket: serving.file,
      dev,
      folder,
      pdf,
      key,
      idleBytes,
      close: () => {
        running.delete(bench);
        return (closing ??= end());
      },
    };
    running.add(bench);
    return bench;
  } catch (error) {
    await end();
    throw error;
  }
}

// --- Clients -----------------------------------------------------------------------

/** Connects as the person's own app, by the development secret. */
export function appClient(socket: string, dev: string): Promise<CoreClient> {
  return connect(
    socket,
    { client: 'app', version, build: 'development', dev },
    { verifyServer: () => true, reconnect: false },
  );
}

/** Connects as an AI app's command line, by its key. */
export function keyClient(
  socket: string,
  dev: string,
  key: string,
): Promise<CoreClient> {
  return connect(
    socket,
    { client: 'cli', version, build: 'development', dev, key },
    { verifyServer: () => true, reconnect: false },
  );
}

// --- What is measured ------------------------------------------------------------------

/** The small methods timed there and back: no work behind them. */
export const SMALL_METHODS = ['pdf.locale', 'settings.get'] as const;

/** Each call of `method` there and back, `count` times, one after another,
 *  after a few left out to warm up. */
export async function roundTrips(
  client: CoreClient,
  method: string,
  count: number,
  params?: unknown,
): Promise<number[]> {
  for (let i = 0; i < 20; i++) await client.call(method, params);
  const times: number[] = [];
  for (let i = 0; i < count; i++) {
    const start = process.hrtime.bigint();
    await client.call(method, params);
    times.push(since(start));
  }
  return times;
}

/** The letters a person starts typing with. */
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/**
 * The launcher's first answer to each typed letter, `rounds` times over the
 * alphabet, as the launcher asks it: a new request id each time, the search
 * before it given up.
 */
export async function searchTimes(
  client: CoreClient,
  rounds: number,
): Promise<number[]> {
  let requestId = 1;
  const ask = (query: string) =>
    client.call('launcher.search', { requestId: requestId++, query });
  for (const letter of LETTERS.slice(0, 5)) await ask(letter);
  const times: number[] = [];
  for (let round = 0; round < rounds; round++) {
    for (const letter of LETTERS) {
      const start = process.hrtime.bigint();
      await ask(letter);
      times.push(since(start));
    }
  }
  await client.call('launcher.cancel');
  return times;
}

/** The in-process caller's page, as the app's own window would be named. */
const IN_PROCESS_OWNER = ownerKey(LOCAL_CONNECTION, 1);

/** A caller of the core's method table inside its own process, as the app
 *  calls it when the core runs in-process: no socket, no frames. */
function inProcess(core: Core) {
  const principal = { kind: 'app' } as const;
  return async <R>(
    method: string,
    params: unknown,
    binary?: (bytes: Uint8Array) => void,
  ): Promise<R> => {
    const ctx: CallContext = {
      principal,
      scopes: scopesFor(principal),
      owner: IN_PROCESS_OWNER,
      signal: new AbortController().signal,
      audit: () => {},
      ...(binary && { binary }),
    };
    const outcome = await core.registry.call(method, ctx, params);
    if ('error' in outcome) throw new Error(outcome.error.message);
    return outcome.result as R;
  };
}

/** The file's token, as the app's pages name it, then the PDF opened. */
type Ask = <R>(method: string, params: unknown) => Promise<R>;
async function openPdf(ask: Ask, file: string) {
  const { size } = await stat(file);
  const saved = await ask<{ token: string }>('sessions.addFile', {
    path: file,
    file: { name: path.basename(file), size, type: 'application/pdf' },
  });
  const opened = await ask<PdfOpened>('pdf.open', { token: saved.token });
  if (opened.state !== 'ready') throw new Error('The PDF didn’t open.');
  return opened.info;
}

/** The pictures asked for at once, as a board asks for what is on screen. */
const thumbnailAsks = (id: string, version: number) =>
  Array.from({ length: THUMBNAILS }, (_, page) => ({
    id,
    page,
    width: THUMBNAIL_WIDTH,
    version,
    priority: 'visible',
  }));

/** How long 60 thumbnails take asked inside the process: the PDF opened
 *  afresh, so nothing is drawn already. */
export async function thumbnailsInProcess(bench: BenchCore): Promise<number> {
  const call = inProcess(bench.core);
  const info = await openPdf(call, bench.pdf);
  try {
    const start = process.hrtime.bigint();
    await Promise.all(
      thumbnailAsks(info.id, info.version).map((asked) =>
        call('pdf.picture', asked, () => {}),
      ),
    );
    return since(start);
  } finally {
    await call('pdf.close', { id: info.id });
  }
}

/** The same through the socket, each picture's bytes in a binary frame. */
export async function thumbnailsOverSocket(
  bench: BenchCore,
  client: CoreClient,
): Promise<number> {
  const ask: Ask = (method, params) => client.call(method, params);
  const info = await openPdf(ask, bench.pdf);
  try {
    const start = process.hrtime.bigint();
    await Promise.all(
      thumbnailAsks(info.id, info.version).map((asked) =>
        client.call('pdf.picture', asked, { binary: true }),
      ),
    );
    return since(start);
  } finally {
    await client.call('pdf.close', { id: info.id });
  }
}

/**
 * The best of `rounds` for each way, taken in turn so neither always goes
 * first, after one of each to start the reader's worker and warm the disk.
 */
export async function thumbnails(
  bench: BenchCore,
  client: CoreClient,
  rounds: number,
): Promise<{ inProcessMs: number; socketMs: number }> {
  await thumbnailsInProcess(bench);
  await thumbnailsOverSocket(bench, client);
  let inProcessMs = Infinity;
  let socketMs = Infinity;
  for (let round = 0; round < rounds; round++) {
    if (round % 2 === 0) {
      inProcessMs = Math.min(inProcessMs, await thumbnailsInProcess(bench));
      socketMs = Math.min(socketMs, await thumbnailsOverSocket(bench, client));
    } else {
      socketMs = Math.min(socketMs, await thumbnailsOverSocket(bench, client));
      inProcessMs = Math.min(inProcessMs, await thumbnailsInProcess(bench));
    }
  }
  return { inProcessMs, socketMs };
}

/**
 * One client's visit while the app is closed: it connects, is let in, asks
 * what such a client asks, follows the launcher's events, and goes. The app
 * searches as the launcher does and opens and closes the PDF; an AI app
 * lists what it may run.
 */
export async function visit(bench: BenchCore, kind: 'app' | 'key') {
  const client =
    kind === 'app'
      ? await appClient(bench.socket, bench.dev)
      : await keyClient(bench.socket, bench.dev, bench.key);
  try {
    if (kind === 'app') {
      await client.subscribe(['launcher:results', 'tools:job-updated']);
      await client.call('launcher.search', { requestId: 1, query: 's' });
      await client.call('settings.get');
      const info = await openPdf(
        (method, params) => client.call(method, params),
        bench.pdf,
      );
      await client.call(
        'pdf.picture',
        thumbnailAsks(info.id, info.version)[0],
        { binary: true },
      );
      // Left open: closing the connection must let it go.
    } else {
      // An AI app's calls are limited; one told it is too fast waits, as
      // the bridge does.
      for (;;) {
        try {
          await client.call('catalog.list');
          break;
        } catch (error) {
          if (!(error instanceof CoreCallError)) throw error;
          if (error.code !== ErrorCode.rateLimited) throw error;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    }
  } finally {
    client.close();
  }
}

/** What serving costs: this process's memory with clients connected and
 *  calls made, over what it was before the socket was served. */
export async function transportBytes(bench: BenchCore): Promise<number> {
  const clients = [
    await appClient(bench.socket, bench.dev),
    await keyClient(bench.socket, bench.dev, bench.key),
    await keyClient(bench.socket, bench.dev, bench.key),
  ];
  try {
    // An AI app's calls are limited, so its clients ask less than the app.
    await roundTrips(clients[0], 'catalog.list', 50);
    for (const client of clients.slice(1)) {
      for (let i = 0; i < 10; i++) await client.call('catalog.list');
    }
    collect();
    return process.memoryUsage().rss - bench.idleBytes;
  } finally {
    for (const client of clients) client.close();
  }
}

// --- Memory from outside --------------------------------------------------------------

const run = promisify(execFile);

/**
 * A process's memory and that of everything it started (the core's
 * workers and helpers), in bytes, read with `ps`. Null once it has gone.
 */
export async function processTreeBytes(
  pid: number,
): Promise<{ own: number; all: number } | null> {
  const { stdout } = await run('ps', ['-A', '-o', 'pid=,ppid=,rss=']);
  const rows = stdout
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((row) => row.length === 3 && row.every(Number.isFinite));
  const own = rows.find(([p]) => p === pid);
  if (!own) return null;
  const family = new Set([pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [p, parent] of rows) {
      if (family.has(parent) && !family.has(p)) {
        family.add(p);
        grew = true;
      }
    }
  }
  const all = rows
    .filter(([p]) => family.has(p))
    .reduce((sum, [, , rss]) => sum + rss, 0);
  return { own: own[2] * 1024, all: all * 1024 };
}

// --- Reports -----------------------------------------------------------------------------

/** One measurement against its budget. */
export type Line = {
  what: string;
  value: number;
  budget: number;
  unit: 'ms' | 'MB' | '%' | 'MB/day';
  ok: boolean;
};

const line = (
  what: string,
  value: number,
  budget: number,
  unit: Line['unit'],
): Line => ({ what, value, budget, unit, ok: value <= budget });

function print(lines: readonly Line[], json: boolean, notes: string[] = []) {
  if (json) {
    console.log(JSON.stringify({ lines, notes }, null, 2));
    return;
  }
  const width = Math.max(0, ...lines.map((l) => l.what.length));
  for (const l of lines) {
    const value = `${l.value.toFixed(2)} ${l.unit}`.padStart(12);
    const budget = `${l.budget.toFixed(2)} ${l.unit}`.padStart(12);
    console.log(
      `${l.ok ? 'ok  ' : 'OVER'}  ${l.what.padEnd(width)}  ${value}  budget ${budget}`,
    );
  }
  for (const note of notes) console.log(note);
}

/** Every budget, measured once on a core of its own. */
export async function measureAll(): Promise<Line[]> {
  const bench = await startBenchCore();
  const lines: Line[] = [];
  // First, before anything else has been asked of the core and grown it.
  try {
    lines.push(
      line(
        'Memory the socket adds, three clients',
        (await transportBytes(bench)) / MiB,
        BUDGETS.transportBytes / MiB,
        'MB',
      ),
    );
  } catch (error) {
    await bench.close();
    throw error;
  }
  const client = await appClient(bench.socket, bench.dev);
  try {
    for (const method of SMALL_METHODS) {
      const times = await roundTrips(client, method, 2_000);
      lines.push(
        line(
          `${method} there and back, median`,
          median(times),
          BUDGETS.roundTripMs,
          'ms',
        ),
      );
    }
    const searched = await searchTimes(client, 20);
    lines.push(
      line(
        `launcher.search, a typed letter, ${BENCH_APPS} apps, median`,
        median(searched),
        BUDGETS.searchMs,
        'ms',
      ),
    );
    const { inProcessMs, socketMs } = await thumbnails(bench, client, 5);
    lines.push(
      line(
        `${THUMBNAILS} thumbnails, socket over in-process (${socketMs.toFixed(0)} against ${inProcessMs.toFixed(0)} ms)`,
        (socketMs / inProcessMs - 1) * 100,
        BUDGETS.thumbnailsSlower * 100,
        '%',
      ),
    );
    return lines;
  } finally {
    client.close();
    await bench.close();
  }
}

/** Samples from the first hour are left out of growth: a core starting,
 *  or being watched from just after it started, is still filling caches
 *  it then keeps. */
export const SETTLE_MS = 60 * 60_000;

/**
 * How fast memory grew, in bytes a day, over the samples taken once the
 * first hour had passed; null when those span less than an hour, as nothing
 * can be said of a day from less.
 */
export function judgedGrowth(
  samples: readonly { at: number; bytes: number }[],
): number | null {
  const settled = samples.filter((sample) => sample.at >= SETTLE_MS);
  if (settled.length < 2) return null;
  if (settled.at(-1)!.at - settled[0].at < 60 * 60_000) return null;
  return growthPerDay(settled);
}

const TOO_SHORT =
  'Too short to judge growth: it needs at least two hours, and 24 to say a core is flat.';

/** Lines for growth, one for each set of samples, or a note that the run
 *  was too short; and whether every one kept to the budget. */
function growthLines(
  sets: readonly { what: string; samples: { at: number; bytes: number }[] }[],
): { lines: Line[]; notes: string[] } {
  const lines: Line[] = [];
  for (const { what, samples } of sets) {
    const growth = judgedGrowth(samples);
    if (growth !== null) {
      lines.push(
        line(what, growth / MiB, BUDGETS.growthPerDayBytes / MiB, 'MB/day'),
      );
    }
  }
  return { lines, notes: lines.length === sets.length ? [] : [TOO_SHORT] };
}

/** Waits `ms`, at most. */
const wait = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** The core's own memory over `hours`, clients visiting all the while. */
async function soak(hours: number, everyMinutes: number, json: boolean) {
  const bench = await startBenchCore();
  try {
    const samples: { at: number; bytes: number }[] = [];
    const start = Date.now();
    const end = start + hours * 3_600_000;
    let nextSample = start;
    while (Date.now() < end) {
      // A visit from the app, then from an AI app, each minute.
      await visit(bench, 'app');
      await visit(bench, 'key');
      if (Date.now() >= nextSample) {
        collect();
        const at = Date.now() - start;
        samples.push({ at, bytes: process.memoryUsage().rss });
        nextSample += everyMinutes * 60_000;
        if (!json) {
          console.log(
            `${(at / 60_000).toFixed(0)} min: ${(samples.at(-1)!.bytes / MiB).toFixed(1)} MB`,
          );
        }
      }
      await wait(Math.min(60_000, end - Date.now()));
    }
    const { lines, notes } = growthLines([
      { what: `Growth over ${hours} h, clients visiting`, samples },
    ]);
    print(lines, json, notes);
    return lines.every((l) => l.ok);
  } finally {
    await bench.close();
  }
}

/** A running core's memory, and its workers', over `hours`, from outside. */
async function watch(
  pid: number,
  hours: number,
  everyMinutes: number,
  json: boolean,
) {
  const own: { at: number; bytes: number }[] = [];
  const all: { at: number; bytes: number }[] = [];
  const start = Date.now();
  const end = start + hours * 3_600_000;
  // A core that went before the end didn't run all day, whatever it used.
  let gone = false;
  for (;;) {
    const found = await processTreeBytes(pid);
    if (!found) {
      console.error('The process has gone.');
      gone = true;
      break;
    }
    const at = Date.now() - start;
    own.push({ at, bytes: found.own });
    all.push({ at, bytes: found.all });
    if (!json) {
      console.log(
        `${(at / 60_000).toFixed(0)} min: ${(found.own / MiB).toFixed(1)} MB, with its workers ${(found.all / MiB).toFixed(1)} MB`,
      );
    }
    if (Date.now() >= end) break;
    await wait(Math.min(everyMinutes * 60_000, end - Date.now()));
  }
  if (own.length === 0) return false;
  const { lines, notes } = growthLines([
    { what: 'The core, growth', samples: own },
    { what: 'The core with its workers, growth', samples: all },
  ]);
  print(lines, json, [
    `Idle at the start: ${(own[0].bytes / MiB).toFixed(1)} MB, with its workers ${(all[0].bytes / MiB).toFixed(1)} MB.`,
    ...notes,
  ]);
  return !gone && lines.every((l) => l.ok);
}

/** Round trips and searches against a running development core. */
async function remote(socket: string, json: boolean) {
  // The development secret is told only to a socket in a folder the core
  // made: this user's, and no one else's to open. Anything else may have
  // been put there to catch it.
  const folder = path.dirname(socket);
  const fault = judgeRunFolder(await lstat(folder), process.getuid?.() ?? 0);
  if (fault) throw new RunFolderError(fault);
  const dev = (await readFile(path.join(folder, DEV_SECRET_FILE))).toString(
    'hex',
  );
  const client = await appClient(socket, dev);
  try {
    const lines: Line[] = [];
    for (const method of SMALL_METHODS) {
      lines.push(
        line(
          `${method} there and back, median`,
          median(await roundTrips(client, method, 2_000)),
          BUDGETS.roundTripMs,
          'ms',
        ),
      );
    }
    if (client.scopes.includes('launcher')) {
      lines.push(
        line(
          'launcher.search, a typed letter, median',
          median(await searchTimes(client, 20)),
          BUDGETS.searchMs,
          'ms',
        ),
      );
    }
    print(lines, json, [
      'The launcher searched this Mac’s own apps, however many there are.',
    ]);
    return lines.every((l) => l.ok);
  } finally {
    client.close();
  }
}

// --- The command line ------------------------------------------------------------------

/** What the command line asked for, or why it can't be done. */
export type BenchArgs =
  | { mode: 'all'; json: boolean }
  | { mode: 'soak'; hours: number; every: number; json: boolean }
  | { mode: 'watch'; pid: number; hours: number; every: number; json: boolean }
  | { mode: 'remote'; socket: string; json: boolean }
  | { problem: string };

const USAGE =
  'Usage: core-bench [--json] [--soak <hours> | --pid <pid> --hours <hours> | --socket <path>] [--every <minutes>]';

/** Reads the command line. */
export function readBenchArgs(argv: readonly string[]): BenchArgs {
  const given = new Map<string, string>();
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
      continue;
    }
    const value = argv[i + 1];
    if (
      !['--soak', '--pid', '--hours', '--socket', '--every'].includes(arg) ||
      value === undefined ||
      given.has(arg)
    ) {
      return { problem: USAGE };
    }
    given.set(arg, value);
    i += 1;
  }
  const positive = (name: string, fallback?: number) => {
    const text = given.get(name);
    if (text === undefined) return fallback ?? Number.NaN;
    const value = Number(text);
    return Number.isFinite(value) && value > 0 ? value : Number.NaN;
  };
  const every = positive('--every', 5);
  const ways = ['--soak', '--pid', '--socket'].filter((k) => given.has(k));
  if (ways.length > 1 || Number.isNaN(every)) return { problem: USAGE };
  if (given.has('--soak')) {
    const hours = positive('--soak');
    if (Number.isNaN(hours) || given.has('--hours')) return { problem: USAGE };
    return { mode: 'soak', hours, every, json };
  }
  if (given.has('--pid')) {
    const pid = positive('--pid');
    const hours = positive('--hours', 24);
    if (!Number.isInteger(pid) || Number.isNaN(hours)) {
      return { problem: USAGE };
    }
    return { mode: 'watch', pid, hours, every, json };
  }
  if (given.has('--hours')) return { problem: USAGE };
  if (given.has('--socket')) {
    const socket = given.get('--socket')!;
    if (!path.isAbsolute(socket)) return { problem: USAGE };
    return { mode: 'remote', socket, json };
  }
  return { mode: 'all', json };
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const args = readBenchArgs(argv);
  if ('problem' in args) {
    console.error(args.problem);
    process.exitCode = 2;
    return;
  }
  // Stopped part way, it removes what it made before it goes.
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const) {
    process.once(signal, () => {
      Promise.allSettled([...running].map((bench) => bench.close())).then(
        () => process.exit(code),
        () => process.exit(code),
      );
    });
  }
  let ok: boolean;
  switch (args.mode) {
    case 'soak':
      ok = await soak(args.hours, args.every, args.json);
      break;
    case 'watch':
      ok = await watch(args.pid, args.hours, args.every, args.json);
      break;
    case 'remote':
      ok = await remote(args.socket, args.json);
      break;
    default: {
      const lines = await measureAll();
      print(lines, args.json, [
        `Node ${process.version}, ${os.cpus()[0]?.model ?? 'unknown'} (${os.cpus().length} cores), ${process.platform}-${process.arch}.`,
      ]);
      ok = lines.every((l) => l.ok);
    }
  }
  if (!ok) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
