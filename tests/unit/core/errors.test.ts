import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hidePaths, safeMessage } from '../../../main/api/errors';
import {
  type CallOutcome,
  errorCodes,
  fromIpcResult,
  toIpcResult,
} from '../../../shared/core/errors';
import type { IpcResult } from '../../../shared/ipc';

test('a result becomes an envelope and back', () => {
  for (const value of [1, 'text', null, undefined, { a: [1, 2] }]) {
    const ipc = toIpcResult({ result: value });
    assert.deepEqual(ipc, { ok: true, value });
    assert.deepEqual(fromIpcResult(ipc), { result: value });
  }
});

test('every envelope error survives the trip both ways', () => {
  const errors: IpcResult<never>[] = [
    { ok: false, error: { message: 'Forbidden' } },
    {
      ok: false,
      error: {
        message: 'Blocked here.',
        category: 'geo_blocked',
        action: 'set_proxy',
      },
    },
    {
      ok: false,
      error: {
        message: 'Install the Media toolkit to use this.',
        category: 'toolkit_missing',
        action: 'install_toolkit',
        toolkit: 'media',
      },
    },
  ];
  for (const ipc of errors) {
    const outcome = fromIpcResult(ipc);
    assert.ok('error' in outcome);
    assert.equal(outcome.error.code, errorCodes.failed);
    assert.deepEqual(toIpcResult(outcome), ipc);
  }
});

test('a core error keeps its message and data in the envelope', () => {
  const outcome: CallOutcome = {
    error: {
      code: errorCodes.failed,
      message: 'Install the PDF toolkit to use this.',
      data: {
        category: 'toolkit_missing',
        action: 'install_toolkit',
        toolkit: 'pdf',
      },
    },
  };
  const ipc = toIpcResult(outcome);
  assert.deepEqual(ipc, {
    ok: false,
    error: {
      message: 'Install the PDF toolkit to use this.',
      category: 'toolkit_missing',
      action: 'install_toolkit',
      toolkit: 'pdf',
    },
  });
  assert.deepEqual(fromIpcResult(ipc), outcome);
});

test('a refusal reads as today’s Forbidden, with no extra fields', () => {
  const ipc = toIpcResult({
    error: { code: errorCodes.forbidden, message: 'Forbidden' },
  });
  assert.deepEqual(ipc, { ok: false, error: { message: 'Forbidden' } });
  assert.deepEqual(Object.keys(ipc.ok ? {} : ipc.error), ['message']);
});

test('paths under hidden folders become their file’s name', () => {
  const roots = ['/Users/a', '/var/folders/q/T'];
  const cases: [string, string][] = [
    ['open /Users/a/x.mp4', 'open x.mp4'],
    ['open /Users/a/x.mp4.', 'open x.mp4.'],
    ["open '/Users/a/My Films/x y.mp4'", "open 'x y.mp4'"],
    ['“/Users/a/Docs/Tax Return.pdf” is locked', '“Tax Return.pdf” is locked'],
    ['in /Users/a', 'in …'],
    ['in /Users/a/', 'in …'],
    ['from /Users/b/Desktop/n.txt', 'from n.txt'],
    ['/private/var/folders/q/T/x/1.wav failed', '1.wav failed'],
    ['/var/folders/q/T/x/1.wav and /Users/a/b.c', '1.wav and b.c'],
    ['/Users/ab/x stays apart from /Users/a', 'x stays apart from …'],
    ['/Volumes/Backup/Work/notes.key is busy', 'notes.key is busy'],
    ['no paths here', 'no paths here'],
    ['/usr/bin/ffmpeg is fine', '/usr/bin/ffmpeg is fine'],
  ];
  for (const [text, shown] of cases) {
    assert.equal(hidePaths(text, roots), shown, text);
  }
});

test('the home folder given is hidden, however its name is spelt', () => {
  const home = '/home/someone';
  assert.equal(
    safeMessage(new Error(`Can’t read ${home}/.ssh/id_ed25519`), [home]),
    'Can’t read id_ed25519',
  );
  assert.equal(
    safeMessage(new Error('Weird (/Users/x/a.txt)'), []),
    'Weird (a.txt)',
  );
});

test('stack lines are dropped from a message', () => {
  assert.equal(
    safeMessage(new Error('Broke\n    at a (b.js:1:1)\nat c (d.js:2:2)'), []),
    'Broke',
  );
});
