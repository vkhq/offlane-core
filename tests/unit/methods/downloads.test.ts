import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import type { CallContext } from '../../../main/api/method';
import { Registry } from '../../../main/api/registry';
import { validateUrl } from '../../../main/engine/args';
import {
  addDownloadMethods,
  type DownloadMethodsDeps,
  mayTouchDownload,
} from '../../../main/methods/downloads';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import type { Scope } from '../../../shared/core/scopes';
import type { DownloadRequest, Job } from '../../../shared/types';

type Manager = DownloadMethodsDeps['manager'];

/** A download manager that keeps jobs in a map and notes what was asked. */
function fakeManager() {
  const events = new EventEmitter();
  const jobs = new Map<string, Job>();
  const calls: string[] = [];
  const enqueued: DownloadRequest[][] = [];
  const manager = {
    on: (event: string, listener: (id: string) => void) => {
      events.on(event, listener);
      return manager;
    },
    probe: async (url: string) => {
      calls.push(`probe ${url}`);
      validateUrl(url);
      return { kind: 'video', url, probeToken: 't1' };
    },
    enqueue: (requests: DownloadRequest[]) => {
      enqueued.push(requests);
      return requests.map((request) => {
        const job: Job = {
          id: randomUUID(),
          url: request.url,
          status: 'queued',
          quality: 'best',
          subtitles: false,
          outputDir: '/Users/someone/Downloads',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          attempts: 0,
        };
        jobs.set(job.id, job);
        return job;
      });
    },
    list: () => [...jobs.values()],
    get: (id: string) => jobs.get(id),
    cancel: (id: string) => void calls.push(`cancel ${id}`),
    pause: (id: string) => void calls.push(`pause ${id}`),
    resume: (id: string) => void calls.push(`resume ${id}`),
    retry: (id: string) => void calls.push(`retry ${id}`),
    remove: (id: string) => {
      calls.push(`remove ${id}`);
      jobs.delete(id);
      events.emit('job-removed', id);
    },
    entryThumbnail: async (token: string, index: number) =>
      `picture ${token} ${index}`,
    debugInfo: (id: string) => `URL: ${jobs.get(id)?.url ?? ''}`,
  };
  return { manager: manager as unknown as Manager, jobs, calls, enqueued };
}

function setup(options: { ytdlp?: () => void } = {}) {
  const fake = fakeManager();
  const registry = new Registry({ hidden: ['/Users/someone'] });
  const previews: string[] = [];
  addDownloadMethods(registry, {
    manager: fake.manager,
    ytdlpReady: options.ytdlp ?? (() => {}),
    siteThumbnail: async (url) => `site ${url}`,
    previewFile: async (file) => {
      previews.push(file);
      return { thumbnail: `frame ${file}`, duration: 1 };
    },
    exists: () => true,
  });
  return { ...fake, registry, previews };
}

const context = (
  principal: Principal,
  scopes: ReadonlySet<Scope> = scopesFor(principal, ['downloads']),
): CallContext => ({
  principal,
  scopes,
  owner: localOwner(1),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context({ kind: 'app' });
const grantA = context(
  { kind: 'grant', grant: 'ga', name: 'One AI App' },
  new Set<Scope>(['downloads']),
);
const grantB = context(
  { kind: 'grant', grant: 'gb', name: 'Another AI App' },
  new Set<Scope>(['downloads']),
);

const link = 'https://example.com/watch?v=1';

/** The result of a call that must succeed. */
async function ok(
  registry: Registry,
  name: string,
  ctx: CallContext,
  params?: unknown,
) {
  const outcome = await registry.call(name, ctx, params);
  if ('error' in outcome) {
    assert.fail(`${name} failed: ${outcome.error.message}`);
  }
  return outcome.result;
}

/** The error of a call that must fail. */
async function refused(
  registry: Registry,
  name: string,
  ctx: CallContext,
  params?: unknown,
) {
  const outcome = await registry.call(name, ctx, params);
  if (!('error' in outcome)) assert.fail(`${name} should have failed`);
  return outcome.error;
}

test('every downloads method is registered under its scope', () => {
  const { registry } = setup();
  assert.deepEqual(registry.names(), [
    'dl.cancel',
    'dl.debugInfo',
    'dl.enqueue',
    'dl.entryThumbnail',
    'dl.list',
    'dl.outputPath',
    'dl.pause',
    'dl.preview',
    'dl.probe',
    'dl.remove',
    'dl.resume',
    'dl.retry',
  ]);
});

test('a link is looked up for the app', async () => {
  const { registry, calls } = setup();
  const result = await ok(registry, 'dl.probe', app, { url: link });
  assert.deepEqual(result, { kind: 'video', url: link, probeToken: 't1' });
  assert.deepEqual(calls, [`probe ${link}`]);
});

test('a lookup of something that is not a short text is refused unread', async () => {
  const { registry, calls } = setup();
  for (const params of [
    undefined,
    null,
    'https://example.com',
    { url: 7 },
    { url: ['https://example.com'] },
    { url: `https://example.com/${'a'.repeat(4096)}` },
  ]) {
    const error = await refused(registry, 'dl.probe', app, params);
    assert.equal(error.code, errorCodes.badParams);
    assert.equal(error.message, 'Invalid URL');
  }
  assert.deepEqual(calls, []);
});

test('a lookup of a link that isn’t on the web fails', async () => {
  const { registry } = setup();
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://a']) {
    const error = await refused(registry, 'dl.probe', app, { url });
    assert.equal(error.code, errorCodes.failed);
    assert.equal(error.message, 'Only http and https links are supported.');
  }
});

test('queued requests are made safe first', async () => {
  const { registry, enqueued } = setup();
  await ok(registry, 'dl.enqueue', app, {
    requests: [
      {
        url: link,
        quality: 'best',
        outputDir: '/etc',
        subtitleLanguage: '--exec=rm',
        thumbnail: 'http://insecure.example/a.jpg',
        unknown: 'dropped',
      },
    ],
  });
  const [[request]] = enqueued;
  assert.equal(request.outputDir, undefined);
  assert.equal(request.subtitleLanguage, undefined);
  assert.equal(request.thumbnail, undefined);
  assert.equal('unknown' in request, false);
});

test('nothing, too much or a link that isn’t on the web is not queued', async () => {
  const { registry, enqueued } = setup();
  for (const requests of [
    undefined,
    [],
    'https://example.com',
    Array.from({ length: 1001 }, () => ({ url: link, quality: 'best' })),
  ]) {
    const error = await refused(registry, 'dl.enqueue', app, { requests });
    assert.equal(error.message, 'Nothing to download');
  }
  const error = await refused(registry, 'dl.enqueue', app, {
    requests: [{ url: 'file:///etc/passwd', quality: 'best' }],
  });
  assert.equal(error.message, 'Only http and https links are supported.');
  assert.deepEqual(enqueued, []);
});

test('nothing is queued while Download Video is off, and that is said first', async () => {
  const { registry, enqueued } = setup({
    ytdlp: () => {
      throw new Error('Download Video is turned off.');
    },
  });
  for (const requests of [[{ url: link, quality: 'best' }], []]) {
    const error = await refused(registry, 'dl.enqueue', app, { requests });
    assert.equal(error.message, 'Download Video is turned off.');
  }
  assert.deepEqual(enqueued, []);
});

test('the app lists, pauses, resumes, retries, cancels and removes', async () => {
  const { registry, calls } = setup();
  const [job] = (await ok(registry, 'dl.enqueue', app, {
    requests: [{ url: link, quality: 'best' }],
  })) as Job[];
  const listed = (await ok(registry, 'dl.list', app)) as Job[];
  assert.deepEqual(
    listed.map(({ id }) => id),
    [job.id],
  );
  for (const verb of ['pause', 'resume', 'retry', 'cancel', 'remove']) {
    await ok(registry, `dl.${verb}`, app, { id: job.id });
  }
  assert.deepEqual(calls, [
    `pause ${job.id}`,
    `resume ${job.id}`,
    `retry ${job.id}`,
    `cancel ${job.id}`,
    `remove ${job.id}`,
  ]);
});

test('a bad id is refused before anything is done', async () => {
  const { registry, calls } = setup();
  for (const name of [
    'dl.cancel',
    'dl.pause',
    'dl.resume',
    'dl.retry',
    'dl.remove',
    'dl.preview',
    'dl.debugInfo',
    'dl.outputPath',
  ]) {
    for (const params of [
      undefined,
      {},
      { id: 7 },
      { id: '../../etc/passwd' },
      { id: 'x'.repeat(100) },
      { id: `${randomUUID()}x` },
    ]) {
      const error = await refused(registry, name, app, params);
      assert.equal(error.code, errorCodes.badParams);
      assert.equal(error.message, 'Invalid job id');
    }
  }
  assert.deepEqual(calls, []);
});

test('a card’s picture is the site’s, else a frame of the saved file', async () => {
  const { registry, jobs, previews } = setup();
  const [job] = (await ok(registry, 'dl.enqueue', app, {
    requests: [{ url: link, quality: 'best' }],
  })) as Job[];
  assert.equal(await ok(registry, 'dl.preview', app, { id: job.id }), null);
  jobs.get(job.id)!.status = 'completed';
  jobs.get(job.id)!.outputPath = '/Users/someone/Downloads/a.mp4';
  assert.equal(
    await ok(registry, 'dl.preview', app, { id: job.id }),
    'frame /Users/someone/Downloads/a.mp4',
  );
  await ok(registry, 'dl.preview', app, { id: job.id });
  assert.equal(previews.length, 1);
  jobs.get(job.id)!.thumbnail = 'https://example.com/t.jpg';
  assert.equal(
    await ok(registry, 'dl.preview', app, { id: job.id }),
    'site https://example.com/t.jpg',
  );
  assert.equal(
    await ok(registry, 'dl.preview', app, { id: randomUUID() }),
    null,
  );
});

test('a playlist video’s picture is asked for by lookup and place only', async () => {
  const { registry } = setup();
  assert.equal(
    await ok(registry, 'dl.entryThumbnail', app, { token: 't1', index: 2 }),
    'picture t1 2',
  );
  for (const params of [
    undefined,
    { token: 't1' },
    { token: 't1', index: '2' },
    { token: 'x'.repeat(65), index: 0 },
    { token: 5, index: 0 },
  ]) {
    assert.equal(await ok(registry, 'dl.entryThumbnail', app, params), null);
  }
});

test('the app gets the file a download saved, and debug text', async () => {
  const { registry, jobs } = setup();
  const [job] = (await ok(registry, 'dl.enqueue', app, {
    requests: [{ url: link, quality: 'best' }],
  })) as Job[];
  assert.equal(await ok(registry, 'dl.outputPath', app, { id: job.id }), null);
  Object.assign(jobs.get(job.id)!, {
    status: 'completed',
    outputPath: '/Users/someone/Downloads/a.mp4',
    audioLanguage: 'es',
  });
  assert.deepEqual(await ok(registry, 'dl.outputPath', app, { id: job.id }), {
    path: '/Users/someone/Downloads/a.mp4',
    completed: true,
    audioLanguage: 'es',
  });
  assert.equal(
    await ok(registry, 'dl.debugInfo', app, { id: job.id }),
    `URL: ${link}`,
  );
});

test('the file a download saved is never a grant’s, whatever it holds', async () => {
  const { registry, jobs } = setup();
  const [job] = (await ok(registry, 'dl.enqueue', grantA, {
    requests: [{ url: link, quality: 'best' }],
  })) as Job[];
  jobs.get(job.id)!.outputPath = '/Users/someone/Downloads/a.mp4';
  for (const scopes of [
    new Set<Scope>(['downloads']),
    new Set<Scope>(['downloads', 'files.tokens']),
  ]) {
    const error = await refused(
      registry,
      'dl.outputPath',
      context(grantA.principal, scopes),
      { id: job.id },
    );
    assert.equal(error.code, errorCodes.forbidden);
  }
});

test('a grant sees and acts on only the downloads it queued', async () => {
  const { registry, calls } = setup();
  const [mine] = (await ok(registry, 'dl.enqueue', app, {
    requests: [{ url: link, quality: 'best' }],
  })) as Job[];
  const [theirs] = (await ok(registry, 'dl.enqueue', grantA, {
    requests: [{ url: link, quality: 'best' }],
  })) as Job[];

  const listedA = (await ok(registry, 'dl.list', grantA)) as Job[];
  assert.deepEqual(
    listedA.map(({ id }) => id),
    [theirs.id],
  );
  assert.deepEqual(await ok(registry, 'dl.list', grantB), []);
  const listedApp = (await ok(registry, 'dl.list', app)) as Job[];
  assert.deepEqual(
    listedApp.map(({ id }) => id).sort(),
    [mine.id, theirs.id].sort(),
  );

  // The person's download, and another grant's, are left alone.
  for (const verb of ['pause', 'resume', 'retry', 'cancel', 'remove']) {
    await ok(registry, `dl.${verb}`, grantA, { id: mine.id });
    await ok(registry, `dl.${verb}`, grantB, { id: theirs.id });
  }
  assert.deepEqual(calls, []);
  assert.equal(await ok(registry, 'dl.preview', grantA, { id: mine.id }), null);

  await ok(registry, 'dl.pause', grantA, { id: theirs.id });
  assert.deepEqual(calls, [`pause ${theirs.id}`]);
});

test('a download a grant removed is gone from what it may touch', async () => {
  const { registry, jobs } = setup();
  const [job] = (await ok(registry, 'dl.enqueue', grantA, {
    requests: [{ url: link, quality: 'best' }],
  })) as Job[];
  await ok(registry, 'dl.remove', grantA, { id: job.id });
  // Should the same id come back, it would be the app's, not the grant's.
  jobs.set(job.id, job);
  assert.deepEqual(await ok(registry, 'dl.list', grantA), []);
});

test('debug text is never given to a grant, even for its own download', async () => {
  const { registry } = setup();
  const [job] = (await ok(registry, 'dl.enqueue', grantA, {
    requests: [{ url: link, quality: 'best' }],
  })) as Job[];
  assert.equal(await ok(registry, 'dl.debugInfo', grantA, { id: job.id }), '');
});

test('a caller without the downloads scope is refused every method', async () => {
  const { registry, calls, enqueued } = setup();
  const without = [
    context({ kind: 'grant', grant: 'gc', name: 'No Downloads' }, new Set()),
    context(
      { kind: 'grant', grant: 'gc', name: 'No Downloads' },
      new Set<Scope>(['catalog.read', 'tools.run', 'jobs.own']),
    ),
    context({ kind: 'launcher' }),
    // A launcher handed the scope by mistake still can't use it.
    context({ kind: 'launcher' }, new Set<Scope>(['downloads'])),
  ];
  for (const ctx of without) {
    for (const name of registry.names()) {
      const error = await refused(registry, name, ctx, {
        id: randomUUID(),
        url: link,
        requests: [{ url: link, quality: 'best' }],
      });
      assert.equal(error.code, errorCodes.forbidden);
    }
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(enqueued, []);
});

test('who may touch a download, decided alone', () => {
  const grant: Principal = { kind: 'grant', grant: 'ga', name: 'A' };
  assert.equal(mayTouchDownload({ kind: 'app' }, undefined), true);
  assert.equal(mayTouchDownload({ kind: 'app' }, 'ga'), true);
  assert.equal(mayTouchDownload(grant, 'ga'), true);
  assert.equal(mayTouchDownload(grant, undefined), false);
  assert.equal(mayTouchDownload(grant, 'gb'), false);
  assert.equal(mayTouchDownload({ kind: 'launcher' }, undefined), false);
});

test('a page’s owner key does not change what the app sees', async () => {
  const { registry } = setup();
  await ok(registry, 'dl.enqueue', app, {
    requests: [{ url: link, quality: 'best' }],
  });
  const otherPage = { ...app, owner: ownerKey('local', 2) };
  assert.equal(((await ok(registry, 'dl.list', otherPage)) as Job[]).length, 1);
});
