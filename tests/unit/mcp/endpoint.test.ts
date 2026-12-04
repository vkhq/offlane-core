// SPDX-License-Identifier: GPL-3.0-or-later
// The MCP endpoint and its protocol pieces without a socket: lines split
// anywhere, messages read as untrusted, and the limits a connection has.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallOutcome } from '../../../shared/core/errors';
import { mcpEndpoint, type McpTool } from '../../../src/mcp/endpoint';
import {
  eraOf,
  LineReader,
  LineTooLong,
  progressTokenOf,
  readLine,
} from '../../../src/mcp/protocol';
import type { SessionInfo, Takeover } from '../../../src/transport/session';

const info: SessionInfo = {
  connection: 'c1',
  principal: { kind: 'grant', grant: 'g1', name: 'Claude' },
  scopes: new Set(['catalog.read']),
};

const meta = {
  _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  },
};

/** An endpoint on a fake connection: what it writes, and how it is driven. */
function endpoint(
  options: {
    allow?: () => boolean;
    tools?: () => readonly McpTool[];
    maxCalls?: number;
    maxLineBytes?: number;
  } = {},
) {
  const written: Record<string, unknown>[] = [];
  const logged: string[] = [];
  let closed = false;
  const calls: string[] = [];
  const taken: Takeover = {
    info,
    call: async (name): Promise<CallOutcome> => {
      calls.push(name);
      return { result: null };
    },
    allow: options.allow ?? (() => true),
    audit: () => {},
    write: (text) => {
      assert.ok(text.endsWith('\n'));
      assert.equal(text.indexOf('\n'), text.length - 1);
      written.push(JSON.parse(text) as Record<string, unknown>);
      return true;
    },
    close: () => {
      closed = true;
    },
    log: (line) => logged.push(line),
  };
  const handler = mcpEndpoint({
    version: '1.3.0',
    tools: options.tools ?? (() => []),
    ...(options.maxCalls !== undefined && { maxCalls: options.maxCalls }),
    ...(options.maxLineBytes !== undefined && {
      maxLineBytes: options.maxLineBytes,
    }),
  })(taken);
  return {
    written,
    logged,
    calls,
    handler,
    get closed() {
      return closed;
    },
    send: (message: unknown) =>
      handler.data(Buffer.from(`${JSON.stringify(message)}\n`)),
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('reading lines', () => {
  test('gives the same lines however the bytes are split', () => {
    const text = Buffer.from('{"a":1}\n\n{"b":2}\r\n{"c":3}\n');
    for (let size = 1; size <= text.length; size += 1) {
      const reader = new LineReader(64);
      const lines: string[] = [];
      for (let at = 0; at < text.length; at += size) {
        for (const line of reader.push(text.subarray(at, at + size))) {
          lines.push(line.toString());
        }
      }
      assert.deepEqual(
        lines,
        ['{"a":1}', '{"b":2}', '{"c":3}'],
        `size ${size}`,
      );
    }
  });

  test('stops for good at a line longer than the limit, before its end comes', () => {
    const reader = new LineReader(8);
    assert.deepEqual(reader.push(Buffer.from('12345678\n')).length, 1);
    reader.push(Buffer.from('12345'));
    assert.throws(() => reader.push(Buffer.from('6789')), LineTooLong);
    assert.throws(() => reader.push(Buffer.from('\n')), LineTooLong);
  });

  test('reads ids, methods and params as untrusted', () => {
    const read = (text: string) => readLine(Buffer.from(text));
    assert.equal(
      read('{"jsonrpc":"2.0","id":"x","method":"ping"}').type,
      'request',
    );
    assert.equal(read('{"jsonrpc":"2.0","method":"n"}').type, 'notification');
    assert.equal(read('{"jsonrpc":"2.0","id":1,"result":{}}').type, 'response');
    for (const bad of [
      '{"jsonrpc":"2.0","id":1.5,"method":"ping"}',
      '{"jsonrpc":"2.0","id":true,"method":"ping"}',
      `{"jsonrpc":"2.0","id":"${'i'.repeat(200)}","method":"ping"}`,
      '{"jsonrpc":"2.0","id":1,"method":""}',
      '{"jsonrpc":"2.0","id":1,"method":"a\\nb"}',
      '{"jsonrpc":"2.0","id":1,"method":"ping","params":"x"}',
      '"text"',
      'null',
    ]) {
      const line = read(bad);
      assert.equal(line.type, 'invalid', bad);
    }
  });

  test('takes a version only with the client’s capabilities beside it', () => {
    assert.deepEqual(eraOf(meta), { era: 'modern', version: '2026-07-28' });
    assert.deepEqual(eraOf({}), { era: 'unstated' });
    assert.equal(eraOf({ _meta: 'x' }).era, 'refused');
    assert.equal(
      eraOf({ _meta: { 'io.modelcontextprotocol/protocolVersion': 7 } }).era,
      'refused',
    );
    assert.equal(progressTokenOf({ _meta: { progressToken: 3 } }), 3);
    assert.equal(progressTokenOf({ _meta: { progressToken: {} } }), null);
  });
});

describe('the endpoint', () => {
  test('counts every line against the grant, and refuses when over', () => {
    let left = 4;
    const at = endpoint({ allow: () => left-- > 0 });
    at.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: meta });
    at.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    at.handler.data(Buffer.from('not json\n'));
    at.send({ jsonrpc: '2.0', id: 2, method: 'ping', params: meta });
    // Over the limit: a request is told, a line that can't be read isn't.
    at.handler.data(Buffer.from('not json\n'));
    at.send({ jsonrpc: '2.0', id: 3, method: 'ping', params: meta });
    assert.deepEqual(
      at.written.map((line) => [
        line.id,
        (line.error as { code?: number } | undefined)?.code,
      ]),
      [
        [1, undefined],
        [null, -32700],
        [2, undefined],
        [3, -31000],
      ],
    );
  });

  test('refuses more calls at once than its limit, cancelled ones counted until they stop', async () => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const tool: McpTool = {
      name: 'wait',
      description: 'Waits.',
      inputSchema: { type: 'object' },
      call: async () => {
        await held;
        return { content: [] };
      },
    };
    const at = endpoint({ tools: () => [tool], maxCalls: 2 });
    const call = (id: number) =>
      at.send({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'wait', ...meta },
      });
    call(1);
    call(2);
    at.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 1 },
    });
    call(3);
    assert.equal((at.written[0].error as { code: number }).code, -31000);
    // The same id twice while the first is under way.
    call(2);
    assert.equal((at.written[1].error as { code: number }).code, -32600);
    finish();
    await tick();
    await tick();
    // Only the call not cancelled is answered.
    assert.deepEqual(
      at.written.slice(2).map((line) => line.id),
      [2],
    );
    call(4);
    await tick();
    await tick();
    assert.equal(at.written.at(-1)?.id, 4);
  });

  test('answers a tool list that fails, and a tool that throws at once', async () => {
    const thrower: McpTool = {
      name: 'now',
      description: 'Throws.',
      inputSchema: { type: 'object' },
      call: () => {
        throw new Error('at once');
      },
    };
    const at = endpoint({ tools: () => [thrower] });
    at.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'now', ...meta },
    });
    await tick();
    assert.equal((at.written[0].error as { code: number }).code, -32603);

    const broken = endpoint({
      tools: () => {
        throw new Error('no list');
      },
    });
    broken.send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: meta });
    assert.equal((broken.written[0].error as { code: number }).code, -32603);
  });

  test('refuses arguments that are not an object', () => {
    const at = endpoint();
    at.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'x', arguments: [1], ...meta },
    });
    assert.equal((at.written[0].error as { code: number }).code, -32602);
  });

  test('closes the connection on a line too long, and reads nothing after', () => {
    const at = endpoint({ maxLineBytes: 64 });
    at.handler.data(Buffer.from('x'.repeat(65)));
    assert.equal(at.closed, true);
    at.handler.closed();
    at.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: meta });
    assert.equal(at.written.length, 0);
  });
});
