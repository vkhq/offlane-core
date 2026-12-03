// SPDX-License-Identifier: GPL-3.0-or-later
// Frames on the core's socket: read whole however the bytes are split,
// refused at the header when too large, and paired with the answers that
// announce binary bytes. The peer is assumed hostile throughout.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  encodeBinary,
  encodeFrame,
  encodeMessage,
  FrameDecoder,
  MessageReader,
  parseJsonBody,
  type Incoming,
  type Side,
} from '../src/transport/frames';
import {
  FRAME_LIMITS,
  FrameKind,
  MAX_JSON_DEPTH,
  WireError,
  type WireFault,
} from '../shared/core/wire';

const isFault = (fault: WireFault) => (error: unknown) =>
  error instanceof WireError && error.fault === fault;

/** A header announcing a body of `length` bytes of `kind`. */
function header(length: number, kind: number): Buffer {
  const bytes = Buffer.alloc(5);
  bytes.writeUInt32BE(length, 0);
  bytes[4] = kind;
  return bytes;
}

/** A JSON frame holding any text, checked or not. */
const raw = (text: string) =>
  encodeFrame(FrameKind.json, Buffer.from(text, 'utf8'));

/** Reads `stream` cut at the given offsets, and gives everything read. */
function readCut(side: Side, stream: Buffer, cuts: number[]): Incoming[] {
  const reader = new MessageReader(side);
  const out: Incoming[] = [];
  let from = 0;
  for (const to of [...cuts, stream.length]) {
    out.push(...reader.push(stream.subarray(from, to)));
    from = to;
  }
  return out;
}

const fromCore = Buffer.concat([
  encodeMessage({ jsonrpc: '2.0', id: 1, result: { ok: true } }),
  encodeMessage({ jsonrpc: '2.0', method: 'event', params: { topic: 't' } }),
  encodeMessage({ jsonrpc: '2.0', id: 2, result: { binary: true, w: 2 } }),
  encodeBinary(Buffer.from([0, 1, 2, 255])),
  encodeMessage({
    jsonrpc: '2.0',
    id: 3,
    error: { code: -32601, message: 'No such method.' },
  }),
  encodeMessage({ jsonrpc: '2.0', id: 4, result: { binary: true } }),
  encodeBinary(Buffer.alloc(0)),
  encodeMessage({ jsonrpc: '2.0', id: 5, result: 'ünïcödé ✓' }),
]);

test('a stream split at every byte reads the same as whole', () => {
  const whole = readCut('client', fromCore, []);
  assert.equal(whole.length, 8);
  assert.deepEqual(whole[3], {
    type: 'binary',
    id: 2,
    bytes: Buffer.from([0, 1, 2, 255]),
  });
  assert.deepEqual(whole[6], { type: 'binary', id: 4, bytes: Buffer.alloc(0) });
  assert.deepEqual(whole[7], {
    type: 'response',
    message: { jsonrpc: '2.0', id: 5, result: 'ünïcödé ✓' },
  });
  for (let cut = 0; cut <= fromCore.length; cut += 1) {
    assert.deepEqual(readCut('client', fromCore, [cut]), whole, `at ${cut}`);
  }
  const everyByte = Array.from({ length: fromCore.length }, (_, i) => i);
  assert.deepEqual(readCut('client', fromCore, everyByte), whole);
});

test('a client stream split at every byte reaches the core whole', () => {
  const stream = Buffer.concat([
    encodeMessage({ jsonrpc: '2.0', id: 1, method: 'hello', params: {} }),
    encodeMessage({ jsonrpc: '2.0', method: 'cancel', params: { id: 1 } }),
    encodeMessage({ jsonrpc: '2.0', id: 2, method: 'tools.run' }),
  ]);
  const whole = readCut('core', stream, []);
  assert.deepEqual(
    whole.map((m) => m.type),
    ['request', 'notification', 'request'],
  );
  for (let cut = 0; cut <= stream.length; cut += 1) {
    for (const second of [cut, Math.min(cut + 3, stream.length)]) {
      assert.deepEqual(readCut('core', stream, [cut, second]), whole);
    }
  }
});

test('10 000 small frames in one chunk are all read', () => {
  const stream = Buffer.concat(
    Array.from({ length: 10_000 }, (_, id) =>
      encodeMessage({ jsonrpc: '2.0', id, method: 'jobs.list' }),
    ),
  );
  const out = new MessageReader('core').push(stream);
  assert.equal(out.length, 10_000);
  out.forEach((incoming, id) => {
    assert.equal(incoming.type, 'request');
    assert.equal(incoming.type === 'request' && incoming.message.id, id);
  });
});

test('an oversized header is refused before any body arrives', () => {
  for (const [length, kind] of [
    [FRAME_LIMITS[FrameKind.json] + 1, FrameKind.json],
    [0xffffffff, FrameKind.json],
    [FRAME_LIMITS[FrameKind.binary] + 1, FrameKind.binary],
    [0xffffffff, FrameKind.binary],
  ]) {
    const decoder = new FrameDecoder([FrameKind.json, FrameKind.binary]);
    const before = process.memoryUsage().arrayBuffers;
    // Only the header is sent: the refusal can't be waiting on the body.
    assert.throws(
      () => decoder.push(header(length, kind)),
      isFault('too-large'),
    );
    // Nothing near the announced length was set aside for it.
    const grown = process.memoryUsage().arrayBuffers - before;
    assert.ok(grown < 1024 * 1024, `grew by ${grown}`);
    // And the decoder stays refused: what follows can't be trusted.
    assert.throws(() => decoder.push(Buffer.from('{}')), isFault('too-large'));
  }
});

test('a header split over chunks is still judged before the body', () => {
  const decoder = new FrameDecoder([FrameKind.json]);
  const bad = header(FRAME_LIMITS[FrameKind.json] + 1, FrameKind.json);
  assert.deepEqual(decoder.push(bad.subarray(0, 2)), []);
  assert.deepEqual(decoder.push(bad.subarray(2, 4)), []);
  assert.throws(() => decoder.push(bad.subarray(4)), isFault('too-large'));
});

test('a body of exactly the limit is read', () => {
  const opening = '{"jsonrpc":"2.0","method":"event","params":["';
  const closing = '"]}';
  const fill = FRAME_LIMITS[FrameKind.json] - opening.length - closing.length;
  const frame = raw(opening + 'x'.repeat(fill) + closing);
  assert.equal(frame.length, 5 + FRAME_LIMITS[FrameKind.json]);
  const out = new MessageReader('core').push(frame);
  assert.equal(out.length, 1);

  const binary = encodeBinary(Buffer.alloc(FRAME_LIMITS[FrameKind.binary]));
  const reader = new MessageReader('client');
  reader.push(
    encodeMessage({ jsonrpc: '2.0', id: 9, result: { binary: true } }),
  );
  // Arriving in socket-sized chunks.
  const read: Incoming[] = [];
  for (let at = 0; at < binary.length; at += 65_536) {
    read.push(...reader.push(binary.subarray(at, at + 65_536)));
  }
  assert.equal(read.length, 1);
  assert.equal(read[0].type === 'binary' && read[0].bytes.length, 16 << 20);
});

test('nothing over the limit can be sent', () => {
  assert.throws(
    () =>
      encodeFrame(
        FrameKind.json,
        Buffer.alloc(FRAME_LIMITS[FrameKind.json] + 1),
      ),
    isFault('too-large'),
  );
  assert.throws(
    () => encodeBinary(Buffer.alloc(FRAME_LIMITS[FrameKind.binary] + 1)),
    isFault('too-large'),
  );
  assert.throws(
    () =>
      encodeMessage({
        jsonrpc: '2.0',
        id: 1,
        result: 'x'.repeat(FRAME_LIMITS[FrameKind.json]),
      }),
    isFault('too-large'),
  );
});

test('an unknown frame kind is refused', () => {
  for (const kind of [2, 7, 255]) {
    const reader = new MessageReader('client');
    assert.throws(
      () => reader.push(Buffer.concat([header(2, kind), Buffer.from('{}')])),
      isFault('bad-kind'),
    );
  }
});

test('bad JSON is refused', () => {
  for (const body of [
    '',
    '{',
    'hello',
    '{"jsonrpc":"2.0","id":1,"method":"hello",}',
    "{'jsonrpc':'2.0'}",
    'NaN',
  ]) {
    assert.throws(
      () => new MessageReader('core').push(raw(body)),
      isFault('bad-json'),
      body,
    );
  }
});

test('a body that is not UTF-8 is refused', () => {
  const body = Buffer.concat([
    Buffer.from('{"jsonrpc":"2.0","method":"event","params":["'),
    Buffer.from([0xc3, 0x28]),
    Buffer.from('"]}'),
  ]);
  assert.throws(
    () => new MessageReader('core').push(encodeFrame(FrameKind.json, body)),
    isFault('bad-json'),
  );
});

test('deep nesting is refused before it is parsed', () => {
  const nest = (depth: number) =>
    `{"jsonrpc":"2.0","method":"event","params":${'['.repeat(depth - 1)}${']'.repeat(depth - 1)}}`;
  assert.equal(
    new MessageReader('core').push(raw(nest(MAX_JSON_DEPTH))).length,
    1,
  );
  assert.throws(
    () => new MessageReader('core').push(raw(nest(MAX_JSON_DEPTH + 1))),
    isFault('bad-json'),
  );
  // A frame full of brackets would crash whatever walked it later.
  assert.throws(
    () => parseJsonBody(Buffer.from('['.repeat(500_000) + ']'.repeat(500_000))),
    isFault('bad-json'),
  );
});

test('valid JSON that is not a message is refused', () => {
  for (const body of [
    'null',
    '[]',
    '[{"jsonrpc":"2.0","id":1,"method":"hello"}]',
    '{"jsonrpc":"2.0","id":1.5,"method":"hello"}',
    '{"jsonrpc":"2.0","id":9007199254740993,"method":"hello"}',
    '{"jsonrpc":"2.0","id":1,"method":"Tools.run"}',
    '{"jsonrpc":"2.0","id":1,"method":"__proto__"}',
  ]) {
    assert.throws(
      () => new MessageReader('core').push(raw(body)),
      isFault('bad-message'),
      body,
    );
  }
});

test('a "__proto__" key in params stays plain data', () => {
  const [incoming] = new MessageReader('core').push(
    raw(
      '{"jsonrpc":"2.0","id":1,"method":"hello","params":{"__proto__":{"x":1}}}',
    ),
  );
  assert.equal(({} as { x?: number }).x, undefined);
  assert.equal(incoming.type, 'request');
});

test('the core never reads answers or binary frames', () => {
  assert.throws(
    () =>
      new MessageReader('core').push(
        encodeMessage({ jsonrpc: '2.0', id: 1, result: { binary: true } }),
      ),
    isFault('unexpected-message'),
  );
  assert.throws(
    () => new MessageReader('core').push(encodeBinary(Buffer.from([1]))),
    isFault('bad-kind'),
  );
  // Refused at the header, even one announcing a body well within the limit.
  assert.throws(
    () => new MessageReader('core').push(header(1024, FrameKind.binary)),
    isFault('bad-kind'),
  );
});

test('a client never reads requests', () => {
  assert.throws(
    () =>
      new MessageReader('client').push(
        encodeMessage({ jsonrpc: '2.0', id: 1, method: 'hello' }),
      ),
    isFault('unexpected-message'),
  );
});

test('a binary frame with no answer waiting is refused', () => {
  assert.throws(
    () => new MessageReader('client').push(encodeBinary(Buffer.from([1]))),
    isFault('unexpected-binary'),
  );
  // An answer without binary: true doesn't open the way for bytes.
  const reader = new MessageReader('client');
  reader.push(encodeMessage({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
  assert.throws(
    () => reader.push(encodeBinary(Buffer.from([1]))),
    isFault('unexpected-binary'),
  );
  // Nor does an error.
  const afterError = new MessageReader('client');
  afterError.push(
    encodeMessage({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32000, message: 'No.' },
    }),
  );
  assert.throws(
    () => afterError.push(encodeBinary(Buffer.from([1]))),
    isFault('unexpected-binary'),
  );
  // One announcement, one frame.
  const twice = new MessageReader('client');
  twice.push(
    encodeMessage({ jsonrpc: '2.0', id: 1, result: { binary: true } }),
  );
  twice.push(encodeBinary(Buffer.from([1])));
  assert.throws(
    () => twice.push(encodeBinary(Buffer.from([2]))),
    isFault('unexpected-binary'),
  );
});

test('an announced binary frame must come next', () => {
  const reader = new MessageReader('client');
  reader.push(
    encodeMessage({ jsonrpc: '2.0', id: 1, result: { binary: true } }),
  );
  assert.throws(
    () =>
      reader.push(
        encodeMessage({ jsonrpc: '2.0', method: 'event', params: {} }),
      ),
    isFault('missing-binary'),
  );
});

test('a reader stays refused after its first error', () => {
  const reader = new MessageReader('core');
  assert.throws(() => reader.push(raw('nope')), isFault('bad-json'));
  assert.throws(
    () =>
      reader.push(encodeMessage({ jsonrpc: '2.0', id: 1, method: 'hello' })),
    isFault('bad-json'),
  );
});

test('a chunk changed after it was read does not change a frame', () => {
  const frame = encodeMessage({ jsonrpc: '2.0', id: 1, method: 'hello' });
  const decoder = new FrameDecoder([FrameKind.json]);
  const first = Buffer.from(frame.subarray(0, 10));
  assert.deepEqual(decoder.push(first), []);
  first.fill(0);
  const [read] = decoder.push(frame.subarray(10));
  assert.deepEqual(read.body, frame.subarray(5));
});

test('what is sent is checked by the rules it is read by', () => {
  assert.throws(
    () => encodeMessage({ jsonrpc: '2.0', id: 1.5, method: 'hello' }),
    isFault('bad-message'),
  );
  assert.throws(
    () => encodeMessage({ jsonrpc: '2.0', id: 1, method: 'bad name' }),
    isFault('bad-message'),
  );
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(
    () => encodeMessage({ jsonrpc: '2.0', id: 1, result: cyclic }),
    isFault('bad-message'),
  );
  // Undefined, which JSON would drop, still makes a valid message.
  const [answer] = new MessageReader('client').push(
    encodeMessage({ jsonrpc: '2.0', id: 1, result: undefined }),
  );
  assert.deepEqual(answer, {
    type: 'response',
    message: { jsonrpc: '2.0', id: 1, result: null },
  });
  const [request] = new MessageReader('core').push(
    encodeMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'hello',
      params: undefined,
    }),
  );
  assert.deepEqual(request, {
    type: 'request',
    message: { jsonrpc: '2.0', id: 2, method: 'hello' },
  });
});

test('a frame is a big-endian length, a kind byte and the body', () => {
  assert.deepEqual(
    encodeFrame(FrameKind.binary, Buffer.from([9, 8])),
    Buffer.from([0, 0, 0, 2, 1, 9, 8]),
  );
  assert.deepEqual(raw('{}').subarray(0, 5), Buffer.from([0, 0, 0, 2, 0]));
});
