// SPDX-License-Identifier: GPL-3.0-or-later
// Long runs over MCP, end to end over a real Unix socket: a call that waits
// for its jobs while they are quick and tells the app how far they have got,
// one that answers with its jobs' ids or a task when they take longer, tasks
// asked about and cancelled, and cancelling a call, or closing the
// connection, at each point. The jobs are a fake queue behind the method
// table, which sees and stops only the caller's own, as the real one does.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { Registry } from '../src/api/registry';
import { type McpTool, mcpEndpoint, MAX_TASKS } from '../src/mcp/endpoint';
import {
  jobStateOf,
  jobStates,
  JobsUnreadable,
  jobsTask,
  progressOf,
  runAndFollow,
  startedJobs,
  type JobState,
} from '../src/mcp/jobs';
import type { FoundGrant } from '../src/transport/handshake';
import { type CoreServer, listen } from '../src/transport/server';
import { Sessions } from '../src/transport/session';

const uid = process.getuid?.() ?? 0;
let root = '';
let count = 0;
const servers: { close(): Promise<void> }[] = [];

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'olc-mcpj-')));
});
after(async () => {
  for (const server of servers) await server.close();
  await rm(root, { recursive: true, force: true });
});

const KEY = 'olk_mcp_jobs_key';
const NO_JOBS_KEY = 'olk_mcp_no_jobs_key';
const grants: Record<string, FoundGrant> = {
  [KEY]: { id: 'g1', name: 'Claude', scopes: ['tools.run', 'jobs.own'] },
  // Runs tools but may not follow its jobs.
  [NO_JOBS_KEY]: { id: 'g2', name: 'Other', scopes: ['tools.run'] },
};

const MODERN = '2026-07-28';
const TASKS = 'io.modelcontextprotocol/tasks';
const meta = (
  capabilities: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) => ({
  _meta: {
    'io.modelcontextprotocol/protocolVersion': MODERN,
    'io.modelcontextprotocol/clientCapabilities': capabilities,
    ...extra,
  },
});
const withTasks = (extra: Record<string, unknown> = {}) =>
  meta({ extensions: { [TASKS]: {} } }, extra);

const until = async (check: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

type FakeJob = {
  id: string;
  toolId: string;
  input: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  progress: number | null;
  outputs: string[];
  createdAt: number;
  owner: string;
  /** Where its files are: never to reach an AI app. */
  path: string;
};

/** A queue of jobs that never runs anything: each test moves them on. */
class FakeQueue {
  readonly jobs = new Map<string, FakeJob>();
  cancels = 0;
  /** What a new job starts as. */
  start: Partial<FakeJob> = {};

  only(): FakeJob {
    assert.equal(this.jobs.size, 1);
    return [...this.jobs.values()][0];
  }
}

const view = ({ owner: _owner, path: _path, ...job }: FakeJob) => job;

const ENDED = new Set(['done', 'failed', 'cancelled']);

/** A core of sessions and a method table, on a real socket. */
const serve = async (tools: (queue: FakeQueue) => McpTool[] = defaultTools) => {
  const base = path.join(root, `c${(count += 1)}`);
  await mkdir(base);
  const file = path.join(base, 'run', 'core.sock');
  const queue = new FakeQueue();
  const registry = new Registry({ hidden: [root] });
  registry.add({
    name: 'tools.run',
    scope: 'tools.run',
    params: (raw) => {
      const { toolId, count: n = 1 } = raw as {
        toolId: unknown;
        count?: unknown;
      };
      if (toolId === 'refused') throw new Error('This tool is not allowed.');
      return { toolId: String(toolId), n: Number(n) };
    },
    run: (ctx, { toolId, n }) => {
      const made: FakeJob[] = [];
      for (let i = 0; i < n; i += 1) {
        const job: FakeJob = {
          id: randomUUID(),
          toolId,
          input: 'clip.mov',
          status: 'running',
          progress: 0,
          outputs: [],
          createdAt: Date.now(),
          owner: ctx.owner,
          path: `${root}/secret/clip.mov`,
          ...queue.start,
        };
        queue.jobs.set(job.id, job);
        made.push(job);
      }
      return made.map(view);
    },
  });
  registry.add({
    name: 'jobs.list',
    scope: 'jobs.own',
    params: () => undefined,
    run: (ctx) =>
      [...queue.jobs.values()]
        .filter((job) => job.owner === ctx.owner)
        .map(view),
  });
  registry.add({
    name: 'jobs.cancel',
    scope: 'jobs.own',
    params: (raw) => ({ id: String((raw as { id: unknown }).id) }),
    run: (ctx, { id }) => {
      const job = queue.jobs.get(id);
      if (!job || job.owner !== ctx.owner || ENDED.has(job.status)) return;
      queue.cancels += 1;
      job.status = 'cancelled';
    },
  });
  const sessions = new Sessions({
    call: (name, ctx, params) => registry.call(name, ctx, params),
    handshake: {
      packaged: true,
      version: '1.3.0',
      appSecret: async () => Buffer.alloc(32),
      devSecret: () => null,
      grants: (key) => grants[key] ?? null,
    },
    forgetConnection: () => {},
    log: () => {},
    takeover: (client) =>
      client === 'mcp'
        ? mcpEndpoint({ version: '1.3.0', tools: () => tools(queue) })
        : null,
  });
  const server: CoreServer = await listen(file, {
    uid,
    packaged: true,
    verifyPeer: () => ({ uid, pid: 4321, code: 'bridge' }),
    onConnection: sessions.serve,
    onLost: () => {},
  });
  servers.push(server);
  return { file, queue };
};

/** A run tool that waits as long as a test asks. */
const defaultTools = (): McpTool[] => [
  {
    name: 'run',
    description: 'Runs a fake tool.',
    inputSchema: { type: 'object' },
    call: (args, ctx) =>
      runAndFollow(
        ctx,
        { toolId: args.tool ?? 'fake', count: args.count ?? 1 },
        { quickMs: Number(args.quickMs ?? 150), everyMs: 5 },
      ),
  },
];

type Line = Record<string, unknown> & {
  id?: unknown;
  method?: string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
  params?: Record<string, unknown>;
};

type McpClient = {
  socket: Socket;
  closed: Promise<void>;
  read: Line[];
  send(message: unknown): void;
  /** The answer to request `id`, once it comes. */
  answer(id: unknown): Promise<Line>;
  request(id: unknown, method: string, params?: unknown): Promise<Line>;
};

/** A client as the bridge and an AI app make one: a framed `hello`, then
 *  MCP lines either way. */
async function mcpClient(file: string, key = KEY): Promise<McpClient> {
  const socket = connect(file);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.on('error', () => {});
  const closed = new Promise<void>((resolve) =>
    socket.once('close', () => resolve()),
  );
  let frames = 0;
  const read: Line[] = [];
  let lineMode = false;
  let buffer = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (!lineMode && buffer.length >= 5) {
      const length = buffer.readUInt32BE(0);
      if (buffer.length < 5 + length) return;
      const message = JSON.parse(buffer.subarray(5, 5 + length).toString());
      buffer = buffer.subarray(5 + length);
      frames += 1;
      if ((message as { id?: unknown }).id === 0) lineMode = true;
    }
    for (let end = buffer.indexOf(0x0a); end !== -1; ) {
      read.push(JSON.parse(buffer.subarray(0, end).toString()) as Line);
      buffer = buffer.subarray(end + 1);
      end = buffer.indexOf(0x0a);
    }
  });
  await until(() => frames >= 1);
  const body = Buffer.from(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 0,
      method: 'hello',
      params: {
        protocol: [1, 1],
        client: 'mcp',
        version: '1.0.0',
        build: 'packaged',
        key,
      },
    }),
  );
  const header = Buffer.alloc(5);
  header.writeUInt32BE(body.length, 0);
  socket.write(Buffer.concat([header, body]));
  await until(() => lineMode);
  const answer = async (id: unknown) => {
    let found: Line | undefined;
    await until(
      () =>
        (found = read.find(
          (line) => line.id === id && line.method === undefined,
        )) !== undefined,
    );
    return found as Line;
  };
  const client: McpClient = {
    socket,
    closed,
    read,
    send: (message) => socket.write(`${JSON.stringify(message)}\n`),
    answer,
    request: (id, method, params) => {
      client.send({ jsonrpc: '2.0', id, method, params });
      return answer(id);
    },
  };
  return client;
}

const call = (
  ai: McpClient,
  id: unknown,
  args: Record<string, unknown>,
  extra = meta(),
) => {
  ai.send({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'run', arguments: args, ...extra },
  });
};

const progressOfToken = (ai: McpClient, token: unknown) =>
  ai.read
    .filter(
      (line) =>
        line.method === 'notifications/progress' &&
        line.params?.progressToken === token,
    )
    .map((line) => line.params as Record<string, unknown>);

const structured = (line: Line) =>
  line.result?.structuredContent as {
    finished?: boolean;
    jobs: JobState[];
  };

/** No path of the person's files is in anything sent. */
const noPaths = (ai: McpClient) => {
  for (const line of ai.read) {
    assert.ok(!JSON.stringify(line).includes(root), JSON.stringify(line));
  }
};

describe('a job as an AI app is told of it', () => {
  test('is read from what the core listed, and nothing else', () => {
    assert.equal(jobStateOf(null), null);
    assert.equal(jobStateOf({ id: 1, status: 'done' }), null);
    assert.equal(jobStateOf({ id: 'a', status: 'exploded' }), null);
    assert.deepEqual(
      jobStateOf({
        id: 'a',
        toolId: 'convert',
        status: 'running',
        progress: 250,
        outputs: ['a.mp4', 3],
        error: '',
        path: '/Users/someone/a.mov',
      }),
      {
        job: 'a',
        tool: 'convert',
        status: 'running',
        progress: 100,
        outputs: ['a.mp4'],
      },
    );
    assert.equal(
      jobStateOf({ id: 'a', status: 'failed', error: 'x'.repeat(9000) })?.error
        ?.length,
      500,
    );
  });

  test('counts ended jobs whole and queued ones as not begun', () => {
    const state = (
      status: JobState['status'],
      progress: number | null = null,
    ): JobState => ({ job: 'a', tool: 't', status, progress, outputs: [] });
    assert.deepEqual(progressOf([state('queued')]), {
      progress: 0,
      message: 'Queued',
    });
    assert.deepEqual(progressOf([state('running', 40)]), {
      progress: 40,
      message: 'Running, 40%',
    });
    assert.deepEqual(progressOf([state('running')]), {
      progress: 0,
      message: 'Running',
    });
    assert.deepEqual(
      progressOf([state('done'), state('running', 50), state('queued')]),
      { progress: 50, message: '1 of 3 finished' },
    );
    assert.deepEqual(progressOf([state('gone')]), {
      progress: 100,
      message: 'Finished',
    });
  });

  test('is gone when the grant may not see it, and unreadable without the list', async () => {
    const states = await jobStates(
      async () => ({ result: [{ id: 'mine', status: 'queued' }] }),
      ['mine', 'theirs'],
    );
    assert.deepEqual(
      states.map((one) => one.status),
      ['queued', 'gone'],
    );
    await assert.rejects(
      jobStates(
        async () => ({ error: { code: -32003, message: 'Forbidden' } }),
        ['mine'],
      ),
      JobsUnreadable,
    );
  });

  test('is started only from what a run answered', () => {
    assert.equal(startedJobs([]), null);
    assert.equal(startedJobs({ id: 'a' }), null);
    assert.equal(startedJobs([{ id: 'a' }, { id: 2 }]), null);
    assert.deepEqual(startedJobs([{ id: 'a' }, { id: 'b' }]), ['a', 'b']);
  });

  test('as a task, is cancelled only when no job did anything', async () => {
    const task = jobsTask(['a', 'b']);
    const ctx = (list: unknown[]) => ({
      info: {} as never,
      signal: new AbortController().signal,
      call: async () => ({ result: list }),
    });
    assert.deepEqual(
      await task.poll(
        ctx([
          { id: 'a', status: 'cancelled' },
          { id: 'b', status: 'running' },
        ]),
      ),
      { status: 'working', message: '1 of 2 finished' },
    );
    assert.deepEqual(await task.poll(ctx([{ id: 'a', status: 'cancelled' }])), {
      status: 'cancelled',
    });
    const done = await task.poll(
      ctx([
        { id: 'a', status: 'cancelled' },
        { id: 'b', status: 'failed', error: 'No sound' },
      ]),
    );
    assert.equal(done.status, 'completed');
    assert.equal(
      done.status === 'completed' && done.result.isError,
      true,
      'nothing was done, so it is an error',
    );
  });
});

describe('a long run over MCP', () => {
  test('that ends quickly is answered with what it made, with its progress on the way', async (t) => {
    const { file, queue } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());

    call(ai, 1, { quickMs: 5_000 }, meta({}, { progressToken: 'p' }));
    await until(() => queue.jobs.size === 1);
    const job = queue.only();
    await until(() => progressOfToken(ai, 'p').length >= 1);
    job.progress = 60;
    await until(() =>
      progressOfToken(ai, 'p').some((one) => one.progress === 60),
    );
    job.status = 'done';
    job.progress = 100;
    job.outputs = ['clip.mp4'];
    const answered = await ai.answer(1);

    assert.equal(answered.result?.resultType, 'complete');
    assert.equal(answered.result?.isError, undefined);
    assert.deepEqual(structured(answered).jobs, [
      {
        job: job.id,
        tool: 'fake',
        status: 'done',
        progress: 100,
        outputs: ['clip.mp4'],
      },
    ]);
    const sent = progressOfToken(ai, 'p');
    assert.deepEqual(sent[0], {
      progressToken: 'p',
      progress: 0,
      total: 100,
      message: 'Running, 0%',
    });
    // Each is more than the one before, as the protocol asks.
    for (let i = 1; i < sent.length; i += 1) {
      assert.ok(Number(sent[i].progress) > Number(sent[i - 1].progress));
    }
    noPaths(ai);
  });

  test('that takes longer is answered with its job ids, and goes on', async (t) => {
    const { file, queue } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());

    call(ai, 1, { quickMs: 60 });
    const answered = await ai.answer(1);
    const { finished, jobs } = structured(answered);
    assert.equal(finished, false);
    assert.equal(jobs[0].job, queue.only().id);
    assert.equal(answered.result?.isError, undefined);
    assert.equal(queue.only().status, 'running');

    // Cancelling the answered call is too late to stop anything.
    ai.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 1 },
    });
    const pinged = await ai.request(2, 'ping', meta());
    assert.ok(pinged.result);
    assert.equal(queue.only().status, 'running');
    assert.equal(queue.cancels, 0);
  });

  test('is never a task for a client that does not take them', async (t) => {
    const { file } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());

    // A current client that doesn't name the extension.
    call(ai, 1, { quickMs: 30 }, meta({ extensions: {} }));
    assert.equal((await ai.answer(1)).result?.resultType, 'complete');

    // One of the revision before, which has no such extension.
    const legacy = await mcpClient(file);
    t.after(() => legacy.socket.destroy());
    await legacy.request('i', 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: { extensions: { [TASKS]: {} } },
      clientInfo: { name: 'old', version: '1' },
    });
    call(legacy, 1, { quickMs: 30 }, {} as ReturnType<typeof meta>);
    const old = await legacy.answer(1);
    assert.equal(old.result?.resultType, undefined);
    assert.equal(structured(old).finished, false);
    // Nor can it ask about one.
    const asked = await legacy.request(2, 'tasks/get', { taskId: 'tsk_x' });
    assert.equal(asked.error?.code, -32602);
  });

  test('becomes a task a client that takes them can follow to its result', async (t) => {
    const { file, queue } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());

    const found = await ai.request('d', 'server/discover', meta());
    assert.deepEqual(
      (found.result?.capabilities as Record<string, unknown> | undefined)
        ?.extensions,
      { [TASKS]: {} },
    );

    call(ai, 1, { quickMs: 60 }, withTasks());
    const made = await ai.answer(1);
    assert.equal(made.result?.resultType, 'task');
    assert.equal(made.result?.status, 'working');
    assert.match(String(made.result?.taskId), /^tsk_[\w-]{22}$/);
    assert.equal(made.result?.ttlMs, null);
    assert.equal(typeof made.result?.pollIntervalMs, 'number');
    assert.ok(!Number.isNaN(Date.parse(String(made.result?.createdAt))));
    const taskId = made.result?.taskId;

    queue.only().progress = 30;
    const working = await ai.request(2, 'tasks/get', withTasks({}));
    // Asked without naming the task: refused.
    assert.equal(working.error?.code, -32602);
    const asked = await ai.request(3, 'tasks/get', {
      taskId,
      ...withTasks(),
    });
    assert.equal(asked.result?.status, 'working');
    assert.equal(asked.result?.statusMessage, 'Running, 30%');
    assert.equal(asked.result?.resultType, 'complete');
    assert.equal(asked.result?.result, undefined);

    const job = queue.only();
    job.status = 'done';
    job.outputs = ['clip.mp4'];
    const done = await ai.request(4, 'tasks/get', { taskId, ...withTasks() });
    assert.equal(done.result?.status, 'completed');
    const result = done.result?.result as Record<string, unknown>;
    assert.equal(result.resultType, 'complete');
    assert.deepEqual(
      (result.structuredContent as { jobs: JobState[] }).jobs[0].outputs,
      ['clip.mp4'],
    );

    // Once ended it says the same, whatever becomes of the job.
    queue.jobs.clear();
    const again = await ai.request(5, 'tasks/get', { taskId, ...withTasks() });
    assert.equal(again.result?.status, 'completed');
    assert.equal(again.result?.lastUpdatedAt, done.result?.lastUpdatedAt);
    // And can't be cancelled.
    const late = await ai.request(6, 'tasks/cancel', {
      taskId,
      ...withTasks(),
    });
    assert.equal(late.error?.code, -32602);
    noPaths(ai);
  });

  test('as a task, is stopped by cancelling the task', async (t) => {
    const { file, queue } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());

    call(ai, 1, { quickMs: 40, count: 2 }, withTasks());
    const taskId = (await ai.answer(1)).result?.taskId;
    assert.equal(queue.jobs.size, 2);
    const [first] = queue.jobs.values();
    first.status = 'done';

    const cancelled = await ai.request(2, 'tasks/cancel', {
      taskId,
      ...withTasks(),
    });
    assert.equal(cancelled.result?.resultType, 'complete');
    // Only the job that hadn't ended was stopped.
    assert.equal(queue.cancels, 1);
    assert.equal(first.status, 'done');
    const asked = await ai.request(3, 'tasks/get', { taskId, ...withTasks() });
    // One job did what it was asked, so its answer is given.
    assert.equal(asked.result?.status, 'completed');
  });

  test("asked about from another connection, isn't there", async (t) => {
    const { file, queue } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());
    call(ai, 1, { quickMs: 30 }, withTasks());
    const taskId = (await ai.answer(1)).result?.taskId;

    // The same grant on another connection: a task id is no key to it.
    const other = await mcpClient(file);
    t.after(() => other.socket.destroy());
    const asked = await other.request(1, 'tasks/get', {
      taskId,
      ...withTasks(),
    });
    assert.equal(asked.error?.code, -32602);
    assert.equal(asked.error?.message, 'No task has this id.');
    const stopped = await other.request(2, 'tasks/cancel', {
      taskId,
      ...withTasks(),
    });
    assert.equal(stopped.error?.code, -32602);
    assert.equal(queue.cancels, 0);
    assert.equal(queue.only().status, 'running');
  });

  test('cancelled by the app while it waits stops its jobs and is not answered', async (t) => {
    const { file, queue } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());

    call(ai, 'c', { quickMs: 5_000, count: 2 }, withTasks());
    await until(() => queue.jobs.size === 2);
    ai.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'c', reason: 'The person stopped it.' },
    });
    await until(() => queue.cancels === 2);
    for (const job of queue.jobs.values()) {
      assert.equal(job.status, 'cancelled');
    }
    const pinged = await ai.request(2, 'ping', meta());
    assert.ok(pinged.result);
    assert.equal(
      ai.read.some((line) => line.id === 'c'),
      false,
      'a cancelled call is not answered',
    );
  });

  test('leaves its jobs going when the connection closes while it waits', async () => {
    const { file, queue } = await serve();
    const ai = await mcpClient(file);
    call(ai, 1, { quickMs: 5_000 });
    await until(() => queue.jobs.size === 1);
    ai.socket.destroy();
    await ai.closed;
    // Long enough for a stop to have been asked for, if one were.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(queue.cancels, 0);
    assert.equal(queue.only().status, 'running');
  });

  test("is answered at once for a grant that can't follow its jobs", async (t) => {
    const { file, queue } = await serve();
    const ai = await mcpClient(file, NO_JOBS_KEY);
    t.after(() => ai.socket.destroy());
    call(ai, 1, { quickMs: 60_000 }, withTasks());
    const answered = await ai.answer(1);
    assert.equal(answered.result?.resultType, 'complete');
    assert.equal(structured(answered).finished, false);
    assert.equal(queue.only().status, 'running');
  });

  test('that the core refuses is answered with its words', async (t) => {
    const { file, queue } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());
    call(ai, 1, { tool: 'refused' });
    const answered = await ai.answer(1);
    assert.equal(answered.result?.isError, true);
    assert.equal(queue.jobs.size, 0);
    noPaths(ai);
  });

  test('keeps at most so many tasks, forgetting ended ones first', async (t) => {
    const { file, queue } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());
    queue.start = { status: 'queued' };

    const ids: unknown[] = [];
    for (let i = 0; i < MAX_TASKS; i += 1) {
      call(ai, i, { quickMs: 0 }, withTasks());
      ids.push((await ai.answer(i)).result?.taskId);
    }
    // The second task ends, and is asked about so that is known.
    const second = [...queue.jobs.values()][1];
    second.status = 'done';
    const ended = await ai.request('e', 'tasks/get', {
      taskId: ids[1],
      ...withTasks(),
    });
    assert.equal(ended.result?.status, 'completed');

    call(ai, 'n1', { quickMs: 0 }, withTasks());
    await ai.answer('n1');
    // The ended one went, though older ones were still working.
    const gone = await ai.request('g1', 'tasks/get', {
      taskId: ids[1],
      ...withTasks(),
    });
    assert.equal(gone.error?.code, -32602);
    const kept = await ai.request('k', 'tasks/get', {
      taskId: ids[0],
      ...withTasks(),
    });
    assert.equal(kept.result?.status, 'working');

    // With none ended, the oldest goes; its job goes on.
    call(ai, 'n2', { quickMs: 0 }, withTasks());
    await ai.answer('n2');
    const oldest = await ai.request('g2', 'tasks/get', {
      taskId: ids[0],
      ...withTasks(),
    });
    assert.equal(oldest.error?.code, -32602);
    assert.equal([...queue.jobs.values()][0].status, 'queued');
  });

  test('is refused as a task where the call takes none', async (t) => {
    // A tool that answers with a task whatever it was asked: a mistake the
    // endpoint doesn't pass on.
    const { file } = await serve(() => [
      {
        name: 'run',
        description: 'Always a task.',
        inputSchema: { type: 'object' },
        call: async () => ({ task: jobsTask(['a']) }),
      },
    ]);
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());
    call(ai, 1, {});
    const answered = await ai.answer(1);
    assert.equal(answered.error?.code, -32603);
  });
});
