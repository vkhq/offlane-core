// SPDX-License-Identifier: GPL-3.0-or-later
// Runs one checkout's core for the speed bench, as its own process would put
// it together, on a real socket in development mode: the core of whichever
// commit is being measured, loaded from that checkout's own source, never
// this one's. It is the launcher test server's setup (its Electron
// stand-ins, its few apps, no tools) with two changes: the home folder is
// the bench's made-up one, and files are found for real, by the checkout's
// own file index (in its own process where the checkout has one, started
// under Node as tests start it) and, in a core that still uses it, by
// Spotlight.
//
//   OFFLANE_DEV_SECRET=<hex> OFFLANE_TRACE=launcher \
//     node --import tsx tools/bench/host.ts --root <checkout> --home <dir> --data <dir>
//
// Once serving it prints one line, `bench-host {"socket":…,"version":…}`;
// the core's trace lines follow on the same output. SIGTERM or SIGINT stops
// the core, which saves what it keeps, and then the process. Nothing is
// deleted here: the bench made the folders and removes them.

import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

/** The parts of a checkout's core the host uses, as loosely as the oldest
 *  commit measured still fits: each is loaded from that checkout. */
interface Checkout {
  composeCore: (options: Record<string, unknown>) => {
    start(): void;
    shutdown(): Promise<void>;
    launcher: { service: { warm(): Promise<void> } } | null;
  };
  serveCore: (options: Record<string, unknown>) => Promise<{
    file: string;
    close(): Promise<void>;
  }>;
  testServer: {
    LAUNCHER_WORLD: {
      apps: { name: string; bundleId: string; path: string }[];
    };
    testElectron: (options: Record<string, unknown>) => unknown;
    FixturePasteboard: new () => unknown;
    testServerVerifyPeer: (addon: null, uid: number) => unknown;
    STAND_IN_ACCESS?: unknown;
  };
  devSecretFrom: (env: Record<string, string | undefined>) => Buffer | null;
  DEV_SECRET_ENV: string;
  version: string;
}

/** The arguments: three folders, each absolute. */
export function hostArgs(
  argv: readonly string[],
): { root: string; home: string; data: string } | { problem: string } {
  const value = (flag: string) => {
    const at = argv.indexOf(flag);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const root = value('--root');
  const home = value('--home');
  const data = value('--data');
  if (!root || !home || !data) {
    return { problem: 'Usage: host.ts --root <dir> --home <dir> --data <dir>' };
  }
  if (![root, home, data].every((dir) => path.isAbsolute(dir))) {
    return { problem: 'Every folder given must be an absolute path.' };
  }
  return { root, home, data };
}

function load(root: string): Checkout {
  const from = <T>(file: string) => require(path.join(root, file)) as T;
  const compose = from<Pick<Checkout, 'composeCore'>>('src/compose');
  const serve = from<Pick<Checkout, 'serveCore'>>('src/serve');
  const handshake = from<Pick<Checkout, 'devSecretFrom' | 'DEV_SECRET_ENV'>>(
    'src/transport/handshake',
  );
  return {
    composeCore: compose.composeCore,
    serveCore: serve.serveCore,
    testServer: from<Checkout['testServer']>('src/launcher/testServer'),
    devSecretFrom: handshake.devSecretFrom,
    DEV_SECRET_ENV: handshake.DEV_SECRET_ENV,
    version: from<{ version: string }>('package.json').version,
  };
}

/** The heap the index's process is given in the app (see its client). */
const INDEX_HEAP_MB = 128;

/**
 * Starts the checkout's file index process as a Node child, shaped as the
 * core expects Electron's utility process to be; null where the checkout
 * keeps its index inside the core.
 */
function indexForker(root: string) {
  const entry = path.join(root, 'src', 'launcher', 'fileIndex', 'process.ts');
  if (!existsSync(entry)) return null;
  return () => {
    const child = fork(entry, [], {
      cwd: root,
      execArgv: ['--import', 'tsx', `--max-old-space-size=${INDEX_HEAP_MB}`],
      env: process.env,
      // Its words go to the bench's errors, never among the trace lines.
      stdio: ['ignore', 2, 2, 'ipc'],
    });
    const events = new EventEmitter();
    child.on('message', (message) => events.emit('message', message));
    child.on('exit', (code) => events.emit('exit', code ?? 1));
    child.on('error', () => events.emit('exit', 1));
    return Object.assign(events, {
      get pid() {
        return child.pid;
      },
      postMessage: (message: unknown) => {
        if (child.connected) child.send(message as object);
      },
      kill: () => child.kill(),
    });
  };
}

async function main(): Promise<void> {
  const args = hostArgs(process.argv.slice(2));
  if ('problem' in args) {
    console.error(args.problem);
    process.exit(2);
  }
  const { root, home, data } = args;
  const checkout = load(root);
  const secret = checkout.devSecretFrom(process.env);
  if (!secret) {
    console.error(`The bench host needs ${checkout.DEV_SECRET_ENV}.`);
    process.exit(2);
  }
  const userData = path.join(data, 'data');
  const tmp = path.join(data, 'tmp');
  await mkdir(userData, { recursive: true });
  await mkdir(tmp, { recursive: true });

  const log = (line: string) => console.error(line);
  let stopping: Promise<void> | null = null;
  let serving: { file: string; close(): Promise<void> } | null = null;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      await serving?.close().catch(() => {});
      await core.shutdown().catch(() => {});
    })().finally(() => process.exit(0));
    return stopping;
  };
  const { testServer } = checkout;
  const forkIndex = indexForker(root);
  const core = checkout.composeCore({
    dataRoot: userData,
    isPackaged: false,
    target: `${process.platform}-${process.arch}`,
    electron: testServer.testElectron({
      folder: data,
      home,
      pasteboard: new testServer.FixturePasteboard(),
      log,
      quit: () => void stop(),
    }),
    tools: {
      handlers: new Map(),
      options: new Map(),
      names: new Map(),
      groups: new Map(),
      accepts: new Map(),
      needs: new Map(),
      requirements: new Map(),
      readiness: [],
      launches: new Map(),
    },
    launcher: true,
    launcherAlone: true,
    // No page lives here, as in the core's own process.
    pageOpen: () => true,
    tempDir: tmp,
    feed: null,
    env: {},
    launcherFinders: {
      apps: async () =>
        testServer.LAUNCHER_WORLD.apps.map((app) => ({
          ...app,
          altNames: [],
          mtime: 0,
        })),
      appUses: async () => new Map(),
      // Files are the made-up home's, found as the checkout finds them.
      files: { home },
      ...(forkIndex && { fileIndex: { fork: forkIndex } }),
      captures: {
        find: async () => [],
        stat: async () => null,
        folder: async () => path.join(home, 'Desktop'),
        watch: () => () => {},
      },
    },
    ...(testServer.STAND_IN_ACCESS !== undefined && {
      launcherAccess: () => testServer.STAND_IN_ACCESS,
    }),
  });
  core.start();
  await core.launcher?.service.warm();
  const uid = process.getuid?.() ?? 0;
  serving = await checkout.serveCore({
    core,
    userData,
    packaged: false,
    version: checkout.version,
    keychain: {
      encrypt: async () => {
        throw new Error('Nothing is sealed in the bench.');
      },
      decrypt: async () => {
        throw new Error('Nothing is sealed in the bench.');
      },
    },
    log,
    onLost: () => void stop(),
    env: { [checkout.DEV_SECRET_ENV]: secret.toString('hex') },
    uid,
    verifyPeer: testServer.testServerVerifyPeer(null, uid),
    tmpdir: data,
  });

  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
  // The bench went without stopping it (killed outright): nobody reads its
  // output any more, so it stops rather than run on alone.
  process.stdout.on('error', () => void stop());
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) void stop();
  }, 1_000).unref();

  console.log(
    `bench-host ${JSON.stringify({
      socket: serving.file,
      version: checkout.version,
      indexProcess: forkIndex !== null,
    })}`,
  );
}

if (require.main === module) {
  // What nothing caught is written down, as the core's own process does,
  // and the core carries on.
  process.on('uncaughtException', (error) => console.error('Uncaught:', error));
  process.on('unhandledRejection', (reason) =>
    console.error('Unhandled rejection:', reason),
  );
  main().catch((error: unknown) => {
    console.error(
      error instanceof Error ? (error.stack ?? error.message) : error,
    );
    process.exit(1);
  });
}
