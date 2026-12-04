import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type CallContext,
  defineMethod,
  type Method,
} from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { ProbeError } from '../../../src/engine/probe';
import { ToolkitMissingError } from '../../../src/toolkits/store';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import type { Scope } from '../../../shared/core/scopes';

const home = '/Users/someone';

const context = (
  principal: Principal,
  scopes: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes,
  owner: localOwner(1),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context({ kind: 'app' });
const grant: Principal = { kind: 'grant', grant: 'g1', name: 'An AI App' };

/** A method whose params must be a short string, echoed back. */
const echo = (
  name: string,
  scope: Scope,
  run: Method<string, unknown>['run'] = (_ctx, text) => text,
) =>
  defineMethod({
    name,
    scope,
    params: (raw) => {
      if (typeof raw !== 'string' || raw.length > 10) {
        throw new Error('Invalid text');
      }
      return raw;
    },
    run,
  });

const registry = (...methods: Method<string, unknown>[]) => {
  const made = new Registry({ hidden: [home, '/var/folders/xy/T'] });
  for (const method of methods) made.add(method);
  return made;
};

test('a call with good params gives the result', async () => {
  const calls = registry(echo('test.echo', 'catalog.read'));
  assert.deepEqual(await calls.call('test.echo', app, 'hi'), { result: 'hi' });
});

test('the context reaches the method', async () => {
  let seen: CallContext | null = null;
  const calls = registry(
    echo('test.who', 'catalog.read', (ctx) => {
      seen = ctx;
      return null;
    }),
  );
  await calls.call('test.who', app, 'x');
  // The caller's own, with its audit watched so a failure is written once.
  const got = seen as CallContext | null;
  assert.equal(got?.principal, app.principal);
  assert.equal(got?.scopes, app.scopes);
  assert.equal(got?.owner, app.owner);
  assert.equal(got?.signal, app.signal);
});

test('an unknown method is answered with no method', async () => {
  const calls = registry(echo('test.echo', 'catalog.read'));
  for (const name of ['test.nope', '', 'constructor', '__proto__', 7, null]) {
    const outcome = await calls.call(name, app, 'hi');
    assert.deepEqual(outcome, {
      error: { code: errorCodes.noMethod, message: 'No such method.' },
    });
  }
});

test('a caller without the scope is refused before params are read', async () => {
  let read = false;
  let ran = false;
  const calls = new Registry();
  calls.add(
    defineMethod({
      name: 'test.history',
      scope: 'history',
      params: (raw) => {
        read = true;
        return raw;
      },
      run: () => {
        ran = true;
      },
    }),
  );
  const outcome = await calls.call(
    'test.history',
    context(grant, new Set(['catalog.read'])),
    { anything: true },
  );
  assert.deepEqual(outcome, {
    error: { code: errorCodes.forbidden, message: 'Forbidden' },
  });
  assert.equal(read, false);
  assert.equal(ran, false);
});

test('a grant handed a scope it may never hold is still refused', async () => {
  const calls = registry(
    echo('test.clipboard', 'launcher'),
    echo('test.erase', 'storage'),
    echo('test.tokens', 'files.tokens'),
  );
  const tooMuch = context(
    grant,
    new Set(['launcher', 'storage', 'files.tokens']),
  );
  for (const name of ['test.clipboard', 'test.erase', 'test.tokens']) {
    const outcome = await calls.call(name, tooMuch, 'x');
    assert.ok('error' in outcome);
    assert.equal(outcome.error.code, errorCodes.forbidden);
  }
});

test('the app may not name files by path', async () => {
  const calls = registry(echo('test.path', 'files.granted'));
  const outcome = await calls.call(
    'test.path',
    context({ kind: 'app' }, new Set(['files.granted'])),
    'x',
  );
  assert.ok('error' in outcome);
  assert.equal(outcome.error.code, errorCodes.forbidden);
});

test('a launcher principal reaches only the launcher and the catalogue', async () => {
  const calls = registry(
    echo('test.search', 'launcher'),
    echo('test.tools', 'catalog.read'),
    echo('test.run', 'tools.run'),
  );
  const launcher = context({ kind: 'launcher' });
  assert.deepEqual(await calls.call('test.search', launcher, 'a'), {
    result: 'a',
  });
  assert.deepEqual(await calls.call('test.tools', launcher, 'a'), {
    result: 'a',
  });
  const outcome = await calls.call('test.run', launcher, 'a');
  assert.ok('error' in outcome);
  assert.equal(outcome.error.code, errorCodes.forbidden);
});

test('params that fail their check give bad params and never run', async () => {
  let ran = false;
  const calls = registry(
    echo('test.echo', 'catalog.read', () => {
      ran = true;
    }),
  );
  for (const raw of [undefined, 3, 'far too long a text', { a: 1 }]) {
    assert.deepEqual(await calls.call('test.echo', app, raw), {
      error: { code: errorCodes.badParams, message: 'Invalid text' },
    });
  }
  assert.equal(ran, false);
});

test('a params check that throws a path or nothing gives a safe message', async () => {
  const calls = new Registry({ hidden: [home] });
  calls.add(
    defineMethod({
      name: 'test.path',
      scope: 'catalog.read',
      params: () => {
        throw new Error(`No file at ${home}/Secret Folder/a.txt`);
      },
      run: () => null,
    }),
  );
  calls.add(
    defineMethod({
      name: 'test.nothing',
      scope: 'catalog.read',
      params: () => {
        throw { odd: true };
      },
      run: () => null,
    }),
  );
  const path = await calls.call('test.path', app, null);
  assert.ok('error' in path);
  assert.equal(path.error.code, errorCodes.badParams);
  assert.ok(!path.error.message.includes(home));
  const nothing = await calls.call('test.nothing', app, null);
  assert.deepEqual(nothing, {
    error: { code: errorCodes.badParams, message: 'Invalid request.' },
  });
});

test('a failed lookup carries its category and action', async () => {
  const calls = registry(
    echo('test.probe', 'downloads', () => {
      throw new ProbeError({
        category: 'geo_blocked',
        message: 'This video isn’t available in your country.',
        raw: 'ERROR: geo',
        action: 'set_proxy',
        retryable: false,
      });
    }),
  );
  assert.deepEqual(await calls.call('test.probe', app, 'x'), {
    error: {
      code: errorCodes.failed,
      message: 'This video isn’t available in your country.',
      data: { category: 'geo_blocked', action: 'set_proxy' },
    },
  });
});

test('a missing toolkit asks for it to be installed', async () => {
  const calls = registry(
    echo('test.run', 'tools.run', () => {
      throw new ToolkitMissingError('media');
    }),
  );
  assert.deepEqual(await calls.call('test.run', app, 'x'), {
    error: {
      code: errorCodes.failed,
      message: 'Install the Media toolkit to use this.',
      data: {
        category: 'toolkit_missing',
        action: 'install_toolkit',
        toolkit: 'media',
      },
    },
  });
});

test('an error carrying its own category, action and toolkit keeps them', async () => {
  const calls = registry(
    echo('test.own', 'tools.run', () => {
      throw Object.assign(new Error('The disk is full.'), {
        category: 'disk_full',
        action: 'choose_folder',
        toolkit: 'pdf',
        secret: 'not passed on',
      });
    }),
  );
  assert.deepEqual(await calls.call('test.own', app, 'x'), {
    error: {
      code: errorCodes.failed,
      message: 'The disk is full.',
      data: { category: 'disk_full', action: 'choose_folder', toolkit: 'pdf' },
    },
  });
});

test('ill-formed category, action or toolkit fields are left out', async () => {
  const calls = registry(
    echo('test.odd', 'tools.run', () => {
      throw Object.assign(new Error('Odd.'), {
        category: 'Not A Word',
        action: { x: 1 },
        toolkit: 'everything',
      });
    }),
  );
  assert.deepEqual(await calls.call('test.odd', app, 'x'), {
    error: { code: errorCodes.failed, message: 'Odd.' },
  });
});

test('a thrown error never passes on its stack or a path', async () => {
  const calls = registry(
    echo('test.leak', 'tools.run', () => {
      const error = new Error(
        `ENOENT: no such file or directory, open '${home}/Movies/My Holiday/clip.mp4'`,
      );
      error.stack = `${error.message}\n    at run (${home}/code/a.ts:1:1)`;
      throw error;
    }),
    echo('test.multi', 'tools.run', async () => {
      throw new Error(
        `Failed\n    at Object.<anonymous> (${home}/x.js:3:9)\n    at node:internal/main:1:1`,
      );
    }),
    echo('test.temp', 'tools.run', () => {
      throw new Error(
        'Couldn’t write /private/var/folders/xy/T/offlane-1/a.wav.',
      );
    }),
  );
  const leak = await calls.call('test.leak', app, 'x');
  assert.deepEqual(leak, {
    error: {
      code: errorCodes.failed,
      message: "ENOENT: no such file or directory, open 'clip.mp4'",
    },
  });
  const multi = await calls.call('test.multi', app, 'x');
  assert.deepEqual(multi, {
    error: { code: errorCodes.failed, message: 'Failed' },
  });
  const temp = await calls.call('test.temp', app, 'x');
  assert.deepEqual(temp, {
    error: { code: errorCodes.failed, message: 'Couldn’t write a.wav.' },
  });
});

test('something thrown that is not an error gets a plain message', async () => {
  const calls = registry(
    echo('test.number', 'tools.run', () => {
      throw 42;
    }),
    echo('test.text', 'tools.run', () => {
      throw 'Stopped.';
    }),
  );
  assert.deepEqual(await calls.call('test.number', app, 'x'), {
    error: { code: errorCodes.failed, message: 'Something went wrong.' },
  });
  assert.deepEqual(await calls.call('test.text', app, 'x'), {
    error: { code: errorCodes.failed, message: 'Stopped.' },
  });
});

test('a long message is cut', async () => {
  const calls = registry(
    echo('test.long', 'tools.run', () => {
      throw new Error('x'.repeat(5000));
    }),
  );
  const outcome = await calls.call('test.long', app, 'x');
  assert.ok('error' in outcome);
  assert.equal(outcome.error.message.length, 500);
});

test('a method can be added once, and not under a reserved name', () => {
  const calls = registry(echo('test.echo', 'catalog.read'));
  assert.throws(() => calls.add(echo('test.echo', 'catalog.read')), /already/);
  assert.throws(
    () => calls.add(echo('hello.again', 'catalog.read')),
    /reserved/,
  );
  assert.throws(
    () => calls.add(echo('cancel.all', 'catalog.read')),
    /reserved/,
  );
  assert.deepEqual(calls.names(), ['test.echo']);
  assert.equal(calls.has('test.echo'), true);
});

test('a method with no scope can’t be defined', () => {
  const params = (raw: unknown) => raw;
  const run = () => null;
  assert.throws(
    () =>
      // @ts-expect-error: a method must state its scope.
      defineMethod({ name: 'test.open', params, run }),
    /scope/,
  );
  for (const scope of ['', 'everything', '*', 'launcher.*', null]) {
    assert.throws(
      () =>
        defineMethod({
          name: 'test.open',
          scope: scope as Scope,
          params,
          run,
        }),
      /scope/,
    );
  }
  const calls = new Registry();
  assert.throws(
    () =>
      calls.add({
        name: 'test.open',
        scope: undefined as unknown as Scope,
        params,
        run,
      }),
    /scope/,
  );
  assert.deepEqual(calls.names(), []);
});

test('a method’s name must be dotted words', () => {
  const params = (raw: unknown) => raw;
  const run = () => null;
  for (const name of [
    '',
    'single',
    'Dl.pause',
    'dl.',
    'dl..pause',
    'dl pause',
  ]) {
    assert.throws(
      () => defineMethod({ name, scope: 'downloads', params, run }),
      /name/,
    );
  }
  assert.equal(
    defineMethod({ name: 'dl.entryThumbnail', scope: 'downloads', params, run })
      .name,
    'dl.entryThumbnail',
  );
});

test('a defined method can’t be changed afterwards', () => {
  const method = echo('test.echo', 'catalog.read');
  assert.throws(() => {
    (method as { scope: Scope }).scope = 'launcher';
  });
  assert.equal(method.scope, 'catalog.read');
});

test('once closed, no method runs, whoever calls', async () => {
  let ran = 0;
  const calls = registry(
    echo('test.echo', 'catalog.read', (_ctx, text) => {
      ran += 1;
      return text;
    }),
  );
  assert.deepEqual(await calls.call('test.echo', app, 'hi'), { result: 'hi' });
  calls.close();
  const outcome = await calls.call('test.echo', app, 'hi');
  assert.ok('error' in outcome);
  assert.equal(outcome.error.code, errorCodes.failed);
  assert.equal(outcome.error.message, 'Offlane is closing.');
  // An unknown method is still just that.
  const unknown = await calls.call('test.nothing', app, 'hi');
  assert.ok('error' in unknown);
  assert.equal(unknown.error.code, errorCodes.noMethod);
  assert.equal(ran, 1);
});
