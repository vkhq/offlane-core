// SPDX-License-Identifier: GPL-3.0-or-later
// Fuzzing the socket: random bytes, frames of every length and kind split
// anywhere, and JSON-RPC messages of every shape (deep nesting, ids of every
// type, broken and unpaired unicode, numbers too large for any type), sent
// before `hello`, as the hello itself, and once let in, as the app, as an AI
// app's key over frames and over MCP lines. Whatever comes, the core must
// keep running and serving the person, throw nothing it doesn't catch, and
// stop or restart for no one. Each run's seed is fixed, so a failure can be
// played again exactly.

import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';

import {
  asAiApp,
  asApp,
  asCli,
  frame,
  grantFor,
  hostileBase,
  Raw,
  type Served,
  seeded,
  serveHostile,
  sleep,
  stillServes,
  until,
} from './harness';

let base = '';
let served: Served;
const escaped: unknown[] = [];
const onEscape = (error: unknown) => escaped.push(error);

before(async () => {
  process.on('uncaughtException', onEscape);
  process.on('unhandledRejection', onEscape);
  base = await hostileBase();
  served = await serveHostile(base);
});
after(async () => {
  process.off('uncaughtException', onEscape);
  process.off('unhandledRejection', onEscape);
  await served.close();
  await rm(base, { recursive: true, force: true });
});

/** Nothing got past the core's own handling, and it is still there. */
async function unharmed() {
  assert.deepEqual(escaped, []);
  await stillServes(served);
  assert.equal(served.stops, 0);
  assert.equal(served.restarts, 0);
}

// --- What the fuzzer makes ------------------------------------------------------

type Random = () => number;

const int = (random: Random, below: number) => Math.floor(random() * below);
const pick = <T>(random: Random, from: readonly T[]): T =>
  from[int(random, from.length)];

const bytes = (random: Random, size: number) => {
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) out[i] = int(random, 256);
  return out;
};

/** Text that is hard to handle: controls, marks that turn text around, every
 *  plane, and halves of pairs on their own (as JSON escapes). */
function nastyText(random: Random): string {
  const pieces = [
    '',
    'a',
    '\u0000',
    '\n',
    '‮',
    '﻿',
    ' ',
    '😀',
    '\\ud800',
    '\\udfff',
    'é',
    'é',
    '%s%n',
    '../../',
    '__proto__',
    'constructor',
    'olk_',
    '"',
    '\\',
  ];
  let text = '';
  const parts = int(random, 8);
  for (let i = 0; i < parts; i += 1) text += pick(random, pieces);
  return text;
}

/** Numbers JSON can carry but no type holds, written as JSON text. */
const nastyNumbers = [
  '0',
  '-0',
  '1e400',
  '-1e400',
  '9007199254740993',
  '18446744073709551616',
  '1.5',
  '-1',
  '1e-400',
  '123456789012345678901234567890',
  '0.1e1',
];

/** A JSON value, as text, up to `depth` deep, built so that escapes the
 *  fuzzer wants (lone halves of pairs) survive as written. */
function value(random: Random, depth: number): string {
  const kind = depth <= 0 ? int(random, 4) : int(random, 7);
  switch (kind) {
    case 0:
      return pick(random, ['null', 'true', 'false']);
    case 1:
      return pick(random, nastyNumbers);
    case 2:
    case 3:
      return `"${nastyText(random).replace(/"/g, '\\"')}"`;
    case 4: {
      const items = int(random, 4);
      const out: string[] = [];
      for (let i = 0; i < items; i += 1) out.push(value(random, depth - 1));
      return `[${out.join(',')}]`;
    }
    default: {
      const keys = int(random, 4);
      const out: string[] = [];
      for (let i = 0; i < keys; i += 1) {
        const key = pick(random, [
          'jsonrpc',
          'id',
          'method',
          'params',
          'result',
          'error',
          '__proto__',
          'client',
          'key',
          nastyText(random),
        ]);
        out.push(`"${key.replace(/"/g, '\\"')}":${value(random, depth - 1)}`);
      }
      return `{${out.join(',')}}`;
    }
  }
}

/** A message shaped like JSON-RPC, with every field liable to be wrong. */
function message(random: Random, methods: readonly string[]): string {
  const fields: string[] = [];
  if (random() < 0.9) {
    fields.push(`"jsonrpc":${random() < 0.8 ? '"2.0"' : value(random, 1)}`);
  }
  if (random() < 0.8) {
    fields.push(
      `"id":${random() < 0.6 ? String(int(random, 1000)) : value(random, 1)}`,
    );
  }
  if (random() < 0.9) {
    fields.push(
      `"method":${random() < 0.7 ? JSON.stringify(pick(random, methods)) : value(random, 1)}`,
    );
  }
  if (random() < 0.7) fields.push(`"params":${value(random, 4)}`);
  if (random() < 0.1) fields.push(`"result":${value(random, 2)}`);
  if (random() < 0.1) fields.push(`"extra":${value(random, 2)}`);
  return `{${fields.join(',')}}`;
}

/** Nesting deeper than the wire takes. */
const deep = (depth: number) =>
  `{"jsonrpc":"2.0","id":1,"method":"catalog.list","params":${'['.repeat(depth)}${']'.repeat(depth)}}`;

/** Writes `data` in random pieces, as a socket may carry it. */
async function dribble(raw: Raw, data: Buffer, random: Random) {
  let at = 0;
  while (at < data.length && !raw.isClosed) {
    const size = 1 + int(random, 64);
    raw.write(data.subarray(at, at + size));
    at += size;
    if (random() < 0.1) await sleep(0);
  }
}

/** Closes what is left, and lets the core see each connection go. */
async function done(raws: Raw[]) {
  for (const raw of raws) raw.close();
  await until(() => served.serving.sessions.size === 0);
}

describe('fuzzing the socket', { timeout: 120_000 }, () => {
  test('random bytes before hello', async () => {
    const random = seeded(1);
    for (let round = 0; round < 60; round += 1) {
      const raws = await Promise.all(
        Array.from({ length: 4 }, () => Raw.open(served.serving.file)),
      );
      await Promise.all(
        raws.map((raw) =>
          dribble(raw, bytes(random, int(random, 600)), random),
        ),
      );
      await done(raws);
    }
    await unharmed();
  });

  test('frames of every length and kind, split anywhere', async () => {
    const random = seeded(2);
    const headers = [
      0,
      1,
      5,
      1024 * 1024,
      1024 * 1024 + 1,
      16 * 1024 * 1024 + 1,
      0x7fffffff,
      0xffffffff,
    ];
    for (let round = 0; round < 120; round += 1) {
      const raw = await Raw.open(served.serving.file);
      const header = Buffer.alloc(5);
      header.writeUInt32BE(pick(random, headers), 0);
      header[4] = random() < 0.5 ? int(random, 256) : int(random, 3);
      const body = bytes(random, int(random, 256));
      await dribble(raw, Buffer.concat([header, body]), random);
      // A header asking for too much is refused before any of its body is
      // kept: the connection closes without the core waiting for it.
      if (header.readUInt32BE(0) > 1024 * 1024 && header[4] <= 1) {
        await raw.closed;
      }
      raw.close();
    }
    // An empty JSON frame, a binary frame from a client, a frame of a kind
    // no one sends: each closes only its own connection.
    for (const data of [
      frame(''),
      frame('{}', 1),
      frame('{}', 7),
      frame('[]'),
    ]) {
      const raw = await Raw.open(served.serving.file);
      await raw.challenge();
      raw.write(data);
      await raw.closed;
    }
    await until(() => served.serving.sessions.size === 0);
    await unharmed();
  });

  test('JSON-RPC of every shape, before and as the hello', async () => {
    const random = seeded(3);
    const methods = [
      'hello',
      'catalog.list',
      'cancel',
      'subscribe',
      'core.stop',
    ];
    for (let round = 0; round < 200; round += 1) {
      const raw = await Raw.open(served.serving.file);
      await raw.challenge();
      const text =
        round % 50 === 0 ? deep(100 + round) : message(random, methods);
      raw.write(frame(text));
      // A hello in any shape that isn't right is answered, at most once,
      // and the connection closed; nothing else is answered before it.
      await Promise.race([raw.closed, sleep(50)]);
      assert.ok(
        raw.received.filter((one) => one.id !== undefined).length <= 1,
        text,
      );
      for (const one of raw.received.slice(1)) {
        assert.ok(
          one.error,
          `${text} was answered with ${JSON.stringify(one)}`,
        );
      }
      raw.close();
    }
    await until(() => served.serving.sessions.size === 0);
    await unharmed();
  });

  test('JSON-RPC of every shape from clients let in', async () => {
    const random = seeded(4);
    const { key } = grantFor(served, { name: 'Fuzzed' });
    const names = served.core.registry.names();
    // The app holds every scope, so its fuzzing keeps to methods that only
    // read or that work on what the call itself opened: nothing that would
    // reach the network, this computer's settings or the person's files.
    const appNames = names.filter((name) =>
      /^(catalog|jobs|pdf|sessions\.(get|list|preview)|settings\.get|signatures\.list|toolSettings|grants\.list|audit|core\.status|tools)\./.test(
        `${name}.`,
      ),
    );
    const reserved = ['hello', 'subscribe', 'unsubscribe', 'cancel'];
    for (let round = 0; round < 30; round += 1) {
      const clients = [
        { raw: await asApp(served), methods: [...appNames, ...reserved] },
        { raw: await asCli(served, key), methods: [...names, ...reserved] },
      ];
      for (const { raw, methods } of clients) {
        for (let i = 0; i < 20 && !raw.isClosed; i += 1) {
          raw.write(frame(message(random, methods)));
        }
        // Whatever it sent, a well-formed call still works on a
        // connection the core kept, and the core answers it.
        if (!raw.isClosed) {
          const answer = await raw.ask('catalog.list');
          assert.ok(answer === null || answer.result || answer.error);
        }
        raw.close();
      }
      await until(() => served.serving.sessions.size === 0);
    }
    await unharmed();
  });

  test('MCP lines of every shape from an AI app', async () => {
    const random = seeded(5);
    const { key } = grantFor(served, { name: 'Fuzzed Lines' });
    const methods = [
      'initialize',
      'ping',
      'tools/list',
      'tools/call',
      'tasks/get',
      'tasks/cancel',
      'notifications/cancelled',
      'server/discover',
      'resources/read',
    ];
    for (let round = 0; round < 20; round += 1) {
      const ai = await asAiApp(served, key);
      for (let i = 0; i < 15 && !ai.isClosed; i += 1) {
        const roll = random();
        const line =
          roll < 0.7
            ? message(random, methods)
            : roll < 0.85
              ? bytes(random, int(random, 100)).toString('latin1')
              : value(random, 6);
        ai.write(Buffer.from(`${line.replace(/\n/g, ' ')}\n`, 'latin1'));
      }
      if (!ai.isClosed) {
        // A line the endpoint can't read is answered, and the connection
        // goes on.
        const pong = await ai.mcp('last', 'ping');
        assert.ok(pong === null || pong.result || pong.error);
      }
      ai.close();
      await until(() => served.serving.sessions.size === 0);
    }
    // A line longer than any message closes only that connection.
    const ai = await asAiApp(served, key);
    ai.write(Buffer.alloc(2 * 1024 * 1024, 0x61));
    await ai.closed;
    await unharmed();
  });
});
