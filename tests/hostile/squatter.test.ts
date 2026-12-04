// SPDX-License-Identifier: GPL-3.0-or-later
// A program that took the core's socket: the client library against a
// squatter. One that fails the client's check of it hears nothing at all,
// not even a hello, so never a key. One that passes it (as anything does on
// a developer's Mac, where there is no signature to read) is given no more
// than the key the client was already told to send, and whatever it sends
// back, from a frame of four gigabytes to answers for calls never made, the
// client fails cleanly with a plain fault and its program goes on.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { FrameKind } from '../../shared/core/wire';
import {
  connect,
  CoreCallError,
  type CoreClient,
  CoreConnectError,
  type CoreEvent,
  type VerifyServer,
} from '../../src/client/client';
import {
  encodeFrame,
  encodeMessage,
  MessageReader,
} from '../../src/transport/frames';
import { hostileBase, sleep, until } from './harness';

const KEY = `olk_${'K'.repeat(43)}`;

let base = '';
let made = 0;
const servers: Server[] = [];
const clients: CoreClient[] = [];
const escaped: unknown[] = [];
const onEscape = (error: unknown) => escaped.push(error);

before(async () => {
  process.on('uncaughtException', onEscape);
  process.on('unhandledRejection', onEscape);
  base = await hostileBase();
});
after(async () => {
  process.off('uncaughtException', onEscape);
  process.off('unhandledRejection', onEscape);
  for (const client of clients) client.close();
  for (const server of servers) {
    await new Promise<void>((done) => server.close(() => done()));
  }
  await rm(base, { recursive: true, force: true });
});

type Visit = {
  socket: Socket;
  /** The hello's id, once the client sent one. */
  hello: number | null;
  /** Every call the client made after it, by id. */
  calls: number[];
};

type Squatter = {
  file: string;
  /** Every byte any client sent it. */
  heard: Buffer[];
  visits: Visit[];
};

/**
 * A server at a socket's path that plays a part: `greet` is what it says
 * first, `answer` what it says to the hello, `after` what it does once a
 * call comes. What it hears is kept, so a test can tell what leaked.
 */
async function squatter(part: {
  greet?: (socket: Socket) => void;
  answer?: (visit: Visit, challenge: { connection: string }) => void;
  after?: (visit: Visit, id: number) => void;
}): Promise<Squatter> {
  const file = path.join(base, `s${(made += 1)}.sock`);
  const heard: Buffer[] = [];
  const visits: Visit[] = [];
  const server = createServer((socket) => {
    const visit: Visit = { socket, hello: null, calls: [] };
    visits.push(visit);
    const connection = `c${visits.length}`;
    const reader = new MessageReader('core');
    socket.on('error', () => {});
    socket.on('data', (chunk: Buffer) => {
      heard.push(chunk);
      let messages;
      try {
        messages = reader.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const message of messages) {
        if (message.type !== 'request') continue;
        if (visit.hello === null && message.message.method === 'hello') {
          visit.hello = message.message.id;
          part.answer?.(visit, { connection });
        } else {
          visit.calls.push(message.message.id);
          part.after?.(visit, message.message.id);
        }
      }
    });
    if (part.greet) part.greet(socket);
    else socket.write(challenge(connection));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(file, () => done()));
  return { file, heard, visits };
}

const challenge = (connection: string) =>
  encodeMessage({
    jsonrpc: '2.0',
    method: 'challenge',
    params: { nonce: randomBytes(32).toString('hex'), connection },
  });

const welcome = (visit: Visit, connection: string) =>
  encodeMessage({
    jsonrpc: '2.0',
    id: visit.hello ?? 0,
    result: {
      protocol: 1,
      core: '9.9.9',
      principal: { kind: 'grant', name: 'Squatter' },
      scopes: [],
      connection,
    },
  });

/** A JSON frame as written, with none of the wire's checks of its shape. */
const raw = (message: unknown) =>
  encodeFrame(FrameKind.json, Buffer.from(JSON.stringify(message)));

/** A frame header with no body: a promise of that many bytes. */
const header = (length: number, kind = 0) => {
  const out = Buffer.alloc(5);
  out.writeUInt32BE(length, 0);
  out[4] = kind;
  return out;
};

const hello = {
  client: 'mcp',
  version: '1.0.0',
  build: 'development' as const,
  key: KEY,
};

async function faultOf(
  squat: Squatter,
  verifyServer: VerifyServer = () => true,
) {
  try {
    const client = await connect(squat.file, hello, {
      verifyServer,
      reconnect: false,
      verifyWithinMs: 200,
      handshakeWithinMs: 500,
    });
    clients.push(client);
    return null;
  } catch (error) {
    assert.ok(error instanceof CoreConnectError);
    // What the program shows is short and plain, and never the key.
    assert.ok(!error.message.includes(KEY));
    assert.ok(!error.message.includes(base));
    return error.fault;
  }
}

describe('a squatter at the socket', { timeout: 60_000 }, () => {
  test('failing the check, it hears nothing, however it greets', async () => {
    for (const greet of [
      undefined,
      (socket: Socket) => socket.write(header(0xffffffff)),
      (socket: Socket) => socket.destroy(),
    ]) {
      const squat = await squatter({ greet });
      for (const verifyServer of [
        () => false,
        () => {
          throw new Error('Not signed.');
        },
        () => new Promise<boolean>(() => {}),
      ]) {
        const fault = await faultOf(squat, verifyServer);
        assert.ok(fault === 'not-core' || fault === 'broken', String(fault));
      }
      await sleep(50);
      assert.equal(Buffer.concat(squat.heard).length, 0);
    }
  });

  test('passing it, a squatter that breaks the handshake is not believed', async () => {
    const answers: ((visit: Visit, said: { connection: string }) => void)[] = [
      // A frame of four gigabytes promised as the answer.
      ({ socket }) => socket.write(header(0xffffffff)),
      // Binary with nothing waiting for it.
      ({ socket }) =>
        socket.write(encodeFrame(FrameKind.binary, Buffer.from('x'))),
      // A frame of a kind no one sends.
      ({ socket }) => socket.write(header(1, 9)),
      // Welcome for another connection, as if it relayed another's.
      (visit) => visit.socket.write(welcome(visit, 'someone-else')),
      // Welcome for a version never asked for.
      (visit, said) =>
        visit.socket.write(
          raw({
            jsonrpc: '2.0',
            id: visit.hello ?? 0,
            result: {
              protocol: 99,
              core: '9',
              principal: { kind: 'app', name: 'x' },
              scopes: ['launcher'],
              connection: said.connection,
            },
          }),
        ),
      // An answer to a different id.
      (visit, said) =>
        visit.socket.write(
          welcome({ ...visit, hello: (visit.hello ?? 0) + 1 }, said.connection),
        ),
      // A request to the client, as if it served it.
      ({ socket }) =>
        socket.write(
          raw({
            jsonrpc: '2.0',
            id: 1,
            method: 'files.read',
            params: {},
          }),
        ),
      // Deep nesting, past what the wire reads.
      ({ socket }) =>
        socket.write(
          encodeFrame(
            FrameKind.json,
            Buffer.from(
              `{"jsonrpc":"2.0","id":1,"result":${'['.repeat(5000)}${']'.repeat(5000)}}`,
            ),
          ),
        ),
      // Text that isn't JSON, and half of a pair on its own.
      ({ socket }) =>
        socket.write(
          encodeFrame(
            FrameKind.json,
            Buffer.from('{"jsonrpc":"2.0","id":1,"result":"\\ud800'),
          ),
        ),
      // Hanging up mid-frame.
      ({ socket }) => {
        socket.write(header(100));
        socket.end(Buffer.from('{"json'));
      },
      // Saying nothing at all.
      () => {},
    ];
    for (const answer of answers) {
      const squat = await squatter({ answer });
      const fault = await faultOf(squat);
      assert.ok(
        fault === 'broken' || fault === 'timeout',
        `${String(fault)} for ${answer.toString().slice(0, 60)}`,
      );
    }
    // Greeting wrongly before any hello: the client sends nothing more.
    for (const greet of [
      (socket: Socket) => socket.write(header(0xffffffff)),
      (socket: Socket) =>
        socket.write(raw({ jsonrpc: '2.0', id: 1, result: {} })),
      (socket: Socket) =>
        socket.write(
          raw({
            jsonrpc: '2.0',
            method: 'challenge',
            params: { nonce: 'short', connection: 'c' },
          }),
        ),
    ]) {
      const squat = await squatter({ greet });
      assert.equal(await faultOf(squat), 'broken');
      await sleep(20);
      assert.equal(Buffer.concat(squat.heard).length, 0);
    }
    assert.deepEqual(escaped, []);
  });

  test('once let in by a squatter, nothing it sends harms the program', async () => {
    const sent: string[] = [];
    const squat = await squatter({
      answer: (visit, said) => {
        visit.socket.write(welcome(visit, said.connection));
      },
      after: (visit, id) => {
        sent.push(String(id));
        const roll = visit.calls.length;
        if (roll === 1) {
          // Events nobody followed, of every shape, and answers to calls
          // never made.
          visit.socket.write(
            Buffer.concat([
              raw({
                jsonrpc: '2.0',
                method: 'event',
                params: { topic: 'jobs', data: { x: 1 } },
              }),
              raw({
                jsonrpc: '2.0',
                method: 'event',
                params: { topic: 7 },
              }),
              raw({ jsonrpc: '2.0', method: 'whatever', params: {} }),
              raw({
                jsonrpc: '2.0',
                id: 9_999,
                result: { sure: true },
              }),
              raw({
                jsonrpc: '2.0',
                id: 9_998,
                error: { code: -32000, message: 'No.' },
              }),
            ]),
          );
          // An answer that promises bytes to a call that asked for none,
          // and the bytes.
          visit.socket.write(
            raw({ jsonrpc: '2.0', id, result: { binary: true } }),
          );
          visit.socket.write(encodeFrame(FrameKind.binary, Buffer.alloc(16)));
        } else if (roll === 2) {
          visit.socket.write(
            raw({
              jsonrpc: '2.0',
              id,
              error: { code: -1, message: 'x'.repeat(100_000) },
            }),
          );
        } else {
          // Then a message of no shape the wire has, and a frame too large
          // to be read: the connection is done.
          visit.socket.write(
            raw({ jsonrpc: '2.0', method: 'event', params: 'not a record' }),
          );
          visit.socket.write(header(0xffffffff, 1));
        }
      },
    });
    const client = await connect(squat.file, hello, {
      verifyServer: () => true,
      reconnect: false,
      handshakeWithinMs: 500,
    });
    clients.push(client);
    const events: CoreEvent[] = [];
    client.on('event', (event) => events.push(event));
    const settled = async (call: Promise<unknown>) =>
      call.then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
    await settled(client.call('catalog.list'));
    const second = await settled(client.call('catalog.list'));
    assert.ok('error' in second && second.error instanceof CoreCallError);
    const third = await settled(client.call('catalog.list'));
    assert.ok('error' in third && third.error instanceof CoreCallError);
    await until(() => client.state === 'gone');
    // Once gone, calls fail at once and plainly.
    const fourth = await settled(client.call('catalog.list'));
    assert.ok('error' in fourth && fourth.error instanceof CoreCallError);
    assert.ok(sent.length >= 2);
    // Only the one event of the wire's shape reached the program.
    assert.deepEqual(events, [{ topic: 'jobs', data: { x: 1 } }]);
    assert.deepEqual(escaped, []);
  });
});
