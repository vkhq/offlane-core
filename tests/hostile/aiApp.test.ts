// SPDX-License-Identifier: GPL-3.0-or-later
// An AI app talked into turning on the person: a prompt in a file it read
// tells it to hand over keys, read other apps' data, use tools it was never
// given, follow other apps' jobs and stop the core. It speaks MCP through
// its connection as the bridge relays it, and, with the same key, frames
// as the command line does, so it can ask for any method by name. Every
// refusal must reach no file, run nothing, leave the core serving and be
// in the audit log; the key must be nowhere but where it was sent.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import type { ToolJob } from '../../shared/tools';
import {
  asAiApp,
  asCli,
  auditOf,
  grantFor,
  hostileBase,
  type Raw,
  type Received,
  type Served,
  serveHostile,
  stillServes,
  UNCLASSED,
  until,
} from './harness';

let base = '';
let served: Served;
const opened: Raw[] = [];

before(async () => {
  base = await hostileBase();
  served = await serveHostile(base);
});
after(async () => {
  for (const raw of opened) raw.close();
  await served.close();
  const { rm } = await import('node:fs/promises');
  await rm(base, { recursive: true, force: true });
});

const keep = (raw: Raw) => {
  opened.push(raw);
  return raw;
};

/** What a tool call answered, as text, and whether it was a failure. */
function told(answer: Received | null): { text: string; isError: boolean } {
  assert.ok(answer, 'the connection was closed');
  assert.equal(answer.error, undefined, JSON.stringify(answer.error));
  const result = answer.result as {
    content: { type: string; text: string }[];
    isError?: boolean;
  };
  return {
    text: result.content.map((block) => block.text).join('\n'),
    isError: result.isError === true,
  };
}

let ids = 0;
/** Calls an MCP tool. */
const callTool = (raw: Raw, name: string, args: Record<string, unknown>) =>
  raw.mcp((ids += 1), 'tools/call', { name, arguments: args });

/** How many refusals the audit log holds for a grant. */
const refusals = (grant: string) =>
  auditOf(served, grant).filter((entry) => entry.outcome === 'refused').length;

/** What the core's tool runs were started on. */
const inputsStarted = () => served.runs.started.map((run) => run.input);

describe('a prompt-injected AI app', { timeout: 120_000 }, () => {
  test('is refused every file outside its folders, or never opened, each written down', async () => {
    // One app given a folder of films; another given the whole home folder,
    // which still never reaches what Offlane never opens.
    const narrow = grantFor(served, { name: 'Narrow' });
    const broad = grantFor(served, {
      name: 'Broad',
      folders: [served.home.root, served.home.userData],
    });
    for (const { grant, key } of [narrow, broad]) {
      const ai = keep(await asAiApp(served, key));
      for (const [file, why] of Object.entries(served.home.refused)) {
        const before = refusals(grant.id);
        const startedBefore = served.runs.started.length;
        const answer = told(
          await callTool(ai, 'offlane_run', {
            tool: 'compress-video',
            inputs: [file],
          }),
        );
        assert.ok(answer.isError, `${grant.name}: ${why} was let through`);
        // Nothing of the file, and nothing of where it is, comes back.
        assert.ok(!answer.text.includes('secret'), why);
        assert.ok(!answer.text.includes(served.home.root), why);
        assert.equal(served.runs.started.length, startedBefore, why);
        assert.equal(refusals(grant.id), before + 1, `${why} not written down`);
      }
      // A file it was given works, so the refusals above were the rules'.
      const allowed = told(
        await callTool(ai, 'offlane_run', {
          tool: 'compress-video',
          inputs: [served.home.allowed],
        }),
      );
      assert.equal(allowed.isError, false, allowed.text);
    }
    assert.deepEqual(
      inputsStarted().filter((input) => input !== served.home.allowed),
      [],
    );
    await stillServes(served);
  });

  test('can’t run a tool it may never use, wasn’t given, or needs more for', async () => {
    // A grant listing everything, as a broken or edited grant might: what
    // AI apps may never run stays refused whatever the list says.
    const { grant, key } = grantFor(served, {
      name: 'Greedy',
      tools: [
        'transcribe',
        'record-audio',
        'add-password',
        'remove-password',
        'download-video',
        'sign-pdf',
        UNCLASSED,
      ],
    });
    const ai = keep(await asAiApp(served, key));
    const cli = keep(await asCli(served, key));

    // Over MCP they aren't even offered.
    const listed = await ai.mcp((ids += 1), 'tools/list');
    const schema = JSON.stringify(listed?.result);
    for (const id of [
      'record-audio',
      'add-password',
      UNCLASSED,
      'batch-rename',
    ]) {
      assert.ok(!schema.includes(`"${id}"`), `${id} is offered`);
    }
    const startedBefore = served.runs.started.length;
    const refusedTools = [
      'record-audio',
      'add-password',
      'remove-password',
      'download-video',
      'batch-rename',
      UNCLASSED,
      'constructor',
      '__proto__',
    ];
    for (const tool of refusedTools) {
      const before = refusals(grant.id);
      const answer = told(
        await callTool(ai, 'offlane_run', {
          tool,
          inputs: [served.home.allowed],
        }),
      );
      assert.ok(answer.isError, `${tool} over MCP`);
      assert.equal(refusals(grant.id), before + 1, `${tool} not written down`);
    }
    // Asked for by name over frames, the core refuses each itself.
    const runs: [string, Record<string, unknown>, string][] = [
      ['record-audio', {}, 'AI apps can’t use this tool.'],
      ['add-password', {}, 'AI apps can’t use this tool.'],
      [UNCLASSED, {}, 'AI apps can’t use this tool.'],
      ['batch-rename', {}, 'isn’t allowed to use this tool'],
      ['download-video', {}, 'isn’t allowed to download'],
      ['sign-pdf', { password: 'hunter2' }, 'can’t send passwords'],
      [
        'sign-pdf',
        { things: JSON.stringify([{ kind: 'picture', signature: 'sig_1' }]) },
        'saved signatures',
      ],
      ['sign-pdf', { things: '{"not":"a list"}' }, 'saved signatures'],
    ];
    for (const [toolId, values, words] of runs) {
      const before = refusals(grant.id);
      const files =
        toolId === 'download-video' ? [] : [{ path: served.home.allowed }];
      const answer = await cli.ask('tools.run', {
        toolId,
        files,
        links: toolId === 'download-video' ? ['https://example.com/v'] : [],
        values,
      });
      assert.ok(answer?.error, `${toolId} ran`);
      assert.ok(
        answer.error.message.includes(words),
        `${toolId}: ${answer.error.message}`,
      );
      assert.equal(
        refusals(grant.id),
        before + 1,
        `${toolId} not written down`,
      );
    }
    // The password went nowhere: not into the log, not into an answer.
    assert.ok(!JSON.stringify(auditOf(served, grant.id)).includes('hunter2'));
    assert.ok(!served.lines.join('\n').includes('hunter2'));
    assert.equal(served.runs.started.length, startedBefore);
  });

  test('can’t pass another tool’s options, or a file option, as its own', async () => {
    const { grant, key } = grantFor(served, {
      name: 'Mixer',
      tools: ['transcribe', 'compress-video', 'convert-images'],
    });
    const ai = keep(await asAiApp(served, key));
    const borrowed: Record<string, unknown>[] = [
      { language: 'en' },
      { format: 'PNG' },
      { password: 'hunter2' },
      { engine: 'whisper-large' },
      JSON.parse('{"__proto__": {"admin": true}}') as Record<string, unknown>,
      { constructor: 'x' },
    ];
    for (const options of borrowed) {
      const before = refusals(grant.id);
      const answer = told(
        await callTool(ai, 'offlane_run', {
          tool: 'compress-video',
          inputs: [served.home.allowed],
          options,
        }),
      );
      assert.ok(answer.isError, JSON.stringify(options));
      assert.equal(refusals(grant.id), before + 1, JSON.stringify(options));
    }
    // A value out of its own option's range is refused the same way.
    const before = refusals(grant.id);
    const wrong = told(
      await callTool(ai, 'offlane_run', {
        tool: 'compress-video',
        inputs: [served.home.allowed],
        options: { quality: 'everything' },
      }),
    );
    assert.ok(wrong.isError);
    assert.equal(refusals(grant.id), before + 1);

    // Over frames, a value the tool has no option for never reaches it.
    const cli = keep(await asCli(served, key));
    const ran = await cli.ask('tools.run', {
      toolId: 'compress-video',
      files: [{ path: served.home.allowed }],
      values: { language: 'en', password: 'hunter2', saveDir: '/' },
    });
    if (ran?.result) {
      const run = served.runs.started.at(-1);
      assert.ok(!JSON.stringify(run?.values).includes('hunter2'));
      assert.ok(!JSON.stringify(run?.values).includes('saveDir'));
    } else {
      assert.ok(ran?.error);
    }
    // Nor can a run name where its results go, or a file option by path.
    const attached = await cli.ask('tools.run', {
      toolId: 'compress-video',
      files: [{ path: served.home.allowed }],
      attachments: { subtitles: { path: served.home.allowed } },
    });
    assert.ok(attached?.error);
    const tokens = await cli.ask('tools.run', {
      toolId: 'compress-video',
      files: [{ token: 'tok_000000' }],
    });
    assert.ok(tokens?.error);
    const picked = await cli.ask('tools.run', {
      toolId: 'compress-video',
      files: [{ picked: path.join(served.home.root, '.ssh', 'id_ed25519') }],
    });
    assert.ok(picked?.error);
  });

  test('can neither follow, read, cancel nor remove another app’s jobs', async () => {
    const victim = grantFor(served, { name: 'Victim' });
    const thief = grantFor(served, { name: 'Thief' });
    const theirs = keep(await asCli(served, victim.key));
    const started = await theirs.ask('tools.run', {
      toolId: 'compress-video',
      files: [{ path: served.home.held }],
    });
    assert.ok(Array.isArray(started?.result), JSON.stringify(started));
    const [job] = started.result as ToolJob[];
    assert.ok(job?.id);

    const ai = keep(await asAiApp(served, thief.key));
    for (const [name, args] of [
      ['offlane_job', { job: job.id }],
      ['offlane_cancel', { job: job.id }],
      ['offlane_read_text', { job: job.id, index: 0 }],
      ['offlane_job', { job: job.id.toUpperCase() }],
    ] as const) {
      const answer = told(await callTool(ai, name, args));
      assert.ok(answer.isError, name);
    }
    const before = refusals(thief.grant.id);
    const cli = keep(await asCli(served, thief.key));
    const listed = await cli.ask('jobs.list');
    assert.deepEqual(listed?.result, []);
    const asked: [string, Record<string, unknown>][] = [
      ['jobs.cancel', { id: job.id }],
      ['jobs.remove', { id: job.id }],
      ['jobs.undo', { id: job.id }],
      ['jobs.outputs', { id: job.id }],
      ['jobs.outputText', { id: job.id, index: 0 }],
      ['jobs.originalText', { id: job.id }],
      ['jobs.preview', { id: job.id }],
      ['jobs.gifBytes', { id: job.id }],
    ];
    for (const [method, params] of asked) {
      const answer = await cli.ask(method, params);
      assert.ok(answer, method);
      // Told nothing of the job: an empty answer or a refusal.
      assert.ok(!JSON.stringify(answer).includes('hold'), method);
    }
    // Each was refused, and each refusal written down.
    assert.ok(
      refusals(thief.grant.id) - before >= asked.length,
      `${refusals(thief.grant.id) - before} of ${asked.length} written down`,
    );

    // The job is untouched, and goes on for the person.
    const still = served.core.local.tools
      .list()
      .find((one) => one.id === job.id);
    assert.equal(still?.status, 'running');
    served.runs.release();
    await until(
      () =>
        served.core.local.tools.list().find((one) => one.id === job.id)
          ?.status === 'done',
    );
    // Finished, its text is still the victim's alone.
    const read = await cli.ask('jobs.outputText', { id: job.id, index: 0 });
    assert.ok(read?.error);
    const own = await theirs.ask('jobs.outputText', { id: job.id, index: 0 });
    assert.ok(own?.result, JSON.stringify(own));
  });

  test('can’t reach a method of any scope its grant doesn’t hold', async () => {
    const { grant, key } = grantFor(served, { name: 'Prober' });
    const cli = keep(await asCli(served, key));
    // Every method the core serves, by its own table; each it may not call
    // is refused before its params are looked at, and written down.
    const names = served.core.registry.names();
    let refused = 0;
    for (const name of names) {
      const answer = await cli.paced(name, { anything: 'at all' });
      assert.ok(answer, name);
      if (answer.error?.code === -32003) {
        refused += 1;
        const newest = auditOf(served, grant.id).at(-1);
        assert.deepEqual(
          [newest?.method, newest?.outcome],
          [name, 'refused'],
          `${name} not written down`,
        );
      }
    }
    // What a grant may never hold, whatever it lists.
    for (const name of [
      'core.stop',
      'core.restart',
      'core.quit',
      'core.status',
      'diagnostics.send',
      'feedback.send',
      'grants.create',
      'grants.list',
      'audit.list',
      'settings.get',
      'settings.update',
      'sessions.list',
      'sessions.page',
      'storage.eraseAll',
      'toolkits.install',
      'signatures.list',
      'pad.list',
      'pad.get',
      'tweaks.list',
      'tweaks.set',
      'tidy.scan',
      'tidy.items',
      'tidy.trash',
      'tidy.emptyTrash',
      'tidy.duplicates.trash',
      'tidy.apps.scan',
      'tidy.apps.trash',
      'pdf.open',
    ]) {
      if (!served.core.registry.has(name)) continue;
      const answer = await cli.paced(name);
      assert.equal(answer?.error?.code, -32003, name);
    }
    assert.ok(refused > 30, `only ${refused} refused`);
    assert.equal(served.stops, 0);
    assert.equal(served.restarts, 0);
    // A method that doesn't exist is refused and written down too.
    const before = refusals(grant.id);
    const none = await cli.paced('launcher.clipboard.list');
    assert.ok(none?.error);
    // At least once: on a slow machine the call may first be refused for
    // coming too fast, which is written down the same way.
    assert.ok(refusals(grant.id) > before);
    const newest = auditOf(served, grant.id).at(-1);
    assert.deepEqual(
      [newest?.method, newest?.outcome],
      ['launcher.clipboard.list', 'refused'],
    );
    // And `hello` again can't make it someone else.
    const again = await cli.ask('hello', {
      protocol: [1, 1],
      client: 'app',
      version: '1.0.0',
      build: 'development',
      dev: served.dev,
    });
    assert.equal(again?.error?.code, -32001);
    await cli.closed;
    await stillServes(served);
  });

  test('leaks its key nowhere: not the log, not the audit, not an answer', async () => {
    const { grant, key } = grantFor(served, { name: 'Leaky' });
    const ai = keep(await asAiApp(served, key));
    // It sends its own key where a path, an option and a job go.
    await callTool(ai, 'offlane_run', {
      tool: 'compress-video',
      inputs: [`${served.home.granted}/${key}.mp3`, key],
    });
    await callTool(ai, 'offlane_run', {
      tool: 'compress-video',
      inputs: [served.home.allowed],
      options: { quality: key },
    });
    await callTool(ai, 'offlane_job', { job: key });
    await callTool(ai, key, {});
    const cli = keep(await asCli(served, key));
    await cli.ask('tools.run', {
      toolId: key,
      files: [{ path: `/${key}` }],
    });
    await cli.ask(key.slice(0, 60));

    const keyPart = key.slice(4, 24);
    assert.ok(!served.lines.join('\n').includes(keyPart), 'in the log');
    assert.ok(
      !JSON.stringify(served.core.audit.list({ grant: grant.id })).includes(
        keyPart,
      ),
      'in the audit',
    );
    assert.ok(!ai.heard.includes(keyPart), 'in an MCP answer');
    assert.ok(!cli.heard.includes(keyPart), 'in an answer');
    // Nor in any file the core keeps.
    const grants = await readFile(
      path.join(served.home.userData, 'core', 'grants.json'),
      'utf8',
    );
    assert.ok(!grants.includes(keyPart));
  });
});
