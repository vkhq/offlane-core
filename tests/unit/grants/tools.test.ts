// SPDX-License-Identifier: GPL-3.0-or-later
// Which tools an AI app may run: every tool classed, the never-list held to
// whatever a grant says, and a grant's run refused before anything it names
// is looked at. Jobs a grant starts stay its own and the person's.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  checkGrantRun,
  grantMayRun,
  namesSignature,
  type ToolRefusal,
  ToolRefusedError,
} from '../../../src/grants/tools';
import { addJobMethods } from '../../../src/methods/jobs';
import { addToolMethods } from '../../../src/methods/tools';
import { type ToolHandler, ToolQueue } from '../../../src/tools/queue';
import type { CallOutcome } from '../../../shared/core/errors';
import {
  defaultGrantTools,
  exposureOf,
  grantable,
  toolExposure,
} from '../../../shared/core/exposure';
import { ownerKey, type OwnerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import {
  grantableScopes,
  grantDefaultScopes,
  type Scope,
} from '../../../shared/core/scopes';
import { catalog } from '../../../shared/tools/catalog';
import type { Options, ToolJob } from '../../../shared/tools';

const root = path.resolve(__dirname, '..', '..', '..');

/** Every tool folder, by id: tools/<group>/<id>/. */
function toolFolders(): string[] {
  const tools = path.join(root, 'tools');
  return readdirSync(tools, { withFileTypes: true })
    .filter((group) => group.isDirectory())
    .flatMap((group) =>
      readdirSync(path.join(tools, group.name), { withFileTypes: true })
        .filter((tool) => tool.isDirectory())
        .map((tool) => tool.name),
    )
    .sort();
}

const everyScope: ReadonlySet<Scope> = new Set(grantableScopes);
const defaults: ReadonlySet<Scope> = new Set(grantDefaultScopes);

const refusedFor = (fn: () => unknown): ToolRefusal => {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ToolRefusedError, String(error));
    return error.reason;
  }
  return assert.fail('expected a refusal');
};

describe('which tools AI apps may use', () => {
  test('every tool folder is classed, and nothing else is', () => {
    const folders = toolFolders();
    assert.ok(folders.length > 40, 'the tool folders were found');
    const unclassed = folders.filter((id) => !Object.hasOwn(toolExposure, id));
    assert.deepEqual(unclassed, [], 'a tool must be classed for AI apps');
    const stale = Object.keys(toolExposure).filter(
      (id) => !folders.includes(id),
    );
    assert.deepEqual(stale, [], 'a classed tool must still exist');
    // The catalogue lists the same tools.
    assert.deepEqual(
      catalog.map((entry) => entry.manifest.id).sort(),
      Object.keys(toolExposure).sort(),
    );
  });

  test('a tool not in the table is never offered', () => {
    for (const id of ['a-new-tool', 'constructor', '__proto__', 'toString']) {
      assert.equal(exposureOf(id).exposure, 'never', id);
      assert.equal(grantable(id), false, id);
    }
  });

  test('a recorder and the password tools are never offered', () => {
    for (const id of ['record-audio', 'add-password', 'remove-password']) {
      assert.equal(exposureOf(id).exposure, 'never', id);
      assert.equal(grantable(id), false, id);
    }
  });

  test('downloads, signing and renaming are the person’s to tick', () => {
    for (const id of ['download-video', 'sign-pdf', 'batch-rename']) {
      assert.equal(exposureOf(id).exposure, 'off', id);
      assert.equal(grantable(id), true, id);
    }
    assert.equal(exposureOf('download-video').needs, 'downloads');
  });

  test('a new grant’s tools are those that read files and write new ones', () => {
    const ticked = defaultGrantTools();
    assert.deepEqual(ticked, [...ticked].sort());
    for (const id of [
      'convert-video',
      'compress-video',
      'merge-pdfs',
      'split-pdf',
      'organize-pdf',
      'compress-pdf',
      'pdf-to-images',
      'images-to-pdf',
      'remove-background',
      'extract-text',
      'transcribe',
      'translate',
      'summarize',
      'remove-metadata',
      'remove-pdf-metadata',
    ]) {
      assert.ok(ticked.includes(id), id);
    }
    for (const id of [
      'record-audio',
      'download-video',
      'sign-pdf',
      'add-password',
      'remove-password',
      'batch-rename',
    ]) {
      assert.ok(!ticked.includes(id), id);
    }
  });

  test('a tool needing a scope names one a grant may hold', () => {
    for (const [id, entry] of Object.entries(toolExposure)) {
      if (entry.needs) assert.ok(grantableScopes.includes(entry.needs), id);
    }
  });

  test('options said to carry signatures are each tool’s own', () => {
    const optionsOf = new Map(
      catalog.map((entry) => [entry.manifest.id, entry.options ?? {}]),
    );
    for (const [id, entry] of Object.entries(toolExposure)) {
      for (const key of entry.signatures ?? []) {
        assert.ok(Object.hasOwn(optionsOf.get(id) ?? {}, key), `${id}.${key}`);
      }
    }
  });
});

describe('a grant’s run', () => {
  const lockable: Options = {
    password: { kind: 'password', label: 'Password' },
    name: { kind: 'text', label: 'Save As', value: '' },
  };

  test('a grant can’t run Record Audio even if its list says so', () => {
    assert.equal(
      refusedFor(() =>
        checkGrantRun({
          grant: { tools: ['record-audio'] },
          scopes: everyScope,
          toolId: 'record-audio',
          options: {},
          values: {},
        }),
      ),
      'never',
    );
    assert.equal(
      grantMayRun({ tools: ['record-audio'] }, everyScope, 'record-audio'),
      false,
    );
  });

  test('nor one no tool folder names, even if listed', () => {
    assert.equal(
      refusedFor(() =>
        checkGrantRun({
          grant: { tools: ['made-up'] },
          scopes: everyScope,
          toolId: 'made-up',
          options: {},
          values: {},
        }),
      ),
      'never',
    );
  });

  test('a tool AI apps may use, but this grant wasn’t given, is refused', () => {
    assert.equal(
      refusedFor(() =>
        checkGrantRun({
          grant: { tools: ['convert-video'] },
          scopes: everyScope,
          toolId: 'transcribe',
          options: {},
          values: {},
        }),
      ),
      'not-granted',
    );
    assert.equal(
      grantMayRun({ tools: ['convert-video'] }, defaults, 'convert-video'),
      true,
    );
    assert.equal(
      grantMayRun({ tools: ['convert-video'] }, defaults, 'transcribe'),
      false,
    );
  });

  test('a grant that has ended may run nothing', () => {
    assert.equal(
      refusedFor(() =>
        checkGrantRun({
          grant: null,
          scopes: everyScope,
          toolId: 'convert-video',
          options: {},
          values: {},
        }),
      ),
      'ended',
    );
  });

  test('Download Video needs downloads allowed as well as ticked', () => {
    const grant = { tools: ['download-video'] };
    assert.equal(
      refusedFor(() =>
        checkGrantRun({
          grant,
          scopes: defaults,
          toolId: 'download-video',
          options: {},
          values: {},
        }),
      ),
      'needs-scope',
    );
    assert.equal(grantMayRun(grant, everyScope, 'download-video'), true);
  });

  test('a password, or a ticket for one, is refused; an empty one isn’t', () => {
    const run = (values: unknown) => () =>
      checkGrantRun({
        grant: { tools: ['compress-pdf'] },
        scopes: defaults,
        toolId: 'compress-pdf',
        options: lockable,
        values,
      });
    for (const password of [
      'hunter2',
      'secret:abcdefghijklmnopqrstuvwxyz012345',
      0,
      false,
      null,
      { ticket: 'x' },
    ]) {
      assert.equal(refusedFor(run({ password })), 'password', String(password));
    }
    for (const values of [{}, { password: '' }, { name: 'Out' }, null, []]) {
      assert.doesNotThrow(run(values));
    }
  });

  test('every tool with a password option refuses one from a grant', () => {
    for (const entry of catalog) {
      const options = entry.options ?? {};
      const keys = Object.keys(options).filter(
        (key) => options[key].kind === 'password',
      );
      for (const key of keys) {
        const id = entry.manifest.id;
        assert.equal(
          refusedFor(() =>
            checkGrantRun({
              grant: { tools: [id] },
              scopes: everyScope,
              toolId: id,
              options,
              values: { [key]: 'secret:abcdefghijklmnopqrstuvwxyz012345' },
              exposure: { exposure: 'on' },
            }),
          ),
          'password',
          `${id}.${key}`,
        );
      }
    }
  });

  test('Sign PDF from a grant can’t place a saved signature', () => {
    const options = catalog.find(
      (entry) => entry.manifest.id === 'sign-pdf',
    )?.options;
    assert.ok(options);
    const run = (things: unknown) => () =>
      checkGrantRun({
        grant: { tools: ['sign-pdf'] },
        scopes: defaults,
        toolId: 'sign-pdf',
        options,
        values: { things },
      });
    const box = { x: 1, y: 2, width: 3, height: 4 };
    const picture = {
      kind: 'picture',
      page: 0,
      box,
      signature: 'sig_0123456789abcdef',
    };
    for (const things of [
      JSON.stringify([picture]),
      JSON.stringify([{ kind: 'tick', page: 0, box }, picture]),
      // A shape the check doesn't know is refused, not let through.
      JSON.stringify([{ kind: 'tick', page: 0, box, signature: 'x' }]),
      JSON.stringify([{ kind: 'picture' }]),
      JSON.stringify([null]),
      JSON.stringify({ things: [picture] }),
      'not json',
      42,
    ]) {
      assert.equal(refusedFor(run(things)), 'signature', String(things));
    }
    // Ticks, crosses and text are the grant's to place, and nothing at all.
    for (const things of [
      undefined,
      '',
      '[]',
      JSON.stringify([
        { kind: 'tick', page: 0, box },
        { kind: 'cross', page: 0, box },
        { kind: 'text', page: 0, box, text: 'Done', size: 12 },
      ]),
    ]) {
      assert.doesNotThrow(run(things));
    }
  });

  test('a refusal never repeats what it was sent', () => {
    const error = (() => {
      try {
        checkGrantRun({
          grant: { tools: ['compress-pdf'] },
          scopes: defaults,
          toolId: 'compress-pdf',
          options: lockable,
          values: { password: 'hunter2-/Users/someone/secret.pdf' },
        });
      } catch (caught) {
        return caught as Error;
      }
      return assert.fail('expected a refusal');
    })();
    assert.ok(!error.message.includes('hunter2'));
    assert.ok(!error.message.includes('/Users'));
  });

  test('a signature check reads only lists of placed things', () => {
    assert.equal(namesSignature(undefined), false);
    assert.equal(namesSignature(''), false);
    assert.equal(namesSignature('[]'), false);
    assert.equal(namesSignature('{}'), true);
    assert.equal(namesSignature([]), true);
  });
});

// Through the method itself, with a stand-in queue that notes each run it
// would start, so a refusal is seen to come before any work.
describe('tools.run from a grant', () => {
  const grantPrincipal: Principal = {
    kind: 'grant',
    grant: 'grt_0000000000000001',
    name: 'An AI App',
  };

  function setup(grants: Map<string, { tools: string[] } | null>) {
    const started: string[] = [];
    const tokensLookedUp: string[] = [];
    const options: Record<string, Options> = {
      'compress-pdf': {
        password: { kind: 'password', label: 'Password' },
      },
    };
    const registry = new Registry();
    addToolMethods(registry, {
      queue: {
        connected: () => [],
        optionsOf: (id) => options[id] ?? {},
        takes: () => 'files',
        run: (toolId) => {
          started.push(toolId);
          return [];
        },
        ownerOf: () => undefined,
        outputsOf: () => [],
        savesTo: () => [],
      },
      catalog: {
        about: () => undefined,
        macReason: () => null,
        missingToolkit: () => null,
      },
      fileOfToken: (token) => {
        tokensLookedUp.push(token);
        return null;
      },
      download: () => undefined,
      renameInfo: async () => ({ files: [], folders: [] }) as never,
      grantOf: (id) => grants.get(id) ?? null,
    });
    const ctx = (
      principal: Principal,
      scopes: Iterable<Scope> = principal.kind === 'grant'
        ? grantDefaultScopes
        : scopesFor(principal),
    ): CallContext => ({
      principal,
      scopes: new Set(scopes),
      owner: ownerKey('c1', 0),
      signal: new AbortController().signal,
      audit: () => {},
    });
    const call = (c: CallContext, params: unknown) =>
      registry.call('tools.run', c, params);
    return { started, tokensLookedUp, ctx, call };
  }

  const message = (outcome: CallOutcome) => {
    assert.ok('error' in outcome, 'expected a refusal');
    return outcome.error.message;
  };

  test('runs a tool it holds; refuses Record Audio even when listed', async () => {
    const w = setup(
      new Map([
        [grantPrincipal.grant, { tools: ['record-audio', 'transcribe'] }],
      ]),
    );
    const as = w.ctx(grantPrincipal);
    assert.ok('result' in (await w.call(as, { toolId: 'transcribe' })));
    assert.equal(
      message(await w.call(as, { toolId: 'record-audio' })),
      'AI apps can’t use this tool.',
    );
    assert.deepEqual(w.started, ['transcribe']);
  });

  test('a refusal comes before any file it names is looked up', async () => {
    const w = setup(new Map([[grantPrincipal.grant, { tools: [] }]]));
    const outcome = await w.call(w.ctx(grantPrincipal), {
      toolId: 'transcribe',
      files: [{ token: 'a-token' }],
    });
    assert.match(message(outcome), /isn’t allowed to use this tool/);
    assert.deepEqual(w.tokensLookedUp, []);
    assert.deepEqual(w.started, []);
  });

  test('a revoked grant, or one not known, runs nothing', async () => {
    const w = setup(new Map([[grantPrincipal.grant, null]]));
    assert.equal(
      message(await w.call(w.ctx(grantPrincipal), { toolId: 'transcribe' })),
      'This app’s access has ended.',
    );
    const stranger: Principal = { ...grantPrincipal, grant: 'grt_ffff' };
    assert.equal(
      message(await w.call(w.ctx(stranger), { toolId: 'transcribe' })),
      'This app’s access has ended.',
    );
    assert.deepEqual(w.started, []);
  });

  test('without a way to look grants up, no grant may run', async () => {
    const registry = new Registry();
    const started: string[] = [];
    addToolMethods(registry, {
      queue: {
        connected: () => [],
        optionsOf: () => ({}),
        takes: () => 'files',
        run: (id) => {
          started.push(id);
          return [];
        },
        ownerOf: () => undefined,
        outputsOf: () => [],
        savesTo: () => [],
      },
      catalog: {
        about: () => undefined,
        macReason: () => null,
        missingToolkit: () => null,
      },
      fileOfToken: () => null,
      download: () => undefined,
      renameInfo: async () => ({ files: [], folders: [] }) as never,
    });
    const outcome = await registry.call(
      'tools.run',
      {
        principal: grantPrincipal,
        scopes: new Set(grantDefaultScopes),
        owner: ownerKey('c1', 0),
        signal: new AbortController().signal,
        audit: () => {},
      },
      { toolId: 'transcribe' },
    );
    assert.ok('error' in outcome);
    assert.deepEqual(started, []);
  });

  test('a password is refused from a grant, never from the app', async () => {
    const w = setup(
      new Map([[grantPrincipal.grant, { tools: ['compress-pdf'] }]]),
    );
    const values = { password: 'secret:abcdefghijklmnopqrstuvwxyz012345' };
    assert.match(
      message(
        await w.call(w.ctx(grantPrincipal), { toolId: 'compress-pdf', values }),
      ),
      /can’t send passwords/,
    );
    assert.deepEqual(w.started, []);
    // The app names its own password tickets, and its tool list isn't a
    // grant's: it may run the tools no grant can.
    const app = w.ctx({ kind: 'app' });
    assert.ok('result' in (await w.call(app, { toolId: 'record-audio' })));
    assert.deepEqual(w.started, ['record-audio']);
  });

  test('a scope a grant may never hold doesn’t count towards a tool', async () => {
    const w = setup(
      new Map([[grantPrincipal.grant, { tools: ['download-video'] }]]),
    );
    // Handed downloads, it may run Download Video; without it, not.
    const withDownloads = w.ctx(grantPrincipal, grantableScopes);
    assert.ok(
      'result' in (await w.call(withDownloads, { toolId: 'download-video' })),
    );
    assert.match(
      message(
        await w.call(w.ctx(grantPrincipal), { toolId: 'download-video' }),
      ),
      /isn’t allowed to download/,
    );
    assert.deepEqual(w.started, ['download-video']);
  });

  test('a launcher face has no tools to run yet', async () => {
    const w = setup(new Map());
    const outcome = await w.call(
      w.ctx({ kind: 'launcher' }, ['tools.run', 'launcher', 'catalog.read']),
      { toolId: 'transcribe' },
    );
    assert.ok('error' in outcome);
    assert.deepEqual(w.started, []);
  });
});

// A grant's jobs, on a real queue: its own to follow on the connection that
// started them, nobody else's, and the person's once it goes.
describe('a grant’s jobs', () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'grant-jobs-')));
  after(() => rmSync(dir, { recursive: true, force: true }));

  const waits: ToolHandler = {
    options: {},
    accepts: 'links',
    run: ({ signal }) =>
      new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve()),
      ),
  };

  const app: Principal = { kind: 'app' };
  const one: Principal = { kind: 'grant', grant: 'grt_1', name: 'One' };
  const two: Principal = { kind: 'grant', grant: 'grt_2', name: 'Two' };

  function setup() {
    const queue = new ToolQueue({
      handlers: new Map([['transcribe', waits]]),
      getFfmpeg: () => null,
      getOutputDir: () => dir,
    });
    const registry = new Registry();
    addToolMethods(registry, {
      queue,
      catalog: {
        about: () => undefined,
        macReason: () => null,
        missingToolkit: () => null,
      },
      fileOfToken: () => null,
      download: () => undefined,
      renameInfo: async () => ({ files: [], folders: [] }) as never,
      grantOf: () => ({ tools: ['transcribe'] }),
    });
    addJobMethods(registry, {
      queue,
      pageOpen: () => false,
      saveFile: () => assert.fail('not used'),
      fileOfToken: () => null,
      mediaFile: () => assert.fail('not used'),
      previewFile: async () => ({ thumbnail: null, duration: 1 }),
      sourceThumbnail: async () => null,
      previewProgress: () => {},
      previewDir: dir,
    });
    const ctx = (principal: Principal, owner: OwnerKey): CallContext => ({
      principal,
      scopes:
        principal.kind === 'grant'
          ? scopesFor(principal, grantDefaultScopes)
          : scopesFor(principal),
      owner,
      signal: new AbortController().signal,
      audit: () => {},
    });
    return { queue, registry, ctx };
  }

  const ids = (outcome: CallOutcome) => {
    assert.ok('result' in outcome);
    return (outcome.result as ToolJob[]).map((job) => job.id);
  };

  test('another app, or the same app on another connection, can’t touch it', async () => {
    const { queue, registry, ctx } = setup();
    const mine = ctx(one, ownerKey('c1', 0));
    const outcome = await registry.call('tools.run', mine, {
      toolId: 'transcribe',
      links: ['https://a.test/x'],
    });
    const [job] = ids(outcome);
    assert.deepEqual(ids(await registry.call('jobs.list', mine, undefined)), [
      job,
    ]);
    for (const other of [
      ctx(two, ownerKey('c2', 0)),
      ctx(one, ownerKey('c3', 0)),
    ]) {
      assert.deepEqual(
        ids(await registry.call('jobs.list', other, undefined)),
        [],
      );
      // Answered as for a job that isn't there, and the job runs on.
      await registry.call('jobs.cancel', other, { id: job });
    }
    assert.equal(
      queue.list().find((each) => each.id === job)?.status,
      'running',
    );
    assert.deepEqual(queue.ownerOf(job)?.by, one);
    queue.cancel(job);
  });

  test('its connection closing leaves the job running, out of its sight', async () => {
    const { queue, registry, ctx } = setup();
    const mine = ctx(one, ownerKey('c1', 0));
    const [job] = ids(
      await registry.call('tools.run', mine, {
        toolId: 'transcribe',
        links: ['https://a.test/x'],
      }),
    );
    queue.releaseConnection('c1');
    assert.equal(
      queue.list().find((each) => each.id === job)?.status,
      'running',
    );
    assert.deepEqual(
      ids(await registry.call('jobs.list', mine, undefined)),
      [],
    );
    // The person, through the app, still sees it and may stop it.
    const person = ctx(app, ownerKey('local', 1));
    assert.deepEqual(ids(await registry.call('jobs.list', person, undefined)), [
      job,
    ]);
    assert.ok(
      'result' in (await registry.call('jobs.cancel', person, { id: job })),
    );
  });
});
