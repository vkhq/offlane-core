// SPDX-License-Identifier: GPL-3.0-or-later
// The shape every message on the core's socket must have. Each rule is
// checked by what it refuses, as every message comes from an untrusted peer.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  announcesBinary,
  ErrorCode,
  isMethodName,
  jsonDepthWithin,
  MAX_METHOD_LENGTH,
  parseMessage,
  WireError,
} from '../shared/core/wire';

const refused = (value: unknown) =>
  assert.throws(
    () => parseMessage(value),
    (error: unknown) =>
      error instanceof WireError && error.fault === 'bad-message',
    JSON.stringify(value),
  );

test('a request, a notification and both kinds of answer are read', () => {
  assert.equal(
    parseMessage({ jsonrpc: '2.0', id: 1, method: 'tools.run', params: {} })
      .type,
    'request',
  );
  assert.equal(
    parseMessage({ jsonrpc: '2.0', id: 0, method: 'hello' }).type,
    'request',
  );
  assert.equal(
    parseMessage({ jsonrpc: '2.0', method: 'cancel', params: { id: 3 } }).type,
    'notification',
  );
  assert.equal(
    parseMessage({ jsonrpc: '2.0', method: 'event', params: [] }).type,
    'notification',
  );
  assert.equal(
    parseMessage({ jsonrpc: '2.0', id: 4, result: null }).type,
    'response',
  );
  assert.equal(
    parseMessage({
      jsonrpc: '2.0',
      id: 4,
      error: {
        code: ErrorCode.failed,
        message: 'Not done.',
        data: { category: 'toolkit', action: 'install', toolkit: 'media' },
      },
    }).type,
    'response',
  );
});

test('anything but one JSON-RPC 2.0 object is refused', () => {
  for (const value of [
    null,
    1,
    'hello',
    true,
    [],
    [{ jsonrpc: '2.0', id: 1, method: 'hello' }],
    {},
    { id: 1, method: 'hello' },
    { jsonrpc: '1.0', id: 1, method: 'hello' },
    { jsonrpc: 2, id: 1, method: 'hello' },
  ]) {
    refused(value);
  }
});

test('an id must be a safe integer', () => {
  for (const id of [
    null,
    '1',
    1.5,
    Number.NaN,
    Infinity,
    2 ** 53,
    -(2 ** 53),
    {},
    [],
    true,
  ]) {
    refused({ jsonrpc: '2.0', id, method: 'hello' });
    refused({ jsonrpc: '2.0', id, result: 1 });
  }
  assert.equal(
    parseMessage({
      jsonrpc: '2.0',
      id: Number.MAX_SAFE_INTEGER,
      method: 'hello',
    }).type,
    'request',
  );
});

test('a method name is short dotted words of letters', () => {
  for (const name of [
    'hello',
    'tools.run',
    'dl.pause',
    'core.restart',
    'sessions.addFile',
    'launcher.search',
  ]) {
    assert.ok(isMethodName(name), name);
  }
  for (const name of [
    '',
    '.',
    'tools.',
    '.tools',
    'tools..run',
    'Tools.run',
    'tools.Run',
    'tools.run2',
    'tools_run',
    'tools-run',
    'tools:run',
    'tools run',
    'tools.run\n',
    '__proto__',
    'tôols.run',
    'a'.repeat(MAX_METHOD_LENGTH + 1),
    1,
    null,
    ['hello'],
  ]) {
    assert.ok(!isMethodName(name), JSON.stringify(name));
    refused({ jsonrpc: '2.0', id: 1, method: name });
    refused({ jsonrpc: '2.0', method: name });
  }
  assert.ok(isMethodName('a'.repeat(MAX_METHOD_LENGTH)));
});

test('params, when present, are an object or a list', () => {
  for (const params of [null, 1, 'x', true]) {
    refused({ jsonrpc: '2.0', id: 1, method: 'hello', params });
    refused({ jsonrpc: '2.0', method: 'cancel', params });
  }
});

test('unknown fields are refused', () => {
  refused({ jsonrpc: '2.0', id: 1, method: 'hello', extra: 1 });
  refused({ jsonrpc: '2.0', method: 'cancel', extra: 1 });
  refused({ jsonrpc: '2.0', id: 1, result: 1, extra: 1 });
  refused({ jsonrpc: '2.0', id: 1, method: 'hello', result: 1 });
  refused({ jsonrpc: '2.0', method: 'cancel', error: { code: 1 } });
});

test('an answer has exactly one of result and error', () => {
  refused({ jsonrpc: '2.0', id: 1 });
  refused({
    jsonrpc: '2.0',
    id: 1,
    result: 1,
    error: { code: -32000, message: 'No.' },
  });
  refused({ jsonrpc: '2.0', result: 1 });
});

test('an error has a whole-number code, a message and text data', () => {
  const error = (value: unknown) => ({ jsonrpc: '2.0', id: 1, error: value });
  for (const value of [
    null,
    'failed',
    [],
    { message: 'No.' },
    { code: 1.5, message: 'No.' },
    { code: '1', message: 'No.' },
    { code: -32000 },
    { code: -32000, message: 1 },
    { code: -32000, message: 'No.', stack: 'at x' },
    { code: -32000, message: 'No.', data: null },
    { code: -32000, message: 'No.', data: [] },
    { code: -32000, message: 'No.', data: { category: 1 } },
    { code: -32000, message: 'No.', data: { toolkit: {} } },
  ]) {
    refused(error(value));
  }
  // A newer core may add a field to data without older clients refusing it.
  assert.equal(
    parseMessage(error({ code: -32000, message: 'No.', data: { jobs: 2 } }))
      .type,
    'response',
  );
});

test('the error codes are the JSON-RPC ones the core answers with', () => {
  assert.deepEqual(ErrorCode, {
    invalid: -32600,
    noMethod: -32601,
    badParams: -32602,
    failed: -32000,
    unauthenticated: -32001,
    forbidden: -32003,
    rateLimited: -32004,
  });
});

test('only a successful result holding binary: true announces bytes', () => {
  const answer = (result: unknown) => ({
    jsonrpc: '2.0' as const,
    id: 1,
    result,
  });
  assert.ok(announcesBinary(answer({ binary: true })));
  assert.ok(announcesBinary(answer({ binary: true, width: 10 })));
  for (const result of [
    null,
    true,
    [true],
    { binary: 'true' },
    { binary: 1 },
    {},
  ]) {
    assert.ok(!announcesBinary(answer(result)), JSON.stringify(result));
  }
  assert.ok(
    !announcesBinary({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32000, message: 'No.' },
    }),
  );
});

test('nesting is counted outside strings only', () => {
  assert.ok(jsonDepthWithin('[[[]]]', 3));
  assert.ok(!jsonDepthWithin('[[[[]]]]', 3));
  assert.ok(!jsonDepthWithin('{"a":{"b":{"c":{}}}}', 3));
  assert.ok(jsonDepthWithin('["[[[[[[[["]', 1));
  assert.ok(jsonDepthWithin('["\\"[[[[", "\\\\", "{{{{"]', 1));
  assert.ok(!jsonDepthWithin('["\\\\"', 0));
  assert.ok(!jsonDepthWithin('[' + '"\\\\",'.repeat(3) + '[[]]]', 2));
});
