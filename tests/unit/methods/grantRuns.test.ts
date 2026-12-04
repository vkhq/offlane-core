// SPDX-License-Identifier: GPL-3.0-or-later
// An AI app's runs, by path, through the method table and a real queue on
// real files: a file inside a folder it was given runs and its results go
// in its own folder, and every other way of naming a file is refused before
// a job starts. Then the same through its MCP tools.

import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallOutcome } from '../../../shared/core/errors';
import type { Grant } from '../../../shared/core/grants';
import { ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { grantableScopes, type Scope } from '../../../shared/core/scopes';
import type { ToolJob } from '../../../shared/tools';
import type { AuditEntry, CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import type {
  TaskContext,
  ToolAnswer,
  ToolContext,
  ToolResult,
} from '../../../src/mcp/endpoint';
import { mcpTools } from '../../../src/mcp/tools';
import { addJobMethods } from '../../../src/methods/jobs';
import { addToolMethods } from '../../../src/methods/tools';
import { canWrite } from '../../../src/tools/outputFolder';
import { type ToolHandler, ToolQueue } from '../../../src/tools/queue';

// The temporary folder is reached through a link on macOS.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'grant-runs-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;

/** While set, runs wait for it before they write. */
let hold: Promise<void> | null = null;

/** Writes its input's text, upper-cased, to a text file beside its name. */
const shout: ToolHandler = {
  options: {},
  run: async ({ input, outputPath }) => {
    await hold;
    writeFileSync(
      outputPath(' loud', 'txt'),
      readFileSync(input, 'utf8').toUpperCase(),
    );
  },
};

/** A person's home with a granted folder, a secret and a save folder; a
 *  queue and its methods, with the grant `grant`. */
function world(grant: Partial<Grant> | null = {}) {
  made += 1;
  const home = path.join(root, `home-${made}`);
  const movies = path.join(home, 'Movies');
  const downloads = path.join(home, 'Downloads');
  const ssh = path.join(home, '.ssh');
  const userData = path.join(home, 'Library', 'Application Support', 'Offlane');
  for (const dir of [movies, downloads, ssh, userData]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(path.join(movies, 'notes.txt'), 'some words');
  writeFileSync(path.join(home, 'elsewhere.txt'), 'not given');
  writeFileSync(path.join(ssh, 'id_ed25519'), 'a secret');
  // A link inside the given folder to the secret outside it.
  symlinkSync(path.join(ssh, 'id_ed25519'), path.join(movies, 'key.txt'));

  const full: Grant | null = grant && {
    id: 'grt_0123456789abcdef',
    name: 'Claude',
    createdAt: 0,
    lastUsedAt: null,
    keyHash: '',
    keyHint: 'abcd',
    scopes: [...grantableScopes],
    tools: ['shout', 'compress-pdf'],
    folders: [movies],
    outputs: 'subfolder',
    expiresAt: null,
    revokedAt: null,
    ...grant,
  };

  const queue = new ToolQueue({
    // A real tool id, so the MCP tools offer it; a fake handler.
    handlers: new Map([
      ['shout', shout],
      ['compress-pdf', shout],
    ]),
    getFfmpeg: () => null,
    getOutputDir: () => downloads,
  });
  const registry = new Registry();
  addToolMethods(registry, {
    queue,
    catalog: {
      about: () => undefined,
      macReason: () => null,
      missingToolkit: () => null,
    },
    fileOfToken: (token) =>
      token === 't1' ? path.join(movies, 'notes.txt') : null,
    download: () => undefined,
    renameInfo: async () => ({ files: [], folders: [] }) as never,
    grantOf: () => full,
    exposureOf: () => ({ exposure: 'on' }),
    grantFiles: {
      grantOf: () => full,
      home,
      userData,
      saveDir: () => downloads,
      writable: canWrite,
    },
  });
  addJobMethods(registry, {
    queue,
    pageOpen: () => false,
    saveFile: () => {
      throw new Error('unused');
    },
    fileOfToken: () => null,
    mediaFile: () => {
      throw new Error('unused');
    },
    previewFile: async () => ({ thumbnail: null, duration: null }),
    sourceThumbnail: async () => null,
    previewProgress: () => {},
    previewDir: path.join(home, 'previews'),
  });
  return { home, movies, downloads, ssh, queue, registry };
}

const principal: Principal = {
  kind: 'grant',
  grant: 'grt_0123456789abcdef',
  name: 'Claude',
};

const caller = (
  who: Principal = principal,
  scopes: Iterable<Scope> = who.kind === 'grant'
    ? scopesFor(who, grantableScopes)
    : scopesFor(who),
): CallContext => ({
  principal: who,
  scopes: new Set(scopes),
  owner: ownerKey('c1', 0),
  signal: new AbortController().signal,
  audit: (entry) => audited.push(entry),
});

/** What the method table wrote down, for every caller. */
const audited: AuditEntry[] = [];

const result = <T>(outcome: CallOutcome): T => {
  if ('error' in outcome) assert.fail(`refused: ${outcome.error.message}`);
  return outcome.result as T;
};

const refused = (outcome: CallOutcome) => {
  assert.ok('error' in outcome, 'expected a refusal');
  return outcome.error.message;
};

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

describe('an AI app runs a tool on files by path', () => {
  test('a file in a folder it was given runs; results go in its own folder', async () => {
    const w = world();
    const ctx = caller();
    const [job] = result<ToolJob[]>(
      await w.registry.call('tools.run', ctx, {
        toolId: 'shout',
        files: [{ path: path.join(w.movies, 'notes.txt') }],
      }),
    );
    assert.equal((await finished(w.queue, job.id)).status, 'done');
    const outputs = result<{ name: string; path: string }[]>(
      await w.registry.call('jobs.outputs', ctx, { id: job.id }),
    );
    const own = path.join(w.downloads, 'Offlane', 'Claude');
    assert.deepEqual(outputs, [
      {
        name: 'notes loud.txt',
        size: 10,
        path: path.join(own, 'notes loud.txt'),
      },
    ]);
    assert.equal(readFileSync(outputs[0].path, 'utf8'), 'SOME WORDS');
  });

  test('beside its inputs, when the person allowed that', async () => {
    const w = world({ outputs: 'beside' });
    const [job] = result<ToolJob[]>(
      await w.registry.call('tools.run', caller(), {
        toolId: 'shout',
        files: [{ path: path.join(w.movies, 'notes.txt') }],
      }),
    );
    await finished(w.queue, job.id);
    assert.deepEqual(w.queue.outputsOf(job.id), [
      path.join(w.movies, 'notes loud.txt'),
    ]);
  });

  test('anything outside its folders is refused, and nothing starts', async () => {
    const w = world();
    const cases: [string, RegExp][] = [
      [
        path.join(w.home, 'elsewhere.txt'),
        /isn’t in a folder this app was given/,
      ],
      [path.join(w.movies, 'key.txt'), /isn’t in a folder this app was given/],
      [`${w.movies}/../elsewhere.txt`, /isn’t a file Offlane can use/],
      [path.join(w.ssh, 'id_ed25519'), /isn’t in a folder this app was given/],
      [path.join(w.movies, 'gone.txt'), /isn’t there/],
      [w.movies, /isn’t a file Offlane can use/],
    ];
    for (const [file, why] of cases) {
      const message = refused(
        await w.registry.call('tools.run', caller(), {
          toolId: 'shout',
          files: [{ path: file }],
        }),
      );
      assert.match(message, why, file);
      // Never the path itself.
      assert.ok(!message.includes(w.home), message);
    }
    assert.deepEqual(w.queue.list(), []);
  });

  test('a run naming files both ways, or a file option by path, is refused', async () => {
    const w = world();
    const given = path.join(w.movies, 'notes.txt');
    for (const params of [
      { toolId: 'shout', files: [{ path: given }, { token: 't1' }] },
      {
        toolId: 'shout',
        files: [{ path: given }],
        attachments: { subtitles: { path: given } },
      },
    ]) {
      assert.match(
        refused(await w.registry.call('tools.run', caller(), params)),
        /by path/,
      );
    }
    assert.deepEqual(w.queue.list(), []);
  });

  test('the app, or a grant without files by path, can’t name a path', async () => {
    const w = world();
    const params = {
      toolId: 'shout',
      files: [{ path: path.join(w.movies, 'notes.txt') }],
    };
    assert.match(
      refused(
        await w.registry.call('tools.run', caller({ kind: 'app' }), params),
      ),
      /by path/,
    );
    const without = caller(
      principal,
      grantableScopes.filter((scope) => scope !== 'files.granted'),
    );
    assert.match(
      refused(await w.registry.call('tools.run', without, params)),
      /by path/,
    );
    // Its scope says it may, but the grant as it stands doesn't.
    const narrowed = world({ scopes: ['tools.run', 'jobs.own'] });
    assert.match(
      refused(
        await narrowed.registry.call('tools.run', caller(), {
          toolId: 'shout',
          files: [{ path: path.join(narrowed.movies, 'notes.txt') }],
        }),
      ),
      /hasn’t been given any files/,
    );
    assert.deepEqual(w.queue.list(), []);
  });

  test('a grant that has ended runs nothing', async () => {
    const w = world(null);
    assert.match(
      refused(
        await w.registry.call('tools.run', caller(), {
          toolId: 'shout',
          files: [{ path: path.join(w.movies, 'notes.txt') }],
        }),
      ),
      /access has ended/,
    );
  });

  test('the app is never told where a result is by jobs.outputs', async () => {
    const w = world();
    const app = caller({ kind: 'app' });
    w.queue.run('shout', {
      files: [path.join(w.movies, 'notes.txt')],
      links: [],
      values: {},
    });
    const [job] = w.queue.list();
    await finished(w.queue, job.id);
    const outputs = result<object[]>(
      await w.registry.call('jobs.outputs', app, { id: job.id }),
    );
    assert.equal(outputs.length, 1);
    assert.ok(!('path' in outputs[0]));
  });
});

describe('what an AI app did is written down', () => {
  test('each run, as it went, and each cancel; never the app’s', async () => {
    const w = world();
    audited.length = 0;
    const given = path.join(w.movies, 'notes.txt');
    const outside = path.join(w.home, 'elsewhere.txt');
    await w.registry.call('tools.run', caller(), {
      toolId: 'shout',
      files: [{ path: given }],
      values: { password: 'not written down' },
    });
    await w.registry.call('tools.run', caller(), {
      toolId: 'shout',
      files: [{ path: outside }],
    });
    await w.registry.call('tools.run', caller(), {
      toolId: 'record-audio',
      files: [{ path: given }],
    });
    await w.registry.call('jobs.cancel', caller(), {
      id: '11111111-1111-4111-8111-111111111111',
    });
    await w.registry.call('tools.run', caller({ kind: 'app' }), {
      toolId: 'shout',
      files: [{ picked: given }],
    });
    assert.deepEqual(audited, [
      { method: 'tools.run', tool: 'shout', inputs: [given], outcome: 'done' },
      {
        method: 'tools.run',
        tool: 'shout',
        inputs: [outside],
        outcome: 'refused',
      },
      {
        method: 'tools.run',
        tool: 'record-audio',
        inputs: [given],
        outcome: 'refused',
      },
      { method: 'jobs.cancel', outcome: 'refused' },
    ]);
    assert.ok(!JSON.stringify(audited).includes('not written down'));
  });
});

describe('the same, through its MCP tools', () => {
  /** The MCP tools and a call's context for world `w`, as the grant. */
  const mcp = (
    w: ReturnType<typeof world>,
    tasks = false,
    quickMs?: number,
  ) => {
    const ctx = caller();
    const info = { connection: 'c1', principal, scopes: ctx.scopes };
    const call = (method: string, params?: unknown) =>
      w.registry.call(method, ctx, params);
    const tools = mcpTools({
      grantOf: () => ({ tools: ['compress-pdf'] }),
      optionsOf: (id) => w.queue.optionsOf(id),
      takes: () => 'files',
      everyMs: 5,
      ...(quickMs !== undefined && { quickMs }),
    })(info);
    const toolContext: ToolContext = {
      info,
      signal: ctx.signal,
      tasks,
      call,
      audit: () => {},
      progress: () => {},
    };
    const taskContext: TaskContext = { info, signal: ctx.signal, call };
    const named = (name: string) => {
      const tool = tools.find((one) => one.name === name);
      assert.ok(tool, name);
      return tool;
    };
    return { named, toolContext, taskContext };
  };

  const answered = (answer: ToolAnswer): ToolResult => {
    assert.ok(!('task' in answer), 'answered with a result, not a task');
    return answer;
  };

  test('offlane_run waits for a quick run and answers with what it saved; offlane_job tells the same', async () => {
    const w = world();
    const { named, toolContext } = mcp(w, true);
    const loud = {
      name: 'notes loud.txt',
      size: 10,
      path: path.join(w.downloads, 'Offlane', 'Claude', 'notes loud.txt'),
    };
    // Quick, so answered with its result, even where a task was possible.
    const started = answered(
      await named('offlane_run').call(
        { tool: 'compress-pdf', inputs: [path.join(w.movies, 'notes.txt')] },
        toolContext,
      ),
    );
    assert.equal(started.isError, undefined);
    const [report] = (
      started.structuredContent as {
        jobs: { job: string; status: string; outputs: unknown }[];
      }
    ).jobs;
    assert.equal(report.status, 'done');
    assert.deepEqual(report.outputs, [loud]);
    const followed = answered(
      await named('offlane_job').call({ job: report.job }, toolContext),
    );
    assert.deepEqual(
      (followed.structuredContent as { outputs: unknown }).outputs,
      [loud],
    );

    // A secret, through a link in its folder: refused in the core's words.
    const secret = answered(
      await named('offlane_run').call(
        { tool: 'compress-pdf', inputs: [path.join(w.movies, 'key.txt')] },
        toolContext,
      ),
    );
    assert.equal(secret.isError, true);
    assert.ok(!JSON.stringify(secret).includes('a secret'));
  });

  test('a longer offlane_run is a task where the call takes one, followed as the grant', async (t) => {
    const w = world();
    let release = () => {};
    hold = new Promise((resolve) => {
      release = resolve;
    });
    t.after(() => {
      release();
      hold = null;
    });
    const { named, toolContext, taskContext } = mcp(w, true, 30);
    const answer = await named('offlane_run').call(
      { tool: 'compress-pdf', inputs: [path.join(w.movies, 'notes.txt')] },
      toolContext,
    );
    assert.ok('task' in answer);
    assert.equal((await answer.task.poll(taskContext)).status, 'working');
    release();
    const [job] = result<ToolJob[]>(
      await w.registry.call('jobs.list', caller(), {}),
    );
    await finished(w.queue, job.id);
    const polled = await answer.task.poll(taskContext);
    assert.equal(polled.status, 'completed');
    const done = (polled as { result: ToolResult }).result;
    assert.deepEqual(
      (done.structuredContent as { jobs: { outputs: unknown }[] }).jobs[0]
        .outputs,
      [
        {
          name: 'notes loud.txt',
          size: 10,
          path: path.join(w.downloads, 'Offlane', 'Claude', 'notes loud.txt'),
        },
      ],
    );
  });

  test('a longer offlane_run answers with its job id where the call takes no task', async (t) => {
    const w = world();
    let release = () => {};
    hold = new Promise((resolve) => {
      release = resolve;
    });
    t.after(() => {
      release();
      hold = null;
    });
    const { named, toolContext } = mcp(w, false, 30);
    const answer = answered(
      await named('offlane_run').call(
        { tool: 'compress-pdf', inputs: [path.join(w.movies, 'notes.txt')] },
        toolContext,
      ),
    );
    assert.equal(answer.isError, undefined);
    const [report] = (
      answer.structuredContent as { jobs: { job: string; status: string }[] }
    ).jobs;
    assert.notEqual(report.status, 'done');
    // The job goes on, and is the person's to finish.
    release();
    assert.equal((await finished(w.queue, report.job)).status, 'done');
  });
});
