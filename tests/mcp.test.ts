// SPDX-License-Identifier: GPL-3.0-or-later
// An AI app's MCP connection, end to end over a real Unix socket: the framed
// `hello` as the bridge sends it, then MCP lines, for a client of the current
// revision and one of the revision before. Every tool call reaches the method
// table as the grant, so what the grant may not do stays refused.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import type { CallOutcome } from '../shared/core/errors';
import { grantableScopes } from '../shared/core/scopes';
import type { AuditEntry } from '../src/api/method';
import { Registry } from '../src/api/registry';
import {
  type McpTool,
  mcpEndpoint,
  type ToolContext,
} from '../src/mcp/endpoint';
import { LEGACY_VERSION, MAX_LINE_BYTES } from '../src/mcp/protocol';
import { serveCore, type ServedCore } from '../src/serve';
import type { FoundGrant } from '../src/transport/handshake';
import { type CoreServer, listen } from '../src/transport/server';
import { Sessions } from '../src/transport/session';

const uid = process.getuid?.() ?? 0;
let root = '';
let count = 0;
const servers: { close(): Promise<void> }[] = [];

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'olc-mcp-')));
});
after(async () => {
  for (const server of servers) await server.close();
  await rm(root, { recursive: true, force: true });
});

const appSecret = randomBytes(32);
const KEY = 'olk_mcp_test_key';
const grants: Record<string, FoundGrant> = {
  [KEY]: { id: 'g1', name: 'Claude', scopes: [...grantableScopes] },
};

const MODERN = '2026-07-28';
const meta = (extra: Record<string, unknown> = {}) => ({
  _meta: {
    'io.modelcontextprotocol/protocolVersion': MODERN,
    'io.modelcontextprotocol/clientCapabilities': {},
    ...extra,
  },
});

const until = async (check: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** What the tools saw, for each test to look at. */
type Seen = {
  slow: ToolContext | null;
  release: () => void;
};

const toolsFor = (seen: Seen): McpTool[] => [
  {
    name: 'echo',
    description: 'Gives back what it is sent.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    annotations: { readOnlyHint: true },
    call: async (args, ctx) => {
      const outcome = await ctx.call('test.echo', args);
      return 'result' in outcome
        ? { content: [{ type: 'text', text: JSON.stringify(outcome.result) }] }
        : {
            content: [{ type: 'text', text: outcome.error.message }],
            isError: true,
          };
    },
  },
  {
    // Asks for something no grant may have: the method table refuses it.
    name: 'settings',
    description: 'Reads settings.',
    inputSchema: { type: 'object' },
    call: async (_args, ctx) => {
      const outcome: CallOutcome = await ctx.call('test.settings');
      return 'error' in outcome
        ? {
            content: [{ type: 'text', text: String(outcome.error.code) }],
            isError: true,
          }
        : { content: [{ type: 'text', text: 'read' }] };
    },
  },
  {
    name: 'slow',
    description: 'Takes its time.',
    inputSchema: { type: 'object' },
    call: (_args, ctx) =>
      new Promise((resolve, reject) => {
        seen.slow = ctx;
        ctx.progress(1, 3, 'Starting');
        ctx.progress(1, 3, 'Not more than before, so not sent');
        ctx.progress(2, 3);
        seen.release = () =>
          resolve({ content: [{ type: 'text', text: 'done' }] });
        ctx.signal.addEventListener('abort', () =>
          reject(new Error('stopped')),
        );
      }),
  },
  {
    name: 'boom',
    description: 'Fails.',
    inputSchema: { type: 'object' },
    call: () => Promise.reject(new Error('/Users/someone/secret.txt')),
  },
];

/** A core of sessions and a method table, on a real socket. */
const serve = async () => {
  const base = path.join(root, `c${(count += 1)}`);
  await mkdir(base);
  const file = path.join(base, 'run', 'core.sock');
  const registry = new Registry({ hidden: [root] });
  registry.add({
    name: 'test.echo',
    scope: 'catalog.read',
    params: (raw) => raw,
    run: (ctx, params) => {
      ctx.audit({ method: 'test.echo', outcome: 'done' });
      return { params, owner: ctx.owner, principal: ctx.principal.kind };
    },
  });
  registry.add({
    name: 'test.settings',
    scope: 'settings',
    params: () => null,
    run: () => 'secret',
  });
  const audited: AuditEntry[] = [];
  const seen: Seen = { slow: null, release: () => {} };
  const lines: string[] = [];
  const sessions = new Sessions({
    call: (name, ctx, params) => registry.call(name, ctx, params),
    handshake: {
      packaged: true,
      version: '1.3.0',
      appSecret: async () => appSecret,
      devSecret: () => null,
      grants: (key) => grants[key] ?? null,
    },
    forgetConnection: () => {},
    audit: (_principal, entry) => audited.push(entry),
    log: (line) => lines.push(line),
    takeover: (client) =>
      client === 'mcp'
        ? mcpEndpoint({ version: '1.3.0', tools: () => toolsFor(seen) })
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
  return { file, sessions, audited, seen, lines };
};

type Line = Record<string, unknown> & {
  id?: unknown;
  method?: string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
  params?: Record<string, unknown>;
};

/** The text of a tool call's first piece of content. */
const textOf = (line: Line): string => {
  const content = line.result?.content as { text: string }[] | undefined;
  assert.ok(content?.[0], JSON.stringify(line));
  return content[0].text;
};

type McpClient = {
  socket: Socket;
  closed: Promise<void>;
  read: Line[];
  send(message: unknown): void;
  raw(text: string | Buffer): void;
  next(): Promise<Line>;
  request(id: unknown, method: string, params?: unknown): Promise<Line>;
};

/**
 * A client as the bridge and an AI app make one: a framed `hello` with the
 * key, the welcome, then MCP lines either way. Nothing of the core's code.
 */
async function mcpClient(
  file: string,
  options: { early?: string } = {},
): Promise<McpClient> {
  const socket = connect(file);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.on('error', () => {});
  const closed = new Promise<void>((resolve) =>
    socket.once('close', () => resolve()),
  );
  const frames: unknown[] = [];
  const read: Line[] = [];
  let lineMode = false;
  let buffer = Buffer.alloc(0);
  const drain = () => {
    while (!lineMode && buffer.length >= 5) {
      const length = buffer.readUInt32BE(0);
      if (buffer.length < 5 + length) return;
      const message = JSON.parse(buffer.subarray(5, 5 + length).toString());
      buffer = buffer.subarray(5 + length);
      frames.push(message);
      // The welcome is the last frame; MCP lines follow it.
      if ((message as { id?: unknown }).id === 0) lineMode = true;
    }
    while (lineMode) {
      const end = buffer.indexOf(0x0a);
      if (end === -1) return;
      const text = buffer.subarray(0, end).toString();
      buffer = buffer.subarray(end + 1);
      read.push(JSON.parse(text) as Line);
    }
  };
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    drain();
  });
  const frame = (message: unknown) => {
    const body = Buffer.from(JSON.stringify(message));
    const header = Buffer.alloc(5);
    header.writeUInt32BE(body.length, 0);
    socket.write(Buffer.concat([header, body]));
  };
  await until(() => frames.length >= 1);
  frame({
    jsonrpc: '2.0',
    id: 0,
    method: 'hello',
    params: {
      protocol: [1, 1],
      client: 'mcp',
      version: '1.0.0',
      build: 'packaged',
      key: KEY,
    },
  });
  if (options.early !== undefined) socket.write(options.early);
  let taken = 0;
  const next = async () => {
    await until(() => read.length > taken);
    return read[taken++];
  };
  const client: McpClient = {
    socket,
    closed,
    read,
    send: (message) => socket.write(`${JSON.stringify(message)}\n`),
    raw: (text) => socket.write(text),
    next,
    request: async (id, method, params) => {
      client.send({ jsonrpc: '2.0', id, method, params });
      return next();
    },
  };
  if (options.early === undefined) {
    await until(() => lineMode);
    const welcome = frames[1] as { result?: { principal?: { kind: string } } };
    assert.equal(welcome.result?.principal?.kind, 'grant');
  }
  return client;
}

describe('an AI app over MCP', () => {
  test('of the current revision discovers, lists and calls as its grant', async (t) => {
    const { file, audited } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());

    const found = await ai.request('d', 'server/discover', meta());
    assert.equal(found.id, 'd');
    assert.deepEqual(found.result?.supportedVersions, [MODERN]);
    assert.deepEqual(found.result?.capabilities, {
      tools: {},
      extensions: { 'io.modelcontextprotocol/tasks': {} },
    });
    assert.equal(found.result?.resultType, 'complete');
    assert.deepEqual(
      (found.result?._meta as Record<string, unknown> | undefined)?.[
        'io.modelcontextprotocol/serverInfo'
      ],
      { name: 'offlane', title: 'Offlane', version: '1.3.0' },
    );

    const listed = await ai.request(1, 'tools/list', meta());
    const tools = listed.result?.tools as { name: string }[];
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['echo', 'settings', 'slow', 'boom'],
    );
    assert.deepEqual(tools[0], {
      name: 'echo',
      description: 'Gives back what it is sent.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      annotations: { readOnlyHint: true },
    });
    assert.equal(listed.result?.cacheScope, 'private');
    assert.equal(listed.result?.resultType, 'complete');

    const called = await ai.request(2, 'tools/call', {
      name: 'echo',
      arguments: { text: 'hi' },
      ...meta(),
    });
    assert.equal(called.result?.resultType, 'complete');
    assert.equal(called.result?.isError, undefined);
    const text = textOf(called);
    const echoed = JSON.parse(text) as Record<string, unknown>;
    assert.deepEqual(echoed.params, { text: 'hi' });
    assert.equal(echoed.principal, 'grant');
    assert.match(String(echoed.owner), /^[\w-]+:0$/);
    // The grant's call is audited as any other of its calls.
    assert.deepEqual(audited, [{ method: 'test.echo', outcome: 'done' }]);
  });

  test('of the revision before opens with initialize, then lists and calls', async (t) => {
    const { file } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());

    assert.deepEqual((await ai.request(1, 'ping')).result, {});
    const opened = await ai.request(2, 'initialize', {
      protocolVersion: LEGACY_VERSION,
      capabilities: { roots: {}, elicitation: {} },
      clientInfo: { name: 'host', version: '1' },
    });
    assert.deepEqual(opened.result, {
      protocolVersion: LEGACY_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'offlane', title: 'Offlane', version: '1.3.0' },
      instructions: opened.result?.instructions,
    });
    assert.equal(typeof opened.result?.instructions, 'string');
    ai.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    const listed = await ai.request(3, 'tools/list');
    assert.equal((listed.result?.tools as unknown[] | undefined)?.length, 4);
    // Fields of the current revision only: none in answers to the one before.
    assert.equal(listed.result?.resultType, undefined);
    assert.equal(listed.result?.ttlMs, undefined);

    const called = await ai.request(4, 'tools/call', {
      name: 'echo',
      arguments: { text: 'older' },
    });
    assert.match(textOf(called), /older/);
    assert.equal(called.result?.resultType, undefined);
  });

  test('asks one of the revision before to say its version, but answers a ping', async (t) => {
    const { file } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());
    const unstated = await ai.request(1, 'tools/list');
    assert.equal(unstated.error?.code, -32602);
    // Discovery belongs to the current revision.
    assert.equal((await ai.request(2, 'server/discover')).error?.code, -32602);
    assert.deepEqual((await ai.request(3, 'ping')).result, {});
  });

  test('names the versions it speaks to a request of another', async (t) => {
    const { file } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());
    const answer = await ai.request(1, 'tools/list', {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '1900-01-01',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    });
    assert.equal(answer.error?.code, -32022);
    assert.deepEqual(answer.error?.data, {
      supported: [MODERN],
      requested: '1900-01-01',
    });
    const noCapabilities = await ai.request(2, 'tools/list', {
      _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN },
    });
    assert.equal(noCapabilities.error?.code, -32602);
  });

  test('refuses unknown methods and tools without repeating what was sent', async (t) => {
    const { file } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());
    const method = await ai.request(1, 'resources/list', meta());
    assert.equal(method.error?.code, -32601);
    const tool = await ai.request(2, 'tools/call', {
      name: '/Users/someone/.ssh/id_ed25519',
      ...meta(),
    });
    assert.equal(tool.error?.code, -32602);
    assert.ok(!tool.error?.message.includes('.ssh'));
    const paged = await ai.request(3, 'tools/list', { cursor: 'x', ...meta() });
    assert.equal(paged.error?.code, -32602);
    // `initialize`'s own lifecycle notification and others ask for nothing.
    ai.send({ jsonrpc: '2.0', method: 'notifications/whatever' });
    assert.deepEqual((await ai.request(4, 'ping', meta())).result, {
      resultType: 'complete',
      _meta: {
        'io.modelcontextprotocol/serverInfo': {
          name: 'offlane',
          title: 'Offlane',
          version: '1.3.0',
        },
      },
    });
  });

  test('answers a malformed line with an error and keeps the connection', async (t) => {
    const { file } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());

    ai.raw('{"jsonrpc": "2.0", "id": 1, "method": \n');
    let answer = await ai.next();
    assert.equal(answer.error?.code, -32700);
    assert.equal(answer.id, null);

    for (const bad of [
      '[{"jsonrpc":"2.0","id":1,"method":"ping"}]',
      '{"jsonrpc":"1.0","id":2,"method":"ping"}',
      '{"jsonrpc":"2.0","id":null,"method":"ping"}',
      '{"jsonrpc":"2.0","id":3,"method":"ping","params":[1]}',
      '{"jsonrpc":"2.0","id":4}',
      `${'['.repeat(100)}${']'.repeat(100)}`,
    ]) {
      ai.raw(`${bad}\n`);
      answer = await ai.next();
      assert.ok(answer.error, bad);
      assert.ok([-32600, -32700].includes(answer.error.code), bad);
    }
    // Not UTF-8.
    ai.raw(Buffer.from([0xff, 0xfe, 0x0a]));
    assert.equal((await ai.next()).error?.code, -32700);
    // A response from the client has nothing to match, and is dropped.
    ai.raw('{"jsonrpc":"2.0","id":9,"result":{}}\r\n\n');

    answer = await ai.request(5, 'ping', meta());
    assert.equal(answer.id, 5);
    assert.ok(answer.result);
  });

  test('closes a connection that sends a line over 1 MiB', async (t) => {
    const { file, lines } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());
    // Just under the limit is read, and answered.
    const fits = `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"${'x'.repeat(MAX_LINE_BYTES - 200)}"}}`;
    ai.raw(`${fits}\n`);
    assert.equal((await ai.next()).id, 1);
    // One byte over, and no newline is waited for.
    ai.raw('y'.repeat(MAX_LINE_BYTES + 1));
    await ai.closed;
    assert.ok(lines.some((line) => /too long/.test(line)));
  });

  test('sends progress while a call is open, and stops on cancel without answering', async (t) => {
    const { file, seen } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());

    ai.send({
      jsonrpc: '2.0',
      id: 'run-1',
      method: 'tools/call',
      params: { name: 'slow', ...meta({ progressToken: 'p1' }) },
    });
    const first = await ai.next();
    assert.deepEqual(first, {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: {
        progressToken: 'p1',
        progress: 1,
        total: 3,
        message: 'Starting',
      },
    });
    const second = await ai.next();
    assert.deepEqual(second.params, {
      progressToken: 'p1',
      progress: 2,
      total: 3,
    });

    ai.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'run-1', reason: 'Not needed.' },
    });
    await until(() => seen.slow?.signal.aborted === true);
    // Nothing more is sent for it: the next line is the ping's answer.
    seen.slow?.progress(3, 3);
    const after = await ai.request(7, 'ping', meta());
    assert.equal(after.id, 7);
  });

  test('sends no progress unless asked, and answers when the call ends', async (t) => {
    const { file, seen } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());
    ai.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'slow', ...meta() },
    });
    await until(() => seen.slow !== null);
    seen.release();
    const answer = await ai.next();
    assert.equal(answer.id, 1);
    assert.deepEqual(answer.result?.content, [{ type: 'text', text: 'done' }]);
  });

  test("gives a tool only the grant's own reach", async (t) => {
    const { file } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());
    const answer = await ai.request(1, 'tools/call', {
      name: 'settings',
      ...meta(),
    });
    assert.equal(answer.result?.isError, true);
    assert.deepEqual(answer.result?.content, [
      { type: 'text', text: '-32003' },
    ]);
  });

  test('answers a tool that fails without saying what it held', async (t) => {
    const { file, lines } = await serve();
    const ai = await mcpClient(file);
    t.after(() => ai.socket.destroy());
    const answer = await ai.request(1, 'tools/call', {
      name: 'boom',
      ...meta(),
    });
    assert.equal(answer.error?.code, -32603);
    assert.ok(!JSON.stringify(answer).includes('/Users'));
    assert.ok(!lines.some((line) => line.includes('/Users')));
  });

  test('stops its calls when the connection closes', async () => {
    const { file, seen, sessions } = await serve();
    const ai = await mcpClient(file);
    ai.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'slow', ...meta() },
    });
    await until(() => seen.slow !== null);
    ai.socket.destroy();
    await until(() => seen.slow?.signal.aborted === true);
    await until(() => sessions.size === 0);
  });

  test('is closed when it speaks MCP before it is let in', async () => {
    const { file, sessions } = await serve();
    const ai = await mcpClient(file, {
      early: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
    });
    await ai.closed;
    assert.equal(ai.read.length, 0);
    await until(() => sessions.size === 0);
  });

  test('is cut off at once when its grant is', async () => {
    const { file, sessions, seen } = await serve();
    const ai = await mcpClient(file);
    ai.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'slow', ...meta() },
    });
    await until(() => seen.slow !== null);
    assert.equal(sessions.closeGrant('g1'), 1);
    await ai.closed;
    assert.equal(seen.slow?.signal.aborted, true);
  });
});

describe('the served core', () => {
  test('speaks MCP to an AI app and frames to everyone else', async () => {
    const dir = path.join(root, `served${(count += 1)}`);
    await mkdir(path.join(dir, 'userData'), { recursive: true });
    const registry = new Registry({ hidden: [root] });
    registry.add({
      name: 'test.echo',
      scope: 'catalog.read',
      params: (raw) => raw,
      run: (_ctx, params) => params,
    });
    const core = {
      registry,
      hub: { on: () => () => {} },
      grants: {
        verifyKey: (key: unknown) => (key === KEY ? grants[KEY] : null),
        // A grant with no tools ticked.
        active: () => ({ tools: [] }),
        onCut: () => () => {},
      },
      audit: { record: () => {} },
      forgetConnection: () => {},
      local: {
        tools: {
          ownerOf: () => undefined,
          optionsOf: () => undefined,
          takes: () => 'files',
        },
      },
    } as unknown as ServedCore;
    const serving = await serveCore({
      core,
      userData: path.join(dir, 'userData'),
      packaged: true,
      version: '1.3.0',
      keychain: {
        encrypt: () => Promise.reject(new Error('unused')),
        decrypt: () => Promise.reject(new Error('unused')),
      },
      log: () => {},
      onLost: () => {},
      tmpdir: dir,
      verifyPeer: () => ({ uid, pid: 4321, code: 'bridge' }),
      appSecret: async () => appSecret,
    });
    servers.push(serving);

    const ai = await mcpClient(serving.file);
    const found = await ai.request(1, 'server/discover', meta());
    assert.deepEqual(found.result?.supportedVersions, [MODERN]);
    // With no tools ticked, it is offered only what follows its own jobs
    // and lists the tools, and nothing that runs one.
    const listed = await ai.request(2, 'tools/list', meta());
    assert.deepEqual(
      (listed.result!.tools as { name: string }[]).map((tool) => tool.name),
      ['offlane_list_tools', 'offlane_job', 'offlane_cancel'],
    );
    const called = await ai.request(3, 'tools/call', {
      name: 'echo',
      ...meta(),
    });
    assert.equal(called.error?.code, -32602);
    ai.socket.destroy();
  });
});
