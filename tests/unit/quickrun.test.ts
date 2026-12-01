import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  type QuickHistoryDeps,
  recordQuickRun,
} from '../../main/launcher/features/quickHistory';
import {
  type QuickNote,
  type QuickQueue,
  QuickRuns,
} from '../../main/launcher/features/quickrun';
import {
  checkRunRequest,
  describeActions,
} from '../../shared/launcher/commands';
import { heldRowId } from '../../shared/launcher/held';
import { quickJobActions } from '../../shared/launcher/quickJobs';
import { QUICK_TOOLS, quickToolsFor } from '../../shared/launcher/quickTools';
import { SessionStore } from '../../main/storage/sessions';
import { pastTense } from '../../renderer/toolkit/verbs';
import type { Options, ToolJob } from '../../shared/tools';

const toolsDir = path.join(import.meta.dirname, '../../tools');

test('the list is the tools with a back end and no editor, one file each', () => {
  const found: string[] = [];
  for (const group of readdirSync(toolsDir, { withFileTypes: true })) {
    if (!group.isDirectory()) continue;
    const dir = path.join(toolsDir, group.name);
    for (const tool of readdirSync(dir)) {
      const handler = path.join(dir, tool, 'handler.ts');
      if (!existsSync(handler)) continue;
      // One that joins its files (Merge Videos) needs them chosen and put
      // in order: it opens, rather than running on what is selected.
      if (/\bcombines: true\b/.test(readFileSync(handler, 'utf8'))) continue;
      const page = readFileSync(path.join(dir, tool, 'page.tsx'), 'utf8');
      if (!/\beditor:/.test(page)) found.push(tool);
    }
  }
  assert.deepEqual(Object.keys(QUICK_TOOLS).sort(), found.sort());
});

test('offered for what they do something to', () => {
  const all = ['trim-audio', 'convert-audio', 'clean-up-audio'];
  assert.deepEqual(quickToolsFor(all, ['/a/b.wav']), [
    'convert-audio',
    'clean-up-audio',
  ]);
  assert.deepEqual(quickToolsFor(all, ['/a/b.MP3']), ['clean-up-audio']);
  assert.ok(quickToolsFor(all, ['b.mp3', 'c.wav']).includes('convert-audio'));
  assert.deepEqual(quickToolsFor(['constructor'], ['b.wav']), []);
});

const options = {
  muted: { kind: 'toggle', label: 'Muted', value: true },
} as unknown as Options;

/** The feature, over a queue whose jobs end when told to. */
function setup({ open = false, saves = true } = {}) {
  const events = new EventEmitter();
  const asked: unknown[] = [];
  const cancelled: string[] = [];
  const jobs = new Map<string, ToolJob>();
  const state = { open, changes: 0 };
  const end = (id: string, change: Partial<ToolJob>) => {
    const before = jobs.get(id);
    assert.ok(before);
    const job = { ...before, ...change };
    jobs.set(id, job);
    events.emit('job-updated', job);
  };
  const queue: QuickQueue = {
    run: (toolId, request) => {
      asked.push([toolId, request]);
      if (request.files.includes('/gone.mov')) {
        throw new Error("Can't read it.");
      }
      return request.files.map((file) => {
        const job: ToolJob = {
          id: `${jobs.size}`,
          toolId,
          input: path.basename(file),
          status: 'queued',
          progress: null,
          outputs: [],
          createdAt: 0,
        };
        jobs.set(job.id, job);
        events.emit('job-updated', job);
        return job;
      });
    },
    cancel: (id) => {
      cancelled.push(id);
      end(id, { status: 'cancelled' });
    },
    optionsOf: (toolId) => (toolId === 'mute-video' ? options : undefined),
    outputsOf: (id) =>
      saves && jobs.get(id)?.status === 'done' ? [`/out/${id}-muted.mov`] : [],
    on: (event: string, listener: (value: never) => void) =>
      events.on(event, listener as (value: unknown) => void),
  };
  const notes: QuickNote[] = [];
  const quick = new QuickRuns({
    queue,
    ready: (toolId) => toolId === 'mute-video',
    visible: () => state.open,
    changed: () => void (state.changes += 1),
    notify: (note) => notes.push(note),
  });
  return { quick, asked, notes, end, events, state, cancelled };
}

describe('running', () => {
  test('starts the tool with its defaults, and shows how it goes', () => {
    const { quick, asked, notes, end, state } = setup({ open: true });
    const id = quick.run('mute-video', ['/v/clip.mov']);
    assert.deepEqual(asked, [
      [
        'mute-video',
        { files: ['/v/clip.mov'], links: [], values: { muted: true } },
      ],
    ]);
    const shown = () => {
      const [job, ...more] = quick.list();
      assert.equal(more.length, 0);
      assert.equal(job.id, id);
      return [job.state, job.title, job.detail, job.progress];
    };
    assert.deepEqual(shown(), [
      'running',
      'Muting clip.mov',
      'Waiting for other work to finish',
      null,
    ]);
    end('0', { status: 'running' });
    assert.deepEqual(shown().slice(2), ['Starting…', null]);
    const before = state.changes;
    end('0', { status: 'running', progress: 42.4 });
    assert.deepEqual(shown().slice(2), ['42%', 42]);
    assert.equal(state.changes, before + 1);
    end('0', { status: 'done', note: 'It had no sound.' });
    assert.deepEqual(shown(), [
      'done',
      'Muted clip.mov',
      'Saved as 0-muted.mov. It had no sound.',
      null,
    ]);
    // It was there to be seen.
    assert.deepEqual(notes, []);
  });

  test('one begun before the queue answers isn’t said to be waiting', () => {
    const events = new EventEmitter();
    const job = {
      id: 'j',
      input: 'clip.mov',
      status: 'queued',
      progress: null,
    } as ToolJob;
    const quick = new QuickRuns({
      queue: {
        run: () => {
          events.emit('job-updated', { ...job, status: 'running' });
          return [job];
        },
        cancel: () => {},
        optionsOf: () => options,
        outputsOf: () => [],
        on: (event: string, listener: (value: never) => void) =>
          events.on(event, listener as (value: unknown) => void),
      },
      ready: () => true,
      visible: () => true,
      changed: () => {},
      notify: () => {},
    });
    quick.run('mute-video', ['/clip.mov']);
    assert.equal(quick.list()[0].detail, 'Starting…');
  });

  test('several files are shown as one', () => {
    const { quick, end } = setup({ open: true });
    quick.run('mute-video', ['/a.mov', '/b.mov', '/c.mov', '/d.mov']);
    end('0', { status: 'running', progress: 50 });
    const [job] = quick.list();
    assert.deepEqual(
      [job.title, job.detail, job.progress],
      ['Muting 4 files', '0 of 4 done', 13],
    );
    end('0', { status: 'done' });
    end('1', { status: 'failed', error: 'Broken.' });
    end('2', { status: 'cancelled' });
    assert.equal(quick.list()[0].detail, '3 of 4 done');
    end('3', { status: 'done' });
    const [ended] = quick.list();
    assert.deepEqual(
      [ended.state, ended.title, ended.detail, ended.made],
      ['done', 'Muted 2 files', '1 failed. b.mov: Broken.', 2],
    );
  });

  test('a failure says why', () => {
    const { quick, end } = setup({ open: true });
    quick.run('mute-video', ['/v/clip.mov']);
    end('0', { status: 'failed', error: 'No video.' });
    const [job] = quick.list();
    assert.deepEqual(
      [job.state, job.title, job.detail],
      ['failed', 'Mute failed', 'clip.mov: No video.'],
    );
  });

  test('what can’t start throws, and leaves nothing shown', () => {
    const { quick } = setup({ open: true });
    assert.throws(() => quick.run('mute-video', ['/gone.mov']), /Can't read/);
    for (const other of ['trim-video', 'compress-video', 'constructor', '']) {
      assert.ok(!quick.can(other), other);
      assert.throws(() => quick.run(other, ['/a.mov']), /own page/);
    }
    assert.deepEqual(quick.list(), []);
  });
});

describe('with the launcher closed', () => {
  test('a notification says how it ended, once', () => {
    const { quick, notes, end } = setup();
    quick.run('mute-video', ['/v/clip.mov']);
    end('0', { status: 'running', progress: 50 });
    assert.deepEqual(notes, []);
    end('0', { status: 'done' });
    end('0', { status: 'done' });
    assert.deepEqual(notes, [
      {
        title: 'Muted clip.mov',
        body: 'Saved as 0-muted.mov. Click to show it in Finder.',
        outputs: ['/out/0-muted.mov'],
      },
    ]);
  });

  test('one that failed can’t be shown in Finder', () => {
    const { quick, notes, end } = setup();
    quick.run('mute-video', ['/a.mov', '/b.mov']);
    end('0', { status: 'failed', error: 'Broken.' });
    end('1', { status: 'failed', error: 'Broken.' });
    assert.deepEqual(notes, [
      { title: 'Mute failed', body: '2 files. a.mov: Broken.', outputs: [] },
    ]);
  });

  test('its end is there when next opened, until closed again', () => {
    const { quick, end, state } = setup({ open: true });
    quick.run('mute-video', ['/a.mov']);
    state.open = false;
    quick.closed();
    end('0', { status: 'done' });
    quick.closed();
    state.open = true;
    assert.equal(quick.list()[0].state, 'done');
    state.open = false;
    quick.closed();
    assert.deepEqual(quick.list(), []);
  });

  test('one still going is there whenever it is opened', () => {
    const { quick, end, state } = setup({ open: true });
    quick.run('mute-video', ['/a.mov']);
    for (let n = 0; n < 2; n += 1) {
      assert.equal(quick.list()[0].state, 'running');
      state.open = false;
      quick.closed();
      state.open = true;
    }
    end('0', { status: 'done' });
    assert.equal(quick.list()[0].state, 'done');
  });

  test('two at once are told apart; others’ jobs aren’t told of', () => {
    const { quick, notes, end, events } = setup();
    quick.run('mute-video', ['/a.mov']);
    quick.run('mute-video', ['/b.mov']);
    events.emit('job-updated', { id: 'page', status: 'done' });
    end('1', { status: 'done' });
    assert.deepEqual(
      notes.map(({ title }) => title),
      ['Muted b.mov'],
    );
    // The newest first.
    assert.deepEqual(
      quick.list().map(({ state }) => state),
      ['done', 'running'],
    );
  });
});

describe('its buttons', () => {
  test('are those for how it stands', () => {
    const { quick, end } = setup({ open: true });
    const may = () => quickJobActions(quick.list()[0]);
    quick.run('mute-video', ['/a.mov']);
    assert.deepEqual(may(), ['background', 'cancel']);
    end('0', { status: 'done' });
    assert.deepEqual(may(), ['reveal', 'open', 'dismiss']);
    quick.run('mute-video', ['/b.mov']);
    end('1', { status: 'failed', error: 'x' });
    assert.deepEqual(may(), ['dismiss']);
    quick.run('mute-video', ['/c.mov', '/d.mov']);
    end('2', { status: 'done' });
    end('3', { status: 'done' });
    assert.deepEqual(may(), ['reveal', 'dismiss']);
  });

  test('cancel stops what is left, and it goes, with nothing said', () => {
    const { quick, notes, end, cancelled } = setup();
    const id = quick.run('mute-video', ['/a.mov', '/b.mov']);
    end('0', { status: 'running', progress: 5 });
    quick.act(id, 'cancel');
    assert.deepEqual(cancelled, ['0', '1']);
    assert.deepEqual(quick.list(), []);
    assert.deepEqual(notes, []);
  });

  test('cancelled with some done, it says what was made', () => {
    const { quick, end } = setup({ open: true });
    const id = quick.run('mute-video', ['/a.mov', '/b.mov']);
    end('0', { status: 'done' });
    quick.act(id, 'cancel');
    const [job] = quick.list();
    assert.deepEqual(
      [job.state, job.title, job.made],
      ['done', 'Muted a.mov', 1],
    );
  });

  test('in the background, it goes on; shown, it is done with', () => {
    const { quick, end } = setup({ open: true });
    const id = quick.run('mute-video', ['/a.mov']);
    assert.deepEqual(quick.act(id, 'background'), {
      action: 'background',
      files: [],
    });
    assert.equal(quick.list().length, 1);
    end('0', { status: 'done' });
    assert.deepEqual(quick.act(id, 'reveal'), {
      action: 'reveal',
      files: ['/out/0-muted.mov'],
    });
    assert.deepEqual(quick.list(), []);
  });

  test('anything else is refused', () => {
    const { quick, end } = setup({ open: true });
    const id = quick.run('mute-video', ['/a.mov']);
    for (const [one, action] of [
      [id, 'reveal'],
      [id, 'open'],
      [id, 'dismiss'],
      [id, 'rm'],
      [id, undefined],
      ['nope', 'cancel'],
      [undefined, 'cancel'],
    ]) {
      assert.throws(() => quick.act(one, action), /can’t be done now/);
    }
    end('0', { status: 'done' });
    assert.throws(() => quick.act(id, 'cancel'), /can’t be done now/);
  });

  test('a job taken off the list elsewhere goes from here', () => {
    const { quick, events, notes } = setup();
    quick.run('mute-video', ['/a.mov']);
    events.emit('job-removed', '0');
    assert.deepEqual(quick.list(), []);
    assert.deepEqual(notes, []);
  });
});

describe('asking', () => {
  const toolIds = new Set(['mute-video', 'trim-video']);
  const row = heldRowId('h1', 'mute-video');
  const known = new Set(['file:a', row, 'context:copied-link']);
  const ask = (request: object) =>
    checkRunRequest(
      { action: 'quick-run', query: '', ...request },
      toolIds,
      known,
    );

  test('for a file it names the tool, one main knows', () => {
    assert.equal(
      ask({ itemId: 'file:a', toolId: 'mute-video' })?.inTool,
      'mute-video',
    );
    for (const toolId of [undefined, 5, 'nope']) {
      assert.equal(ask({ itemId: 'file:a', toolId }), null);
    }
    assert.equal(ask({ itemId: 'file:b', toolId: 'mute-video' }), null);
  });

  test('for held files the tool is the row’s, whatever is named', () => {
    assert.equal(
      ask({ itemId: row, toolId: 'trim-video' })?.inTool,
      'mute-video',
    );
    assert.equal(ask({ itemId: 'context:copied-link' }), null);
    assert.equal(ask({ itemId: 'tool:mute-video' }), null);
  });

  test('⌘K lists them among the tools, before those to open it in', () => {
    const titles = describeActions(
      { kind: 'file', itemId: 'file:a' },
      [{ id: 'trim-video', name: 'Trim Video' }],
      ['compress-video', 'mute-video'],
    )
      .filter(({ group }) => group === 'tools')
      .map(({ title }) => title);
    assert.deepEqual(titles, [
      'Compress (defaults)',
      'Mute (defaults)',
      'Open in Trim Video',
    ]);
    assert.deepEqual(
      describeActions({ kind: 'held', itemId: row }, [], ['mute-video'])
        .filter(({ id }) => id !== 'adjust')
        .map(({ title, toolId }) => [title, toolId]),
      [
        ['Open in Tool', undefined],
        ['Mute (defaults)', 'mute-video'],
      ],
    );
  });
});

describe('in History', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'quick-history-'));
  const stores: SessionStore[] = [];
  after(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const clip = path.join(dir, 'clip.mov');
  const other = path.join(dir, 'other.mov');
  writeFileSync(clip, '12345');
  writeFileSync(other, '1');
  const job = (id: string) => ({ id }) as ToolJob;
  const run = (files: string[], ...jobs: string[]) => ({
    toolId: 'mute-video',
    files,
    jobs: jobs.map(job),
    options: {
      ...options,
      quality: { kind: 'slider', label: 'Quality', value: 80 },
    } as unknown as Options,
    values: { muted: true, quality: 80 },
  });
  const setupHistory = () => {
    const sessions = new SessionStore(path.join(dir, `${stores.length}.db`));
    stores.push(sessions);
    let changes = 0;
    const deps: QuickHistoryDeps = {
      sessions,
      preview: async () => ({
        thumbnail: 'data:image/jpeg;base64,x',
        duration: 2,
      }),
      aspectOf: () => 1.5,
      changed: () => void (changes += 1),
    };
    return { sessions, deps, changes: () => changes };
  };

  test('it is the session its page would save, with its picture', async () => {
    const { sessions, deps, changes } = setupHistory();
    await recordQuickRun(run([clip], 'j1'), deps);
    const [listed] = sessions.list();
    assert.deepEqual(
      [listed.toolId, listed.title, listed.summary],
      ['mute-video', 'clip.mov', 'Muted · Quality 80%'],
    );
    assert.deepEqual(listed.meta, {
      jobs: { j1: 'running' },
      doing: 'In progress',
      done: 'Muted video',
      thumbnail: 'data:image/jpeg;base64,x',
      duration: 2,
      aspect: 1.5,
    });
    const state = JSON.parse(sessions.get(listed.id)?.state ?? '');
    assert.equal(state.session, listed.id);
    assert.deepEqual(state.jobs, ['j1']);
    assert.deepEqual(state.values, { muted: true, quality: 80 });
    assert.equal(state.items[0].name, 'clip.mov');
    assert.equal(state.items[0].size, 5);
    // By its token: no path in what the page reads.
    assert.equal(sessions.filePath(state.items[0].token), clip);
    assert.ok(!JSON.stringify(state).includes(dir));
    assert.equal(changes(), 2);
  });

  test('a run that ends while its picture is made stays ended', async () => {
    const { sessions, deps } = setupHistory();
    const recorded = recordQuickRun(run([clip, other], 'j1', 'j2'), {
      ...deps,
      preview: async () => {
        sessions.setJobStatus('j1', 'done');
        return { thumbnail: null, duration: 3 };
      },
    });
    await recorded;
    const [listed] = sessions.list();
    assert.equal(listed.title, 'clip.mov and 1 more');
    assert.deepEqual(listed.meta.jobs, { j1: 'done', j2: 'running' });
    assert.equal(listed.meta.duration, 3);
  });

  test('one removed meanwhile doesn’t come back', async () => {
    const { sessions, deps } = setupHistory();
    await recordQuickRun(run([clip], 'j1'), {
      ...deps,
      preview: async () => {
        sessions.clear();
        return { thumbnail: null, duration: 3 };
      },
    });
    assert.deepEqual(sessions.list(), []);
  });

  test('it is in its page’s words', () => {
    for (const [id, { history }] of Object.entries(QUICK_TOOLS)) {
      const group = ['video', 'audio', 'images'].find((name) =>
        existsSync(path.join(toolsDir, name, id)),
      );
      const page = readFileSync(
        path.join(toolsDir, group ?? '', id, 'page.tsx'),
        'utf8',
      );
      const action = /action: '([^']+)'/.exec(page)?.[1] ?? '';
      assert.equal(history, pastTense(action), id);
    }
  });

  test('a run is recorded once it has started, and not if it can’t', () => {
    const recorded: string[][] = [];
    const queue: QuickQueue = {
      run: (_tool, { files }) => {
        if (files[0] === '/gone') throw new Error('gone');
        return files.map((file) => job(file));
      },
      cancel: () => {},
      optionsOf: () => options,
      outputsOf: () => [],
      on: () => undefined,
    };
    const quick = new QuickRuns({
      queue,
      ready: () => true,
      visible: () => true,
      changed: () => {},
      notify: () => {},
      record: ({ jobs }) => recorded.push(jobs.map(({ id }) => id)),
    });
    quick.run('mute-video', ['/a', '/b']);
    assert.throws(() => quick.run('mute-video', ['/gone']));
    assert.deepEqual(recorded, [['/a', '/b']]);
  });
});

describe('a run that saved nothing', () => {
  // A picture already as small as it gets ends done, with no file.
  const note = 'Already as small as it gets.';

  test('says why, not "Saved as"', () => {
    const { quick, end, notes } = setup({ open: true, saves: false });
    quick.run('mute-video', ['/v/clip.mov']);
    end('0', { status: 'done', note });
    const [shown] = quick.list();
    assert.equal(shown.state, 'done');
    assert.equal(shown.detail, note);
    assert.equal(shown.made, 0);
    assert.deepEqual(notes, []);
  });

  test('its notification has nothing to show in Finder', () => {
    const { quick, end, notes } = setup({ saves: false });
    quick.run('mute-video', ['/v/a.mov', '/v/b.mov']);
    end('0', { status: 'done', note });
    end('1', { status: 'done', note });
    assert.deepEqual(notes, [
      { title: 'Muted 2 files', body: 'Nothing needed saving.', outputs: [] },
    ]);
  });

  test('in History it is still a run', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'quick-none-'));
    const sessions = new SessionStore(path.join(dir, 'sessions.db'));
    after(() => {
      sessions.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const clip = path.join(dir, 'photo.png');
    writeFileSync(clip, 'x');
    await recordQuickRun(
      {
        toolId: 'mute-video',
        files: [clip],
        jobs: [
          { id: 'j1', status: 'done', outputs: [], note } as unknown as ToolJob,
        ],
        options,
        values: { muted: true },
      },
      {
        sessions,
        preview: async () => ({ thumbnail: null, duration: null }),
        aspectOf: () => null,
        changed: () => {},
      },
    );
    assert.equal(sessions.list().length, 1);
  });
});
