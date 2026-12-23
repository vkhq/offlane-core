// SPDX-License-Identifier: GPL-3.0-or-later
// What the tests of a core stopped at the worst moment share: a core put
// together for real from a checkout, over a data folder of its own, with fake
// tools that write real files and can be held at any point of their work;
// and a child process that runs one piece of the core until the test kills
// it outright (SIGKILL: nothing of the core's own shutdown runs), saying on
// each line of its output how far it got.
//
// The same core is put together in the child and again in the test, over the
// same folder, as a core started again after a crash is.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { connectionOf, LOCAL_CONNECTION } from '../../shared/core/owner';
import type { Options } from '../../shared/tools';
import { composeCore, type Core, type ToolModules } from '../../src/compose';
import type { CoreElectron } from '../../src/electron/types';
import { DEV_SECRET_FILE, serveCore } from '../../src/serve';
import type { HandlerContext, ToolHandler } from '../../src/tools/queue';

/** Waits until `check` holds, or fails. */
export async function until(check: () => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Waited too long.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// --- The fake tools -----------------------------------------------------------

/**
 * The tools served, by what they do:
 * - `quick` writes a short text file and is done.
 * - `half` writes half of a video's worth, says so, and then waits; once
 *   cancelled it takes `stopMs` to end, as a program being stopped does.
 * - `pages` makes a folder, writes pages into it, says so, and waits.
 * - `finish` writes its whole file, then waits to be let go before it
 *   ends, so a test can stop the core at the moment it finishes.
 * - `gif` writes a GIF big enough to take a while to send.
 * - `look` can be previewed too, and its preview is what `work.look` does.
 */
export const CRASH_TOOLS = [
  'quick',
  'half',
  'pages',
  'finish',
  'gif',
  'look',
] as const;

/** Bytes of the GIF `gif` makes: well over what a socket's buffers hold. */
export const GIF_BYTES = 12 * 1024 * 1024;

/** What the fake tools let a test see and do. */
export type Work = {
  /** Called with each file `half` or `pages` has half made. */
  onHalf?: (file: string) => void;
  /** How long `half` takes to end once cancelled. */
  stopMs: number;
  /** Makes a preview of `look`. */
  look: (context: HandlerContext<unknown>) => Promise<void>;
  /** Lets every `finish` run that is waiting end. */
  finish(): void;
  /** How many `finish` runs are waiting to be let go. */
  readonly waiting: number;
};

function crashTools(): { tools: ToolModules; work: Work } {
  const finishing = new Set<() => void>();
  const work: Work = {
    stopMs: 0,
    look: async (context) => {
      await writeFile(context.outputPath('', 'png'), 'A picture.');
    },
    finish: () => {
      for (const end of finishing) end();
    },
    get waiting() {
      return finishing.size;
    },
  };
  /** Waits until the run is cancelled, then ends as cancelled after
   *  `stopMs`, as a program asked to stop does. */
  const untilCancelled = (context: HandlerContext<unknown>) =>
    new Promise<void>((_resolve, reject) => {
      const stop = () =>
        setTimeout(() => reject(new Error('Cancelled')), work.stopMs);
      if (context.signal.aborted) stop();
      else context.signal.addEventListener('abort', stop, { once: true });
    });
  const runs: Record<(typeof CRASH_TOOLS)[number], ToolHandler['run']> = {
    quick: async (context) => {
      await writeFile(context.outputPath('', 'txt'), 'Hello.\n');
    },
    half: async (context) => {
      const file = context.outputPath(' (smaller)', 'mp4');
      await writeFile(file, Buffer.alloc(256 * 1024, 7));
      work.onHalf?.(file);
      await untilCancelled(context);
    },
    pages: async (context) => {
      const folder = context.outputFolder!('Pages');
      for (const page of [1, 2, 3]) {
        const file = context.namedPath!(`Page ${page}`, 'png', folder);
        await writeFile(file, Buffer.alloc(4096, page));
      }
      work.onHalf?.(folder);
      await untilCancelled(context);
    },
    finish: async (context) => {
      await writeFile(context.outputPath('', 'txt'), 'All of it.\n');
      await new Promise<void>((resolve, reject) => {
        const end = () => {
          finishing.delete(end);
          resolve();
        };
        finishing.add(end);
        context.signal.addEventListener(
          'abort',
          () => {
            finishing.delete(end);
            reject(new Error('Cancelled'));
          },
          { once: true },
        );
      });
    },
    gif: async (context) => {
      const bytes = Buffer.alloc(GIF_BYTES, 0x2a);
      bytes.write('GIF89a', 0, 'latin1');
      await writeFile(context.outputPath('', 'gif'), bytes);
    },
    look: (context) => work.look(context),
  };
  const options: Options = {};
  const ids = [...CRASH_TOOLS];
  const handler = (id: (typeof CRASH_TOOLS)[number]): ToolHandler => ({
    options,
    accepts: 'files',
    run: runs[id],
    ...(id === 'look' && { previews: true }),
  });
  return {
    work,
    tools: {
      handlers: new Map(ids.map((id) => [id, handler(id)])),
      options: new Map(ids.map((id) => [id, options])),
      names: new Map(ids.map((id) => [id, id])),
      groups: new Map(ids.map((id) => [id, 'files'])),
      accepts: new Map(ids.map((id) => [id, { id, name: id, accepts: [] }])),
      needs: new Map(ids.map((id) => [id, []])),
      requirements: new Map(ids.map((id) => [id, []])),
      readiness: ids.map((id) => ({ id })),
      launches: new Map(),
    },
  };
}

// --- A core over a folder -------------------------------------------------------

/** The folders a core is put together over, the same each time. */
export type Place = {
  /** The test's own folder. */
  dir: string;
  /** Offlane's data folder. */
  userData: string;
  /** Where results are saved. */
  saveDir: string;
  /** A file to run tools on. */
  input: string;
};

/** The folders under `dir`, made. */
export async function placeIn(dir: string): Promise<Place> {
  const place: Place = {
    dir,
    userData: path.join(dir, 'data'),
    saveDir: path.join(dir, 'Saved'),
    input: path.join(dir, 'Movies', 'talk.mp4'),
  };
  await mkdir(place.userData, { recursive: true });
  await mkdir(place.saveDir, { recursive: true });
  await mkdir(path.dirname(place.input), { recursive: true });
  await writeFile(place.input, 'sound\n');
  return place;
}

const unused = () => {
  throw new Error('Not part of this test.');
};

const fakeElectron = (place: Place): CoreElectron => ({
  app: {
    version: () => '0.0.0',
    home: place.dir,
    downloads: place.saveDir,
    logs: path.join(place.dir, 'logs'),
    appPath: place.dir,
    resourcesPath: place.dir,
    locale: () => 'en-GB',
    preferredLanguages: () => ['en-GB'],
    systemVersion: () => '15.0.0',
    appForLink: unused,
    quit: () => {},
  },
  keychain: { available: async () => false, encrypt: unused, decrypt: unused },
  fork: unused,
  shell: { trashItem: unused },
  notifier: {} as CoreElectron['notifier'],
  clipboard: {} as CoreElectron['clipboard'],
  images: {} as CoreElectron['images'],
  onWake: () => {},
});

/** A core from a checkout over `place`, its results saved in its save
 *  folder, with the fake tools. Not started: a test starts it, as the
 *  core's process does once it holds the socket. */
export function composeAt(place: Place): { core: Core; work: Work } {
  const { tools, work } = crashTools();
  const core = composeCore({
    dataRoot: place.userData,
    isPackaged: false,
    target: 'darwin-arm64',
    electron: fakeElectron(place),
    tools,
    launcher: false,
    pageOpen: (owner) => connectionOf(owner) !== LOCAL_CONNECTION,
    tempDir: path.join(place.dir, 'tmp'),
    feed: null,
    env: {},
  });
  core.local.settings.update({ downloadDir: place.saveDir });
  return { core, work };
}

/** A core over `place`, served on its socket as one run from a checkout
 *  is: a client is let in by the development secret. */
export async function serveAt(place: Place, tmpdir: string) {
  const { core, work } = composeAt(place);
  const uid = process.getuid?.() ?? 0;
  const lines: string[] = [];
  let next = 1_000;
  const serving = await serveCore({
    core,
    userData: place.userData,
    packaged: false,
    version: '1.0.0',
    keychain: { encrypt: unused, decrypt: unused },
    log: (line) => lines.push(line),
    onLost: () => {},
    tmpdir,
    // Each connection a process of its own, as each app is.
    verifyPeer: () => ({ uid, pid: (next += 1), code: 'unknown' }),
  });
  core.start();
  const dev = (
    await readFile(path.join(path.dirname(serving.file), DEV_SECRET_FILE))
  ).toString('hex');
  return {
    core,
    work,
    serving,
    dev,
    lines,
    async close() {
      await serving.close();
      await core.shutdown();
    },
  };
}

/** Runs tool `toolId` on `place`'s file, as the app itself would. */
export function runTool(core: Core, place: Place, toolId: string) {
  const [job] = core.local.tools.run(toolId, {
    files: [place.input],
    links: [],
    values: {},
  });
  return job;
}

/** The status of job `id`, as the core lists it now. */
export const statusOf = (core: Core, id: string) =>
  core.local.tools.list().find((job) => job.id === id)?.status;

/** Every file under `dir` whose name says it was left half written: a temp
 *  file, or a staging folder, at any depth. */
export async function halfWritten(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, {
    recursive: true,
    withFileTypes: true,
  }).catch(() => [])) {
    if (/\.tmp$|^\.staging-/.test(entry.name)) {
      found.push(path.join(entry.parentPath, entry.name));
    }
  }
  return found;
}

// --- A child to kill ----------------------------------------------------------------

/** A child process running one part of the core, to be killed. */
export type Child = {
  /** Each line it has said, parsed. */
  readonly said: Record<string, unknown>[];
  /** Waits for a line with `at` equal to `what`, and gives it. */
  heard(what: string, ms?: number): Promise<Record<string, unknown>>;
  /** Kills it outright, and waits until it has gone. */
  kill(): Promise<void>;
  /** Its error output so far, for a test that fails. */
  readonly errors: string;
  readonly process: ChildProcess;
};

const CHILD = path.join(__dirname, 'child.ts');

/**
 * Starts `child.ts` with `scenario` and `args` under plain Node, as the
 * tests themselves run.
 */
export function startChild(scenario: string, args: unknown): Child {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', CHILD, scenario, JSON.stringify(args)],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const said: Record<string, unknown>[] = [];
  let errors = '';
  child.stderr!.on('data', (chunk: Buffer) => {
    errors += chunk.toString('utf8');
  });
  createInterface({ input: child.stdout! }).on('line', (line) => {
    try {
      said.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      errors += `${line}\n`;
    }
  });
  const gone = new Promise<void>((resolve) =>
    child.once('exit', () => resolve()),
  );
  let exited = false;
  child.once('exit', () => (exited = true));
  return {
    said,
    process: child,
    get errors() {
      return errors;
    },
    async heard(what, ms = 30_000) {
      let found: Record<string, unknown> | undefined;
      await until(() => {
        found = said.find((line) => line.at === what);
        if (!found && exited) {
          throw new Error(`The child ended before "${what}": ${errors}`);
        }
        return found !== undefined;
      }, ms).catch((error: unknown) => {
        throw new Error(`${String(error)} ${errors}`);
      });
      return found!;
    },
    async kill() {
      if (!exited) child.kill('SIGKILL');
      await gone;
    },
  };
}

/** Says how far a child got, as one line the test reads. */
export function say(at: string, more: Record<string, unknown> = {}) {
  process.stdout.write(`${JSON.stringify({ at, ...more })}\n`);
}
