import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Registry } from '../../../src/api/registry';
import type { CallContext } from '../../../src/api/method';
import { checkSearch } from '../../../src/launcher/search';
import {
  launcherTracer,
  NO_TRACE,
  type SearchTrace,
} from '../../../src/launcher/trace';
import { addLauncherMethods } from '../../../src/methods/launcher';
import { ownerKey } from '../../../shared/core/owner';
import { scopesFor } from '../../../shared/core/principal';
import {
  isTraceId,
  TRACE_PREFIX,
  traceLine,
  traceMs,
  traceOn,
} from '../../../shared/launcher/trace';
import { fakeLauncherService } from '../methods/launcherFake';

/** A clock that moves only when told. */
function fakeClock(start = 1765450000123.4) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

/** The record a line holds, after its prefix. */
const recordOf = (line: string) => {
  assert.ok(line.startsWith(TRACE_PREFIX));
  return JSON.parse(line.slice(TRACE_PREFIX.length)) as Record<string, unknown>;
};

describe('the trace line', () => {
  test('is the prefix and the record as JSON on one line, times to a tenth', () => {
    const line = traceLine({
      side: 'core',
      id: 'c1f0a9d2',
      q: '6ft',
      at: 1765450000123.44,
      ms: { apps: 0.44, commands: 0.2, calc: 1.06, order: 0.3, sent: 2.38 },
    });
    assert.equal(
      line,
      'launcher-trace {"side":"core","id":"c1f0a9d2","q":"6ft",' +
        '"at":1765450000123.4,"ms":{"apps":0.4,"commands":0.2,"calc":1.1,' +
        '"order":0.3,"sent":2.4}}',
    );
  });

  test('says a part threw beside its times', () => {
    const record = recordOf(
      traceLine({
        side: 'native',
        id: '00000000',
        q: 'a',
        at: 1,
        ms: { toSocket: 1 },
        error: true,
      }),
    );
    assert.equal(record.error, true);
    assert.deepEqual(Object.keys(record), [
      'side',
      'id',
      'q',
      'at',
      'ms',
      'error',
    ]);
  });

  test('keeps a query with line breaks and quotes on one line', () => {
    const line = traceLine({
      side: 'core',
      id: 'c1f0a9d2',
      q: 'a\nlauncher-trace {"x":1}\r"',
      at: 1,
      ms: {},
    });
    assert.equal(line.split(/[\r\n]/).length, 1);
    assert.equal(recordOf(line).q, 'a\nlauncher-trace {"x":1}\r"');
  });

  test('never writes a time below nothing, or one that isn’t a number', () => {
    assert.equal(traceMs(-3), 0);
    assert.equal(traceMs(Number.NaN), 0);
    assert.equal(traceMs(Number.POSITIVE_INFINITY), 0);
    assert.equal(traceMs(0.05), 0.1);
    assert.equal(traceMs(12.34), 12.3);
  });

  test('a trace id is 8 lowercase hex characters and nothing else', () => {
    assert.ok(isTraceId('c1f0a9d2'));
    for (const id of [
      'C1F0A9D2',
      'c1f0a9d',
      'c1f0a9d21',
      'g1f0a9d2',
      8,
      null,
    ]) {
      assert.equal(isTraceId(id), false, String(id));
    }
  });

  test('is turned on by OFFLANE_TRACE=launcher alone', () => {
    assert.equal(traceOn({ OFFLANE_TRACE: 'launcher' }), true);
    assert.equal(traceOn({}), false);
    assert.equal(traceOn({ OFFLANE_TRACE: '' }), false);
    assert.equal(traceOn({ OFFLANE_TRACE: '1' }), false);
    assert.equal(traceOn({ OFFLANE_TRACE: 'Launcher' }), false);
  });
});

describe('the core’s tracer', () => {
  test('with the variable unset, nothing is timed and nothing is written', () => {
    const lines: string[] = [];
    let clockRead = 0;
    const tracer = launcherTracer({
      env: {},
      write: (line) => lines.push(line),
      now: () => {
        clockRead += 1;
        return 0;
      },
    });
    const trace = tracer.start('6ft', 'c1f0a9d2');
    assert.equal(trace, NO_TRACE);
    assert.equal(
      trace.time('apps', () => 7),
      7,
    );
    assert.throws(() =>
      trace.time('files', () => {
        throw new Error('Gone');
      }),
    );
    trace.sent();
    assert.deepEqual(lines, []);
    assert.equal(clockRead, 0);
  });

  test('times each part, and when the answer went, from the request’s arrival', () => {
    const clock = fakeClock();
    const lines: string[] = [];
    const tracer = launcherTracer({
      env: { OFFLANE_TRACE: 'launcher' },
      write: (line) => lines.push(line),
      now: clock.now,
    });
    const trace = tracer.start('6ft', 'c1f0a9d2');
    clock.advance(0.5);
    const found = trace.time('apps', () => {
      clock.advance(0.4);
      return ['Safari'];
    });
    assert.deepEqual(found, ['Safari']);
    trace.time('order', () => clock.advance(0.3));
    clock.advance(1.2);
    trace.sent();
    // Only the first answer is written.
    trace.sent();
    assert.equal(lines.length, 1);
    assert.deepEqual(recordOf(lines[0]), {
      side: 'core',
      id: 'c1f0a9d2',
      q: '6ft',
      at: 1765450000123.4,
      ms: { apps: 0.4, order: 0.3, sent: 2.4 },
    });
  });

  test('a part that throws is still timed, and the line says so', () => {
    const clock = fakeClock(0);
    const lines: string[] = [];
    const trace = launcherTracer({
      env: { OFFLANE_TRACE: 'launcher' },
      write: (line) => lines.push(line),
      now: clock.now,
    }).start('zzqx', 'aaaaaaaa');
    assert.throws(
      () =>
        trace.time('files', () => {
          clock.advance(5);
          throw new Error('Spotlight is off');
        }),
      /Spotlight is off/,
    );
    trace.sent();
    const record = recordOf(lines[0]);
    assert.deepEqual(record.ms, { files: 5, sent: 5 });
    assert.equal(record.error, true);
  });

  test('a part timed twice counts both times', () => {
    const clock = fakeClock(0);
    const lines: string[] = [];
    const trace = launcherTracer({
      env: { OFFLANE_TRACE: 'launcher' },
      write: (line) => lines.push(line),
      now: clock.now,
    }).start('a', 'aaaaaaaa');
    trace.time('files', () => clock.advance(1));
    trace.time('files', () => clock.advance(2));
    trace.sent();
    assert.deepEqual(recordOf(lines[0]).ms, { files: 3, sent: 3 });
  });

  test('a search sent with no id, or a bad one, gets the core’s own', () => {
    const lines: string[] = [];
    const tracer = launcherTracer({
      env: { OFFLANE_TRACE: 'launcher' },
      write: (line) => lines.push(line),
      now: () => 0,
    });
    tracer.start('a').sent();
    tracer.start('a', 'NOT-AN-ID').sent();
    for (const line of lines) assert.ok(isTraceId(recordOf(line).id));
  });

  test('a log that can’t be written loses the line, not the search', () => {
    const trace = launcherTracer({
      env: { OFFLANE_TRACE: 'launcher' },
      write: () => {
        throw new Error('Disk full');
      },
    }).start('a');
    assert.equal(
      trace.time('apps', () => 1),
      1,
    );
    assert.doesNotThrow(() => trace.sent());
  });
});

describe('a search’s trace id', () => {
  test('is kept by the search’s check when it has the right shape', () => {
    assert.deepEqual(
      checkSearch({ requestId: 1, query: 'a', traceId: 'c1f0a9d2' }),
      { requestId: 1, query: 'a', traceId: 'c1f0a9d2' },
    );
    assert.deepEqual(checkSearch({ requestId: 1, query: 'a' }), {
      requestId: 1,
      query: 'a',
    });
    assert.throws(() =>
      checkSearch({ requestId: 1, query: 'a', traceId: 'c1f0a9d2\n' }),
    );
  });

  test('the native search is timed under its id, ordering and all, and ends its trace', async () => {
    const fake = fakeLauncherService();
    const started: unknown[][] = [];
    const parts: string[] = [];
    let ended = 0;
    const trace: SearchTrace = {
      time: (name, part) => {
        parts.push(name);
        return part();
      },
      sent: () => {
        ended += 1;
      },
    };
    const service = {
      ...fake.service,
      traceSearch: (...args: unknown[]) => {
        started.push(args);
        return trace;
      },
    };
    const registry = new Registry({ hidden: [] });
    addLauncherMethods(registry, { service, screens: fake.screens });
    const app: CallContext = {
      principal: { kind: 'app' },
      scopes: scopesFor({ kind: 'app' }),
      owner: ownerKey('app1', 1),
      signal: new AbortController().signal,
      audit: () => {},
    };
    const outcome = await registry.call('launcher.native.search', app, {
      text: '6ft',
      seq: 3,
      traceId: 'c1f0a9d2',
    });
    assert.ok('result' in outcome);
    assert.deepEqual(started, [['6ft', 'c1f0a9d2']]);
    // The service's search is handed the same trace, to time its parts in.
    const search = fake.calls.find(({ name }) => name === 'search');
    assert.equal(search?.args[1], trace);
    assert.deepEqual(parts, ['order']);
    assert.equal(ended, 1);
  });
});
