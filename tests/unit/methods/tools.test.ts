import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, mock, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addJobMethods,
  holds,
  mayFollow,
  mayReadText,
  PREVIEW_MAX_BYTES,
} from '../../../src/methods/jobs';
import { addRecordingMethods } from '../../../src/methods/recordings';
import {
  addToolMethods,
  checkFileRef,
  type CatalogEntry,
  fileFor,
} from '../../../src/methods/tools';
import {
  APP_ITSELF,
  type RunOwner,
  type ToolHandler,
  ToolQueue,
} from '../../../src/tools/queue';
import { Recordings } from '../../../src/tools/recordings';
import { type CallOutcome, errorCodes } from '../../../shared/core/errors';
import {
  localOwner,
  type OwnerKey,
  ownerKey,
} from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { grantableScopes, type Scope } from '../../../shared/core/scopes';
import type { ToolJob } from '../../../shared/tools';
import type { SavedFile } from '../../../shared/types';

// The temporary folder is reached through a link on macOS.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'tool-methods-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const freshDir = (name: string) => {
  made += 1;
  return realpathSync(mkdtempSync(path.join(root, `${name}-${made}-`)));
};

const app: Principal = { kind: 'app' };
const grant: Principal = { kind: 'grant', grant: 'g1', name: 'An AI App' };
const otherGrant: Principal = { kind: 'grant', grant: 'g2', name: 'Another' };

/** A caller: the app's page `page` unless said, with its scopes. */
const caller = (
  principal: Principal,
  owner: OwnerKey,
  scopes: Iterable<Scope> = principal.kind === 'grant'
    ? scopesFor(principal, grantableScopes)
    : scopesFor(principal),
): CallContext & { sent: Uint8Array[] } => {
  const sent: Uint8Array[] = [];
  return {
    principal,
    scopes: new Set(scopes),
    owner,
    signal: new AbortController().signal,
    binary: (bytes) => sent.push(bytes),
    audit: () => {},
    sent,
  };
};

/** The app's page, seeing every job as the app does. */
const page = (id: number) => caller(app, localOwner(id));

/** One of the app's pages, held to its own jobs, as a second face would
 *  be. */
const ownOnly = (id: number) =>
  caller(
    app,
    localOwner(id),
    [...scopesFor(app)].filter((s) => s !== 'jobs.all'),
  );

const viaGrant = (connection: string, principal = grant) =>
  caller(principal, ownerKey(connection, 0));

/** A tool that writes its input's name to a text file, or waits until it is
 *  cancelled when told to. */
const echoTool: ToolHandler = {
  options: {},
  accepts: 'both',
  previews: true,
  preview: async ({ outputPath, signal }) => {
    await new Promise<void>((resolve) => {
      const done = setTimeout(resolve, 300);
      signal.addEventListener('abort', () => {
        clearTimeout(done);
        resolve();
      });
    });
    writeFileSync(outputPath('', 'txt'), 'preview');
  },
  run: async ({ input, outputPath, signal }) => {
    if (input.endsWith('wait')) {
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve()),
      );
      return;
    }
    writeFileSync(outputPath(' words', 'txt'), path.basename(input));
  },
};

const gifTool: ToolHandler = {
  options: {},
  run: async ({ outputPath }) => {
    writeFileSync(outputPath('', 'gif'), 'GIF89a');
  },
};

type World = ReturnType<typeof world>;

/** A queue, its methods and the files a page could name. */
function world({
  file,
  previewKeptMs,
}: { file?: string; previewKeptMs?: number } = {}) {
  const out = freshDir('out');
  const queue = new ToolQueue({
    handlers: new Map([
      ['echo', echoTool],
      ['gif', gifTool],
    ]),
    getFfmpeg: () => null,
    getOutputDir: () => out,
    ...(file && { file }),
  });
  const tokens = new Map<string, string>();
  const saveFile = (
    where: string,
    info: { name: string; size: number; type: string },
  ): SavedFile => {
    const token = `token-${tokens.size + 1}`;
    tokens.set(token, where);
    return { kind: 'saved-file', token, ...info };
  };
  const noted: string[] = [];
  const claimed: OwnerKey[] = [];
  const open = new Set<OwnerKey>();
  const registry = new Registry();
  addToolMethods(registry, {
    queue,
    catalog: {
      about: (id) => ({
        name: `Tool ${id}`,
        group: 'test',
        accepts: ['file'],
        // One tool takes only some files, as Convert Spreadsheet does.
        ...(id === 'echo' && { extensions: ['csv', 'json'] }),
      }),
      macReason: () => null,
      missingToolkit: (id) => (id === 'gif' ? 'Media' : null),
    },
    fileOfToken: (token) => tokens.get(token) ?? null,
    download: () => undefined,
    secrets: {
      claim: (owner) => {
        claimed.push(owner);
        return true;
      },
    },
    noteSettings: (toolId) => noted.push(toolId),
    renameInfo: async (files) => ({ files, folders: [] }) as never,
    // The test tools aren't real ones: grants hold them, and AI apps may
    // use them, so these tests see only what the files and jobs allow.
    grantOf: () => ({ tools: ['echo', 'gif'] }),
    exposureOf: () => ({ exposure: 'on' }),
  });
  const previewDir = freshDir('previews');
  const jobMethods = addJobMethods(registry, {
    queue,
    pageOpen: (owner) => open.has(owner),
    saveFile,
    fileOfToken: (token) => tokens.get(token) ?? null,
    mediaFile: (ref) => {
      const found = tokens.get((ref as { token: string }).token);
      if (!found) throw new Error('That file is no longer available.');
      return found;
    },
    previewFile: async () => ({ thumbnail: null, duration: 1 }),
    sourceThumbnail: async () => null,
    previewProgress: () => {},
    previewDir,
    ...(previewKeptMs !== undefined && { previewKeptMs }),
  });
  const recordings = new Recordings(freshDir('recordings'));
  addRecordingMethods(registry, { recordings, saveFile });

  const input = path.join(freshDir('in'), 'clip.txt');
  writeFileSync(input, 'some words');
  return {
    queue,
    registry,
    jobMethods,
    /** The files in the previews' folder now. */
    previews: () => readdirSync(previewDir),
    input,
    tokens,
    noted,
    claimed,
    open,
    call: (ctx: CallContext, name: string, params?: unknown) =>
      registry.call(name, ctx, params),
  };
}

const result = <T>(outcome: CallOutcome): T => {
  if ('error' in outcome) {
    assert.fail(`refused: ${outcome.error.message}`);
  }
  return outcome.result as T;
};

const refusal = (outcome: CallOutcome) => {
  assert.ok('error' in outcome, 'expected a refusal');
  return outcome.error;
};

/** Waits until the queue has finished the job `id`. */
function finished(queue: ToolQueue, id: string): Promise<ToolJob> {
  return new Promise((resolve) => {
    const check = () => {
      const job = queue.list().find((one) => one.id === id);
      if (job && ['done', 'failed', 'cancelled'].includes(job.status)) {
        queue.off('job-updated', check);
        resolve(job);
      }
    };
    queue.on('job-updated', check);
    check();
  });
}

async function runLink(w: World, ctx: CallContext, link = 'https://a.test/x') {
  const [job] = result<ToolJob[]>(
    await w.call(ctx, 'tools.run', { toolId: 'echo', links: [link] }),
  );
  return job;
}

describe('jobs belong to who started them', () => {
  test('another caller without jobs.all can’t see, cancel or read a job', async () => {
    const w = world();
    const mine = viaGrant('c1');
    const theirs = viaGrant('c2', otherGrant);
    const waiting = await runLink(w, mine, 'https://a.test/wait');
    const done = await runLink(w, mine);
    await finished(w.queue, done.id);

    const listed = (ctx: CallContext) =>
      w
        .call(ctx, 'jobs.list')
        .then((o) => result<ToolJob[]>(o).map((j) => j.id));
    assert.deepEqual((await listed(mine)).sort(), [waiting.id, done.id].sort());
    assert.deepEqual(await listed(theirs), []);

    // Cancelling it does nothing, as for a job that isn't there.
    result(await w.call(theirs, 'jobs.cancel', { id: waiting.id }));
    assert.equal(
      w.queue.list().find((job) => job.id === waiting.id)?.status,
      'running',
    );
    result(await w.call(theirs, 'jobs.remove', { id: done.id }));
    assert.ok(w.queue.list().some((job) => job.id === done.id));
    assert.equal(
      result(await w.call(theirs, 'jobs.undo', { id: done.id })),
      'Nothing to undo.',
    );
    assert.equal(
      refusal(await w.call(theirs, 'jobs.outputText', { id: done.id })).message,
      'Forbidden',
    );
    assert.deepEqual(
      result(await w.call(theirs, 'jobs.outputs', { id: done.id })),
      [],
    );
    assert.deepEqual(
      result(await w.call(theirs, 'jobs.preview', { id: done.id })),
      { thumbnail: null, duration: null },
    );

    // Its owner can, and does.
    assert.deepEqual(
      result(await w.call(mine, 'jobs.outputText', { id: done.id })),
      { kind: 'plain', text: 'x' },
    );
    // An AI app names files by path, so it is told where its own are.
    const outputs = result<{ name: string; size: number; path?: string }[]>(
      await w.call(mine, 'jobs.outputs', { id: done.id }),
    );
    assert.deepEqual(
      outputs.map(({ name, size }) => ({ name, size })),
      [{ name: 'x words.txt', size: 1 }],
    );
    assert.equal(outputs[0].path, w.queue.outputsOf(done.id)[0]);
    result(await w.call(mine, 'jobs.cancel', { id: waiting.id }));
    assert.equal((await finished(w.queue, waiting.id)).status, 'cancelled');
  });

  test('the same page number on another connection is another owner', async () => {
    const w = world();
    const job = await runLink(
      w,
      caller(
        app,
        ownerKey('c7', 1),
        [...scopesFor(app)].filter((s) => s !== 'jobs.all'),
      ),
    );
    await finished(w.queue, job.id);
    assert.deepEqual(result(await w.call(ownOnly(1), 'jobs.list')), []);
  });

  test('a caller with jobs.all sees and cancels everyone’s', async () => {
    const w = world();
    const job = await runLink(w, viaGrant('c1'), 'https://a.test/wait');
    const seen = result<ToolJob[]>(await w.call(page(1), 'jobs.list'));
    assert.deepEqual(
      seen.map((one) => one.id),
      [job.id],
    );
    result(await w.call(page(1), 'jobs.cancel', { id: job.id }));
    assert.equal((await finished(w.queue, job.id)).status, 'cancelled');
  });

  test('a grant handed jobs.all by mistake still sees only its own', async () => {
    const w = world();
    const job = await runLink(w, page(1));
    await finished(w.queue, job.id);
    const given = caller(grant, ownerKey('c1', 0), [
      ...grantableScopes,
      'jobs.all',
    ]);
    assert.deepEqual(result(await w.call(given, 'jobs.list')), []);
    assert.equal(
      refusal(await w.call(given, 'jobs.outputText', { id: job.id })).message,
      'Forbidden',
    );
    assert.equal(holds(given, 'jobs.all'), false);
    assert.equal(holds(page(1), 'jobs.all'), true);
  });

  test('a run is noted with whom it belongs to, and who started it', async () => {
    const w = world();
    const job = await runLink(w, viaGrant('c1'));
    assert.deepEqual(w.queue.ownerOf(job.id), {
      owner: ownerKey('c1', 0),
      by: grant,
      held: true,
    });
    // Nothing the page is sent says so.
    assert.equal('owner' in job || 'by' in job, false);
  });

  test('a grant’s run doesn’t change what tools start from; the app’s does', async () => {
    const w = world();
    await runLink(w, viaGrant('c1'));
    assert.deepEqual(w.noted, []);
    await runLink(w, page(1));
    assert.deepEqual(w.noted, ['echo']);
  });

  test('a password ticket is claimed for the caller that runs', async () => {
    const w = world();
    await runLink(w, viaGrant('c1'));
    // The echo tool has no password option: nothing is claimed.
    assert.deepEqual(w.claimed, []);
  });
});

describe('who may read a run’s words', () => {
  const run = (owner: OwnerKey, held = true): RunOwner => ({
    owner,
    by: app,
    held,
  });
  const openPages =
    (...pages: number[]) =>
    (owner: OwnerKey) =>
      pages.some((one) => localOwner(one) === owner);

  test('the page that ran it', () => {
    assert.equal(
      mayReadText(page(1), run(localOwner(1)), openPages(1, 2)),
      true,
    );
  });

  test('not another open page’s, even with jobs.all', () => {
    assert.equal(
      mayReadText(page(2), run(localOwner(1)), openPages(1, 2)),
      false,
    );
  });

  test('a run whose page has gone, or from before, is anyone’s with jobs.all', () => {
    assert.equal(mayReadText(page(2), run(localOwner(1)), openPages(2)), true);
    assert.equal(
      mayReadText(page(2), run(localOwner(1), false), openPages(1, 2)),
      true,
    );
    assert.equal(mayReadText(page(2), run(APP_ITSELF), openPages(1, 2)), true);
  });

  test('without jobs.all, only its own', () => {
    assert.equal(
      mayReadText(ownOnly(2), run(localOwner(1)), openPages(2)),
      false,
    );
    assert.equal(
      mayReadText(ownOnly(2), run(localOwner(1), false), openPages()),
      false,
    );
    assert.equal(
      mayReadText(ownOnly(1), run(localOwner(1)), openPages(1)),
      true,
    );
  });

  test('a page number reused after a restart isn’t the run’s page', () => {
    // Kept from before: held by no connection, so not "its own".
    assert.equal(
      mayReadText(ownOnly(1), run(localOwner(1), false), openPages(1)),
      false,
    );
    assert.equal(mayFollow(ownOnly(1), run(localOwner(1), false)), false);
  });

  test('none for a run that isn’t there', () => {
    assert.equal(mayReadText(page(1), undefined, openPages(1)), false);
    assert.equal(mayFollow(page(1), undefined), false);
  });

  test('a connection closing lets go of its runs', async () => {
    const w = world();
    const job = await runLink(w, caller(app, ownerKey('c7', 1)));
    await finished(w.queue, job.id);
    const reader = page(2);
    w.open.add(ownerKey('c7', 1));
    assert.equal(
      refusal(await w.call(reader, 'jobs.outputText', { id: job.id })).message,
      'Forbidden',
    );
    w.queue.releaseConnection('c');
    assert.equal(w.queue.ownerOf(job.id)?.held, true);
    w.queue.releaseConnection('c7');
    assert.equal(w.queue.ownerOf(job.id)?.held, false);
    assert.equal(
      result<{ text: string }>(
        await w.call(reader, 'jobs.outputText', { id: job.id }),
      ).text,
      'x',
    );
  });
});

describe('kept runs', () => {
  test('a jobs.json from before owners loads, as the app’s and held by none', async () => {
    const file = path.join(freshDir('kept'), 'jobs.json');
    const w = world({ file });
    const job = await runLink(w, page(3));
    await finished(w.queue, job.id);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved[0].owner, localOwner(3));
    assert.deepEqual(saved[0].by, app);
    // As it was written before runs had owners.
    delete saved[0].owner;
    delete saved[0].by;
    writeFileSync(file, JSON.stringify(saved));

    const again = world({ file });
    assert.deepEqual(again.queue.ownerOf(job.id), {
      owner: APP_ITSELF,
      by: app,
      held: false,
    });
    assert.deepEqual(
      result<ToolJob[]>(await again.call(page(3), 'jobs.list')).map(
        (j) => j.id,
      ),
      [job.id],
    );
    // Not a grant's, which sees only its own.
    assert.deepEqual(result(await again.call(viaGrant('c1'), 'jobs.list')), []);
  });

  test('a grant’s run is kept as the grant’s, and forged owners are read as the app', async () => {
    const file = path.join(freshDir('kept'), 'jobs.json');
    const w = world({ file });
    const job = await runLink(w, viaGrant('c1'));
    await finished(w.queue, job.id);
    assert.deepEqual(world({ file }).queue.ownerOf(job.id), {
      owner: ownerKey('c1', 0),
      by: grant,
      held: false,
    });
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    saved[0].owner = 'not a key';
    saved[0].by = { kind: 'root' };
    writeFileSync(file, JSON.stringify(saved));
    assert.deepEqual(world({ file }).queue.ownerOf(job.id), {
      owner: APP_ITSELF,
      by: app,
      held: false,
    });
  });
});

describe('what a run may be given', () => {
  test('a path a caller names itself is refused, whoever asks', async () => {
    const w = world();
    for (const ctx of [page(1), viaGrant('c1')]) {
      const error = refusal(
        await w.call(ctx, 'tools.run', {
          toolId: 'echo',
          files: [{ path: w.input }],
        }),
      );
      assert.equal(error.code, errorCodes.failed);
      assert.match(error.message, /by path/);
    }
    assert.deepEqual(w.queue.list(), []);
  });

  test('a token or a picked file needs files.tokens, which no grant holds', async () => {
    const w = world();
    w.tokens.set('t1', w.input);
    for (const files of [[{ token: 't1' }], [{ picked: w.input }]]) {
      const error = refusal(
        await w.call(viaGrant('c1'), 'tools.run', { toolId: 'echo', files }),
      );
      assert.equal(error.message, 'Forbidden');
      // Even handed the scope by mistake.
      const given = caller(grant, ownerKey('c1', 0), [
        ...grantableScopes,
        'files.tokens',
      ]);
      assert.equal(
        refusal(await w.call(given, 'tools.run', { toolId: 'echo', files }))
          .message,
        'Forbidden',
      );
    }
    assert.deepEqual(w.queue.list(), []);
  });

  test('the app runs on a picked file or a token', async () => {
    const w = world();
    w.tokens.set('t1', w.input);
    const [byToken] = result<ToolJob[]>(
      await w.call(page(1), 'tools.run', {
        toolId: 'echo',
        files: [{ token: 't1' }],
      }),
    );
    const [byPick] = result<ToolJob[]>(
      await w.call(page(1), 'tools.run', {
        toolId: 'echo',
        files: [{ picked: w.input }],
      }),
    );
    assert.equal((await finished(w.queue, byToken.id)).status, 'done');
    assert.equal((await finished(w.queue, byPick.id)).status, 'done');
    assert.equal(
      refusal(
        await w.call(page(1), 'tools.run', {
          toolId: 'echo',
          files: [{ token: 'gone' }],
        }),
      ).message,
      'A saved file is no longer known.',
    );
  });

  test('a file named two ways at once, or oddly, is refused', () => {
    for (const bad of [
      { token: 't', picked: '/a' },
      { path: 'relative' },
      {},
      'just a string',
      null,
      { token: 'x'.repeat(65) },
    ]) {
      assert.throws(() => checkFileRef(bad), /Invalid request/, String(bad));
    }
  });

  test('fileFor names only what the caller may use', () => {
    const lookUp = (token: string) => (token === 't' ? '/files/t' : null);
    const app1 = page(1);
    assert.equal(fileFor(app1, { token: 't' }, lookUp), '/files/t');
    assert.equal(fileFor(app1, { token: 'u' }, lookUp), null);
    assert.equal(fileFor(app1, { picked: '/a' }, lookUp), '/a');
    assert.throws(() => fileFor(app1, { path: '/a' }, lookUp), /by path/);
    assert.throws(
      () => fileFor(viaGrant('c1'), { picked: '/a' }, lookUp),
      /Forbidden/,
    );
  });

  test('another caller’s outputs can’t be chained onto', async () => {
    const w = world();
    const job = await runLink(w, viaGrant('c1'));
    await finished(w.queue, job.id);
    const chained = {
      toolId: 'echo',
      outputs: [{ source: 'tool', jobId: job.id, index: 0 }],
    };
    assert.equal(
      refusal(await w.call(viaGrant('c2', otherGrant), 'tools.run', chained))
        .message,
      'That file is no longer available.',
    );
    const [next] = result<ToolJob[]>(
      await w.call(viaGrant('c1'), 'tools.run', chained),
    );
    assert.equal((await finished(w.queue, next.id)).status, 'done');
    // What a download saved is the app's to name.
    assert.equal(
      refusal(
        await w.call(viaGrant('c1'), 'tools.run', {
          toolId: 'echo',
          outputs: [
            {
              source: 'download',
              jobId: '11111111-1111-1111-1111-111111111111',
              index: 0,
            },
          ],
        }),
      ).message,
      'That file is no longer available.',
    );
  });

  test('a grant can’t reach the app’s file methods at all', async () => {
    const w = world();
    const job = await runLink(w, viaGrant('c1'));
    await finished(w.queue, job.id);
    for (const name of [
      'jobs.outputPath',
      'jobs.revealPath',
      'jobs.outputFile',
      'jobs.sourcePath',
      'jobs.subtitledVideo',
      'jobs.makePreview',
      'jobs.cancelPreview',
      'jobs.previewBytes',
      'tools.renameInfo',
      'recordings.begin',
      'recordings.append',
      'recordings.finish',
      'recordings.discard',
      'recordings.leftover',
    ]) {
      const error = refusal(
        await w.call(viaGrant('c1'), name, { id: job.id, index: 0 }),
      );
      assert.equal(error.code, errorCodes.forbidden, name);
    }
  });
});

describe('the tool list', () => {
  test('lists every tool a run can be started for, with no path', async () => {
    const w = world();
    const list = result<CatalogEntry[]>(
      await w.call(viaGrant('c1'), 'catalog.list'),
    );
    assert.deepEqual(
      list.map((tool) => [tool.id, tool.takes, tool.reason]),
      [
        ['echo', 'both', null],
        ['gif', 'files', 'This needs the Media toolkit.'],
      ],
    );
    assert.doesNotMatch(JSON.stringify(list), /\//);
  });

  test('names the only extensions a tool takes, and none for one that takes all', async () => {
    const w = world();
    const list = result<CatalogEntry[]>(
      await w.call(viaGrant('c1'), 'catalog.list'),
    );
    const byId = new Map(list.map((tool) => [tool.id, tool]));
    assert.deepEqual(byId.get('echo')?.extensions, ['csv', 'json']);
    assert.ok(!('extensions' in (byId.get('gif') ?? {})));
  });
});

describe('the app’s file methods', () => {
  test('paths and tokens of outputs go only to a caller that may see the job', async () => {
    const w = world();
    const job = await runLink(w, viaGrant('c1'));
    await finished(w.queue, job.id);
    const output = w.queue.outputsOf(job.id)[0];
    assert.equal(
      result(await w.call(page(1), 'jobs.outputPath', { id: job.id })),
      output,
    );
    assert.equal(
      result(await w.call(ownOnly(1), 'jobs.outputPath', { id: job.id })),
      null,
    );
    assert.equal(
      result(await w.call(ownOnly(1), 'jobs.revealPath', { id: job.id })),
      null,
    );
    assert.equal(
      refusal(await w.call(ownOnly(1), 'jobs.outputFile', { id: job.id }))
        .message,
      'That result is no longer there.',
    );
    const saved = result<SavedFile>(
      await w.call(page(1), 'jobs.outputFile', { id: job.id }),
    );
    assert.equal(w.tokens.get(saved.token), output);
  });

  test('an odd output index or job id is refused', async () => {
    const w = world();
    for (const params of [
      { id: 'nope' },
      { id: '11111111-1111-1111-1111-111111111111', index: -1 },
      { id: '11111111-1111-1111-1111-111111111111', index: 0.5 },
      { id: '11111111-1111-1111-1111-111111111111', index: '0' },
    ]) {
      assert.equal(
        refusal(await w.call(page(1), 'jobs.outputPath', params)).code,
        errorCodes.badParams,
      );
    }
  });

  test('a GIF is sent as binary after its answer', async () => {
    const w = world();
    const gif = path.join(freshDir('gif'), 'a.gif');
    writeFileSync(gif, 'x');
    const [job] = result<ToolJob[]>(
      await w.call(page(1), 'tools.run', {
        toolId: 'gif',
        files: [{ picked: gif }],
      }),
    );
    await finished(w.queue, job.id);
    const ctx = page(1);
    assert.deepEqual(
      result(await w.call(ctx, 'jobs.gifBytes', { id: job.id })),
      {
        binary: true,
        size: 6,
      },
    );
    assert.equal(Buffer.from(ctx.sent[0]).toString(), 'GIF89a');
    // Not to another caller's job.
    const other = ownOnly(2);
    assert.equal(
      refusal(await w.call(other, 'jobs.gifBytes', { id: job.id })).message,
      'This isn’t a GIF.',
    );
    assert.deepEqual(other.sent, []);
  });

  test('a GIF is sent in pieces from where it is asked for', async () => {
    const w = world();
    const gif = path.join(freshDir('gif'), 'a.gif');
    writeFileSync(gif, 'x');
    const [job] = result<ToolJob[]>(
      await w.call(page(1), 'tools.run', {
        toolId: 'gif',
        files: [{ picked: gif }],
      }),
    );
    await finished(w.queue, job.id);
    const ctx = page(1);
    assert.deepEqual(
      result(await w.call(ctx, 'jobs.gifBytes', { id: job.id, start: 2 })),
      { binary: true, size: 6, start: 2, length: 4 },
    );
    assert.equal(Buffer.from(ctx.sent[0]).toString(), 'F89a');
    // Past the end there is nothing more.
    assert.deepEqual(
      result(await w.call(ctx, 'jobs.gifBytes', { id: job.id, start: 6 })),
      { binary: true, size: 6, start: 6, length: 0 },
    );
    assert.equal(ctx.sent[1].byteLength, 0);
    for (const start of [-1, 0.5, '0', null]) {
      assert.equal(
        refusal(await w.call(ctx, 'jobs.gifBytes', { id: job.id, start })).code,
        errorCodes.badParams,
      );
    }
    // Not to another caller's job.
    const other = ownOnly(2);
    assert.equal(
      refusal(await w.call(other, 'jobs.gifBytes', { id: job.id, start: 0 }))
        .message,
      'This isn’t a GIF.',
    );
    assert.deepEqual(other.sent, []);
  });

  test('one caller can’t stop another’s preview', async () => {
    const w = world();
    w.tokens.set('t1', w.input);
    const id = '22222222-2222-2222-2222-222222222222';
    const request = {
      id,
      toolId: 'echo',
      media: { source: 'file', token: 't1' },
      values: {},
    };
    const first = w.call(page(1), 'jobs.makePreview', request);
    result(await w.call(page(2), 'jobs.cancelPreview', { id }));
    const made = result<{ bytes: Uint8Array }>(await first);
    assert.equal(Buffer.from(made.bytes).toString(), 'preview');

    const second = w.call(page(1), 'jobs.makePreview', request);
    result(await w.call(page(1), 'jobs.cancelPreview', { id }));
    assert.equal(refusal(await second).message, 'Cancelled');
  });

  const lookId = '33333333-3333-3333-3333-333333333333';
  /** Makes a preview to be fetched, for `ctx`. */
  const lookIn = async (w: World, ctx: CallContext) => {
    w.tokens.set('t1', w.input);
    assert.deepEqual(
      result(
        await w.call(ctx, 'jobs.makePreview', {
          id: lookId,
          toolId: 'echo',
          media: { source: 'file', token: 't1' },
          values: {},
          pieces: true,
        }),
      ),
      { size: 7 },
    );
    assert.equal(w.previews().length, 1);
  };

  test('a preview nobody fetches is deleted after its time', async () => {
    const w = world({ previewKeptMs: 20 });
    // Made without a check of the folder: it may be gone by then.
    w.tokens.set('t1', w.input);
    result(
      await w.call(page(1), 'jobs.makePreview', {
        id: lookId,
        toolId: 'echo',
        media: { source: 'file', token: 't1' },
        values: {},
        pieces: true,
      }),
    );
    const end = Date.now() + 10_000;
    while (w.previews().length > 0 && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(w.previews(), []);
    assert.equal(
      refusal(await w.call(page(1), 'jobs.previewBytes', { id: lookId }))
        .message,
      'This preview is no longer there. Make it again.',
    );
  });

  test('a page’s previews go with it, and no other page’s do', async () => {
    const w = world();
    await lookIn(w, page(1));
    w.jobMethods.dropOwner(localOwner(2));
    assert.equal(w.previews().length, 1);
    w.jobMethods.dropOwner(localOwner(1));
    assert.deepEqual(w.previews(), []);
  });

  test('an odd place to start from, or way to ask, is refused', async () => {
    const w = world();
    await lookIn(w, page(1));
    for (const start of [-1, 0.5, '0', null]) {
      assert.equal(
        refusal(
          await w.call(page(1), 'jobs.previewBytes', { id: lookId, start }),
        ).code,
        errorCodes.badParams,
      );
    }
    for (const pieces of [1, 'yes', null]) {
      assert.equal(
        refusal(
          await w.call(page(1), 'jobs.makePreview', {
            id: lookId,
            toolId: 'echo',
            media: { source: 'file', token: 't1' },
            pieces,
          }),
        ).code,
        errorCodes.badParams,
      );
    }
    // Past the end there is nothing, and what is there still waits.
    const ctx = page(1);
    assert.deepEqual(
      result(await w.call(ctx, 'jobs.previewBytes', { id: lookId, start: 9 })),
      { binary: true, size: 7, start: 9, length: 0 },
    );
    assert.equal(w.previews().length, 1);
    w.jobMethods.stopAll();
    assert.deepEqual(w.previews(), []);
  });
});

describe('a file is opened once, for its size and its bytes', () => {
  /**
   * Runs `call` watching each file it opens, and checks that it opened
   * `opened` of them and closed every one. With `broken`, reading one fails.
   */
  const watching = async (
    opened: number,
    call: () => Promise<CallOutcome>,
    broken = false,
  ) => {
    // The class of an open file isn't exported, so it is taken from one.
    const one = await open(root, 'r');
    const kind = Object.getPrototypeOf(one) as typeof one;
    await one.close();
    const seen: (typeof one)[] = [];
    const { stat } = kind;
    const mocks = [
      mock.method(kind, 'stat', function (this: typeof one) {
        seen.push(this);
        return stat.call(this);
      }),
      ...(broken
        ? (['read', 'readFile'] as const).map((name) =>
            mock.method(kind, name, () =>
              Promise.reject(new Error('It broke.')),
            ),
          )
        : []),
    ];
    try {
      const outcome = await call();
      assert.equal(seen.length, opened);
      // A closed file's number is -1.
      assert.ok(seen.every((handle) => handle.fd === -1));
      return outcome;
    } finally {
      for (const each of mocks) each.mock.restore();
    }
  };

  /** A finished GIF, and asking for its bytes. */
  const gifOf = async () => {
    const w = world();
    const [job] = result<ToolJob[]>(
      await w.call(page(1), 'tools.run', {
        toolId: 'gif',
        files: [{ picked: w.input }],
      }),
    );
    await finished(w.queue, job.id);
    const ctx = page(1);
    return {
      file: w.queue.outputsOf(job.id)[0],
      sent: ctx.sent,
      ask: (start?: number) =>
        w.call(ctx, 'jobs.gifBytes', {
          id: job.id,
          ...(start !== undefined && { start }),
        }),
    };
  };

  for (const [how, start] of [
    ['whole', undefined],
    ['in pieces', 0],
  ] as const) {
    test(`a GIF sent ${how}`, async () => {
      const gif = await gifOf();
      result(await watching(1, () => gif.ask(start)));
      assert.equal(Buffer.from(gif.sent[0]).toString(), 'GIF89a');

      const failed = refusal(await watching(1, () => gif.ask(start), true));
      assert.equal(failed.message, 'It broke.');

      // Sparse: its size without its bytes.
      truncateSync(gif.file, 1024 * 1024 * 1024 + 1);
      assert.equal(
        refusal(await watching(1, () => gif.ask(start))).message,
        'This GIF is too large to play in the app.',
      );

      rmSync(gif.file);
      assert.equal(
        refusal(await watching(0, () => gif.ask(start))).message,
        'The file is no longer where it was saved.',
      );

      // Opening it fails in another way, but nothing can be found there.
      symlinkSync(gif.file, gif.file);
      assert.equal(
        refusal(await watching(0, () => gif.ask(start))).message,
        'The file is no longer where it was saved.',
      );
      assert.equal(gif.sent.length, 1);
    });
  }

  for (const pieces of [false, true]) {
    test(`a preview ${pieces ? 'fetched in pieces' : 'in its answer'}`, async () => {
      const w = world();
      w.tokens.set('t1', w.input);
      const id = '44444444-4444-4444-4444-444444444444';
      const file = path.join(freshDir('look'), 'look.png');
      mock.method(w.queue, 'preview', async () => ({ output: file }));
      const make = () =>
        w.call(page(1), 'jobs.makePreview', {
          id,
          toolId: 'echo',
          media: { source: 'file', token: 't1' },
          values: {},
          pieces,
        });
      const fetchIt = (ctx: CallContext) =>
        w.call(ctx, 'jobs.previewBytes', { id });

      writeFileSync(file, 'look');
      const answer = result(await watching(1, make));
      if (pieces) {
        assert.deepEqual(answer, { size: 4 });
        const ctx = page(1);
        result(await watching(1, () => fetchIt(ctx)));
        assert.equal(Buffer.from(ctx.sent[0]).toString(), 'look');
      } else {
        assert.deepEqual(answer, {
          bytes: new Uint8Array(Buffer.from('look')),
          size: 4,
        });
      }
      assert.ok(!existsSync(file));

      // Reading it fails: it is closed, and deleted all the same.
      writeFileSync(file, 'look');
      if (pieces) {
        result(await make());
        assert.equal(
          refusal(await watching(1, () => fetchIt(page(1)), true)).message,
          'This preview is no longer there. Make it again.',
        );
      } else {
        assert.equal(
          refusal(await watching(1, make, true)).message,
          'It broke.',
        );
      }
      assert.ok(!existsSync(file));

      // Sparse: its size without its bytes.
      writeFileSync(file, '');
      truncateSync(file, PREVIEW_MAX_BYTES + 1);
      assert.equal(
        refusal(await watching(1, make)).message,
        'This preview is too large to show.',
      );
      assert.ok(!existsSync(file));

      // Gone before it could be opened, or before it was fetched.
      const { message } = refusal(await watching(0, make));
      assert.ok(!message.includes(root), message);
      if (pieces) {
        writeFileSync(file, 'look');
        result(await make());
        rmSync(file);
        assert.equal(
          refusal(await watching(0, () => fetchIt(page(1)))).message,
          'This preview is no longer there. Make it again.',
        );
      }
    });
  }
});

describe('recordings', () => {
  test('only the caller that began one may add to it or finish it', async () => {
    const w = world();
    const id = result<string>(
      await w.call(page(1), 'recordings.begin', { type: 'audio/webm' }),
    );
    const bytes = new Uint8Array([1, 2, 3]);
    assert.equal(
      refusal(await w.call(page(2), 'recordings.append', { id, data: bytes }))
        .code,
      errorCodes.failed,
    );
    result(await w.call(page(1), 'recordings.append', { id, data: bytes }));
    assert.equal(
      refusal(await w.call(page(2), 'recordings.finish', { id })).code,
      errorCodes.failed,
    );
    const saved = result<SavedFile>(
      await w.call(page(1), 'recordings.finish', { id }),
    );
    assert.equal(saved.size, 3);
  });

  test('a piece that isn’t bytes is refused', async () => {
    const w = world();
    const id = result<string>(
      await w.call(page(1), 'recordings.begin', { type: 'audio/webm' }),
    );
    for (const data of ['abc', [1, 2], null]) {
      assert.equal(
        refusal(await w.call(page(1), 'recordings.append', { id, data })).code,
        errorCodes.badParams,
      );
    }
  });

  test('whether system audio can be recorded is anyone’s to ask', async () => {
    const w = world();
    assert.equal(
      result(await w.call(viaGrant('c1'), 'recordings.systemAudio')),
      null,
    );
  });
});
