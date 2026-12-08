// SPDX-License-Identifier: GPL-3.0-or-later
// An AI app's whole path to Offlane, on Linux: a core put together for real
// from a checkout, with a fake tool, served on its Unix socket; the test
// bridge started as an AI app starts the real one, with the access key in
// its environment and the development secret beside the socket; and an MCP
// client that is no more than JSON lines on the bridge's stdin and stdout.
// The key finds the grant, the grant runs the tool, the run's progress and
// its result come back. Revoking the grant mid-run closes the connection,
// and the job goes on for the person while the AI app can no longer see it.
//
// The MCP tools served here are this test's own: they reach the core only
// through the connection's calls, as every MCP tool must.

import assert from 'node:assert/strict';
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { connectionOf, LOCAL_CONNECTION } from '../../shared/core/owner';
import type { ToolJob } from '../../shared/tools';
import { connect, type CoreClient } from '../../src/client/client';
import { composeCore, type Core, type ToolModules } from '../../src/compose';
import type { CoreElectron } from '../../src/electron/types';
import type { McpTool, ToolResult } from '../../src/mcp/endpoint';
import { DEV_SECRET_FILE, serveCore, type Serving } from '../../src/serve';
import type { ToolHandler } from '../../src/tools/queue';

const BRIDGE = path.join(__dirname, '..', 'fakes', 'mcp-bridge.mjs');
const MODERN = '2026-07-28';
const LEGACY = '2025-11-25';
/** A tool AI apps may be given; here it is a fake working on links. */
const TOOL = 'transcribe';

let home = '';
const cleanups: (() => unknown)[] = [];

before(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-e2e-')));
});
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await rm(home, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
});

const until = async (check: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Waited too long.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

// --- The fake tool -----------------------------------------------------------

/** One run of the fake tool, driven by the test. */
type Run = {
  /** Reports how far it has got. The queue lets a few a second through, so
   *  a test reports again until what it wants is seen. */
  progress(percent: number): void;
  finish(): void;
  readonly signal: AbortSignal;
};

/**
 * A tool that works on a link, says how far it has got when told to, and
 * writes its text when let finish. Each run is found by its link.
 */
function fakeTool() {
  const runs = new Map<string, Run>();
  const handler: ToolHandler = {
    options: {},
    accepts: 'links',
    run: (context) =>
      new Promise<void>((resolve, reject) => {
        runs.set(context.input, {
          progress: (percent) => context.progress(percent),
          finish: () => {
            const file = context.outputPath('', 'txt');
            void import('node:fs/promises')
              .then(({ writeFile }) => writeFile(file, 'Hello.\n'))
              .then(resolve, reject);
          },
          signal: context.signal,
        });
        context.signal.addEventListener('abort', () =>
          reject(new Error('Cancelled')),
        );
      }),
  };
  const tools: ToolModules = {
    handlers: new Map([[TOOL, handler]]),
    options: new Map([[TOOL, {}]]),
    names: new Map([[TOOL, 'Transcribe']]),
    groups: new Map([[TOOL, 'audio']]),
    accepts: new Map([[TOOL, { id: TOOL, name: 'Transcribe', accepts: [] }]]),
    needs: new Map([[TOOL, []]]),
    requirements: new Map([[TOOL, []]]),
    readiness: [{ id: TOOL }],
    launches: new Map(),
  };
  return { tools, runs };
}

// --- The MCP tools, as this test serves them ---------------------------------

const said = (value: unknown): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  structuredContent: value,
});
const refused = (message: string): ToolResult => ({
  content: [{ type: 'text', text: message }],
  isError: true,
});

const ENDED = new Set(['done', 'failed', 'cancelled']);

/** What an AI app is told of a job: never a path. */
const statusOf = (job: ToolJob) => ({
  job: job.id,
  status: job.status,
  progress: job.progress,
  outputs: job.outputs,
});

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Error('Stopped'));
      },
      { once: true },
    );
  });

const mcpTools: McpTool[] = [
  {
    name: 'run',
    description: 'Runs the tool on a link; with wait, follows it to the end.',
    inputSchema: {
      type: 'object',
      properties: { link: { type: 'string' }, wait: { type: 'boolean' } },
      required: ['link'],
    },
    call: async (args, ctx) => {
      const started = await ctx.call('tools.run', {
        toolId: TOOL,
        links: [args.link],
        values: {},
      });
      if ('error' in started) return refused(started.error.message);
      const [job] = started.result as ToolJob[];
      if (args.wait !== true) return said({ job: job.id });
      for (;;) {
        const listed = await ctx.call('jobs.list');
        if ('error' in listed) return refused(listed.error.message);
        const now = (listed.result as ToolJob[]).find(
          (each) => each.id === job.id,
        );
        if (!now) return refused('That job is no longer there.');
        if (now.progress !== null) ctx.progress(now.progress, 100);
        if (ENDED.has(now.status)) return said(statusOf(now));
        await sleep(10, ctx.signal);
      }
    },
  },
  {
    name: 'job',
    description: 'Tells how a job is getting on.',
    inputSchema: {
      type: 'object',
      properties: { job: { type: 'string' } },
      required: ['job'],
    },
    call: async (args, ctx) => {
      const listed = await ctx.call('jobs.list');
      if ('error' in listed) return refused(listed.error.message);
      const job = (listed.result as ToolJob[]).find(
        (each) => each.id === args.job,
      );
      return job ? said(statusOf(job)) : refused('No such job.');
    },
  },
  {
    name: 'cancel',
    description: 'Stops a job.',
    inputSchema: {
      type: 'object',
      properties: { job: { type: 'string' } },
      required: ['job'],
    },
    call: async (args, ctx) => {
      const outcome = await ctx.call('jobs.cancel', { id: args.job });
      return 'error' in outcome
        ? refused(outcome.error.message)
        : said({ cancelled: true });
    },
  },
];

// --- A core from a checkout, served --------------------------------------------

const unused = () => {
  throw new Error('Not part of this test.');
};

const fakeElectron = (dir: string): CoreElectron => ({
  app: {
    version: () => '0.0.0',
    home: dir,
    downloads: path.join(dir, 'Downloads'),
    logs: path.join(dir, 'logs'),
    appPath: dir,
    resourcesPath: dir,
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

type Served = {
  core: Core;
  serving: Serving;
  runs: Map<string, Run>;
  lines: string[];
};

let made = 0;

async function serve(): Promise<Served> {
  const dir = path.join(home, `c${(made += 1)}`);
  const userData = path.join(dir, 'userData');
  await mkdir(userData, { recursive: true });
  await mkdir(path.join(dir, 'Downloads'));
  const { tools, runs } = fakeTool();
  const core = composeCore({
    dataRoot: userData,
    isPackaged: false,
    target: 'darwin-arm64',
    electron: fakeElectron(dir),
    tools,
    launcher: false,
    pageOpen: (owner) => connectionOf(owner) !== LOCAL_CONNECTION,
    tempDir: dir,
    feed: null,
    env: {},
  });
  const lines: string[] = [];
  // Unpackaged and with no peer check given: the development check and the
  // development secret, as a core run from a checkout uses them.
  const serving = await serveCore({
    core,
    userData,
    packaged: false,
    version: '1.3.0',
    keychain: { encrypt: unused, decrypt: unused },
    log: (line) => lines.push(line),
    onLost: () => {},
    tmpdir: dir,
    mcpTools: () => mcpTools,
  });
  cleanups.push(async () => {
    for (const run of runs.values()) run.finish();
    await serving.close();
    await core.shutdown();
  });
  return { core, serving, runs, lines };
}

/** A grant for one AI app, with the fake tool ticked, and its key. */
const grantFor = (core: Core, name = 'Claude') =>
  core.grants.create(core.grants.parseDraft({ name, tools: [TOOL] }));

/** The person, through the app, let in by the development secret. */
async function person(serving: Serving): Promise<CoreClient> {
  const secret = await readFile(
    path.join(path.dirname(serving.file), DEV_SECRET_FILE),
  );
  const app = await connect(
    serving.file,
    {
      client: 'app',
      version: '1.0.0',
      build: 'development',
      dev: secret.toString('hex'),
    },
    { verifyServer: () => true, reconnect: false },
  );
  cleanups.push(() => app.close());
  return app;
}

// --- An AI app: the bridge, and JSON lines ----------------------------------

type Line = {
  jsonrpc?: unknown;
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

/**
 * An AI app as MCP hosts are: it starts the bridge with the key in its
 * environment, never its arguments, writes requests to its stdin and reads
 * one message per line from its stdout. Nothing of the core's code.
 */
class AiApp {
  readonly child: ChildProcessWithoutNullStreams;
  readonly lines: Line[] = [];
  stdout = '';
  stderr = '';
  code: number | null | undefined = undefined;
  readonly exited: Promise<number | null>;
  #taken = 0;

  constructor(socket: string, key: string) {
    this.child = spawn(process.execPath, [BRIDGE], {
      env: {
        PATH: process.env.PATH ?? '',
        OFFLANE_KEY: key,
        OFFLANE_SOCKET: socket,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdin.on('error', () => {});
    let partial = '';
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.stdout += chunk.toString();
      partial += chunk.toString();
      let end: number;
      while ((end = partial.indexOf('\n')) !== -1) {
        // Every line the bridge writes must be an MCP message.
        this.lines.push(JSON.parse(partial.slice(0, end)) as Line);
        partial = partial.slice(end + 1);
      }
    });
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString();
    });
    this.exited = new Promise((resolve) =>
      this.child.once('exit', (code) => {
        this.code = code;
        resolve(code);
      }),
    );
    cleanups.push(() => {
      if (this.code === undefined) this.child.kill();
      return this.exited;
    });
  }

  send(message: unknown) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /** Asks, and waits for the answer to that id, passing over notices. */
  async request(id: number | string, method: string, params?: unknown) {
    this.send({ jsonrpc: '2.0', id, method, params });
    return this.answerTo(id);
  }

  async answerTo(id: number | string): Promise<Line> {
    let found: Line | undefined;
    await until(() => {
      found = this.lines.find((line) => line.id === id && !line.method);
      return found !== undefined;
    });
    return found as Line;
  }

  /** The progress notices sent so far for `token`. */
  progressOf(token: string): number[] {
    return this.lines
      .filter(
        (line) =>
          line.method === 'notifications/progress' &&
          line.params?.progressToken === token,
      )
      .map((line) => line.params?.progress as number);
  }

  /** Lines not yet looked at by `next`. */
  async next(): Promise<Line> {
    await until(() => this.lines.length > this.#taken);
    return this.lines[this.#taken++];
  }
}

const meta = (extra: Record<string, unknown> = {}) => ({
  _meta: {
    'io.modelcontextprotocol/protocolVersion': MODERN,
    'io.modelcontextprotocol/clientCapabilities': {},
    ...extra,
  },
});

/** A modern `tools/call`, with a progress token if one is given. */
const callOf = (name: string, args: unknown, token?: string) => ({
  name,
  arguments: args,
  ...meta(token === undefined ? {} : { progressToken: token }),
});

/** What a tool's answer said, read back from its text. */
const toldIn = (line: Line): Record<string, unknown> => {
  assert.equal(line.error, undefined, JSON.stringify(line));
  const content = line.result?.content as { type: string; text: string }[];
  assert.equal(content[0].type, 'text');
  return JSON.parse(content[0].text) as Record<string, unknown>;
};

/** Reports `percent` until `seen`. */
const reported = (run: Run, percent: number, seen: () => boolean) =>
  until(() => {
    if (seen()) return true;
    run.progress(percent);
    return false;
  });

const jobIn = (core: Core, id: string) =>
  core.local.tools.list().find((each) => each.id === id);

// --- The tests ---------------------------------------------------------------

describe(
  'an AI app through the bridge, end to end',
  { timeout: 60_000 },
  () => {
    test('its key finds its grant, which runs a tool and is told its progress and result', async () => {
      const { core, serving, runs } = await serve();
      const { grant, key } = grantFor(core);
      const ai = new AiApp(serving.file, key);

      const found = await ai.request(1, 'server/discover', meta());
      assert.deepEqual(found.result?.supportedVersions, [MODERN]);
      assert.deepEqual(serving.clients(), [
        { kind: 'grant', grant: grant.id, name: 'Claude' },
      ]);

      const listed = await ai.request(2, 'tools/list', meta());
      assert.deepEqual(
        ((listed.result?.tools ?? []) as { name: string }[]).map(
          (tool) => tool.name,
        ),
        ['run', 'job', 'cancel'],
      );

      const link = 'https://example.com/talk';
      ai.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: callOf('run', { link, wait: true }, 'p3'),
      });
      await until(() => runs.has(link));
      const run = runs.get(link) as Run;
      await reported(run, 25, () => ai.progressOf('p3').includes(25));
      await reported(run, 60, () => ai.progressOf('p3').includes(60));
      run.finish();

      const told = toldIn(await ai.answerTo(3));
      assert.equal(told.status, 'done');
      assert.deepEqual(told.outputs, ['talk.txt']);
      // Each notice was more than the one before it.
      const seen = ai.progressOf('p3');
      assert.deepEqual(
        seen,
        [...seen].sort((a, b) => a - b),
      );
      assert.equal(
        new Set(seen).size,
        seen.length,
        'no progress is sent twice',
      );

      // The core's own record agrees with what the AI app was told.
      const job = jobIn(core, told.job as string);
      assert.equal(job?.status, 'done');
      assert.deepEqual(job?.outputs, ['talk.txt']);

      // Every line on stdout was an MCP message of JSON-RPC 2.0.
      assert.ok(ai.lines.every((line) => line.jsonrpc === '2.0'));
      assert.ok(!ai.stdout.includes(key) && !ai.stderr.includes(key));
    });

    test('runs without waiting, polls the job and cancels it', async () => {
      const { core, serving, runs } = await serve();
      const { key } = grantFor(core);
      const ai = new AiApp(serving.file, key);

      const link = 'https://example.com/long';
      const started = toldIn(
        await ai.request(1, 'tools/call', callOf('run', { link })),
      );
      const id = started.job as string;
      await until(() => runs.has(link));
      const run = runs.get(link) as Run;
      await reported(run, 10, () => jobIn(core, id)?.progress === 10);

      let polled: Record<string, unknown> = {};
      for (let n = 2; polled.progress !== 10; n += 1) {
        polled = toldIn(
          await ai.request(n, 'tools/call', callOf('job', { job: id })),
        );
        assert.equal(polled.status, 'running');
      }

      const cancelled = await ai.request(
        100,
        'tools/call',
        callOf('cancel', { job: id }),
      );
      assert.deepEqual(toldIn(cancelled), { cancelled: true });
      await until(() => jobIn(core, id)?.status === 'cancelled');
      assert.equal(runs.get(link)?.signal.aborted, true);
      const after = toldIn(
        await ai.request(101, 'tools/call', callOf('job', { job: id })),
      );
      assert.equal(after.status, 'cancelled');
      assert.deepEqual(after.outputs, []);
    });

    test('cancelling a call it is waiting on stops only the waiting', async () => {
      const { core, serving, runs } = await serve();
      const { key } = grantFor(core);
      const ai = new AiApp(serving.file, key);

      const link = 'https://example.com/wait';
      ai.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: callOf('run', { link, wait: true }),
      });
      await until(() => runs.has(link));
      ai.send({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 1, ...meta() },
      });
      // The connection is still there, and the call is never answered.
      await ai.request(2, 'ping', meta());
      assert.equal(
        ai.lines.some((line) => line.id === 1),
        false,
      );
      const [job] = core.local.tools.list();
      assert.equal(job.status, 'running');
      runs.get(link)?.finish();
      await until(() => jobIn(core, job.id)?.status === 'done');
      await ai.request(3, 'ping', meta());
      assert.equal(
        ai.lines.some((line) => line.id === 1),
        false,
      );
    });

    test('revoked mid-run, it is cut off; the job goes on for the person, out of the AI app’s sight', async () => {
      const { core, serving, runs, lines } = await serve();
      const { grant, key } = grantFor(core);
      const other = grantFor(core, 'Another App');
      const ai = new AiApp(serving.file, key);

      const link = 'https://example.com/revoked';
      ai.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: callOf('run', { link, wait: true }, 'p1'),
      });
      await until(() => runs.has(link));
      const run = runs.get(link) as Run;
      await reported(run, 40, () => ai.progressOf('p1').includes(40));

      core.grants.revoke(grant.id);
      // The connection closes, so the bridge ends, without an answer.
      assert.equal(await ai.exited, 0);
      assert.equal(
        ai.lines.some((line) => line.id === 1),
        false,
      );
      assert.ok(lines.some((line) => /Closed 1 connection/.test(line)));
      await until(() => serving.sessions.size === 0);

      // The job is the person's, and goes on.
      const [job] = core.local.tools.list();
      assert.equal(job.status, 'running');
      assert.equal(run.signal.aborted, false);
      const app = await person(serving);
      const theirs = (await app.call('jobs.list')) as ToolJob[];
      assert.equal(
        theirs.find((each) => each.id === job.id)?.status,
        'running',
      );

      // The old key lets nothing in: the bridge fails with nothing on stdout,
      // and says why without the key.
      const again = new AiApp(serving.file, key);
      assert.equal(await again.exited, 1);
      assert.equal(again.stdout, '');
      assert.match(again.stderr, /access key isn't valid/);
      assert.ok(!again.stderr.includes(key));

      // Another AI app can neither follow the job nor stop it.
      const stranger = new AiApp(serving.file, other.key);
      const looked = await stranger.request(
        1,
        'tools/call',
        callOf('job', { job: job.id }),
      );
      assert.equal(looked.result?.isError, true);
      await stranger.request(
        2,
        'tools/call',
        callOf('cancel', { job: job.id }),
      );
      assert.equal(jobIn(core, job.id)?.status, 'running');

      run.finish();
      await until(() => jobIn(core, job.id)?.status === 'done');
      const done = (await app.call('jobs.list')) as ToolJob[];
      assert.equal(done.find((each) => each.id === job.id)?.status, 'done');
    });

    test('an app of the revision before starts with initialize, then lists and calls', async () => {
      const { core, serving, runs } = await serve();
      const { key } = grantFor(core);
      const ai = new AiApp(serving.file, key);

      const started = await ai.request(1, 'initialize', {
        protocolVersion: LEGACY,
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      });
      assert.equal(started.result?.protocolVersion, LEGACY);
      assert.deepEqual(started.result?.serverInfo, {
        name: 'offlane',
        title: 'Offlane',
        version: '1.3.0',
      });
      ai.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      const listed = await ai.request(2, 'tools/list', {});
      assert.equal(((listed.result?.tools ?? []) as unknown[]).length, 3);

      const link = 'https://example.com/legacy';
      ai.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'run',
          arguments: { link, wait: true },
          _meta: { progressToken: 7 },
        },
      });
      await until(() => runs.has(link));
      await reported(runs.get(link) as Run, 50, () =>
        ai.lines.some(
          (line) =>
            line.method === 'notifications/progress' &&
            line.params?.progressToken === 7,
        ),
      );
      runs.get(link)?.finish();
      assert.equal(toldIn(await ai.answerTo(3)).status, 'done');
    });

    test('the AI app going ends the bridge and its connection, never its job', async () => {
      const { core, serving, runs } = await serve();
      const { key } = grantFor(core);
      const ai = new AiApp(serving.file, key);

      const link = 'https://example.com/left';
      toldIn(await ai.request(1, 'tools/call', callOf('run', { link })));
      await until(() => runs.has(link));

      ai.child.stdin.end();
      assert.equal(await ai.exited, 0);
      await until(() => serving.sessions.size === 0);
      const [job] = core.local.tools.list();
      assert.equal(job.status, 'running');
      runs.get(link)?.finish();
      await until(() => jobIn(core, job.id)?.status === 'done');
    });

    test('a line it can’t read is answered, and the bridge carries on', async () => {
      const { core, serving } = await serve();
      const { key } = grantFor(core);
      const ai = new AiApp(serving.file, key);

      ai.child.stdin.write('not json\n');
      const answer = await ai.next();
      assert.equal(answer.error?.code, -32700);
      const pong = await ai.request(1, 'ping', meta());
      assert.ok(pong.result);
      await ai.request(2, 'no/such', meta()).then((line) => {
        assert.equal(line.error?.code, -32601);
      });
    });
  },
);
