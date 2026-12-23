import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  type QuickHistoryDeps,
  recordQuickRun,
} from '../../src/launcher/features/quickHistory';
import {
  type QuickNote,
  type QuickQueue,
  QuickRuns,
} from '../../src/launcher/features/quickrun';
import {
  checkRunRequest,
  describeActions,
} from '../../shared/launcher/commands';
import {
  FINISHED_LABELS,
  freshRunSelected,
  runItemId,
} from '../../shared/launcher/finished';
import { heldRowId } from '../../shared/launcher/held';
import {
  jobAnnouncement,
  namesSaid,
  nameInTitle,
  quickJobActions,
  quickJobTitles,
  sizesSaid,
  TITLE_NAME_MAX,
} from '../../shared/launcher/quickJobs';
import { namedFacts, quickActions } from '../../shared/launcher/heldRows';
import type { Launch } from '../../shared/launcher/launch';
import {
  ALREADY_SMALL,
  ALREADY_SMALL_ALL,
  saidOfSeveral,
} from '../../shared/pdf/compress';
import { NOTHING_SAVED, SessionStore } from '../../src/storage/sessions';
import {
  CLEARED_NOTE,
  SPLIT_NOTE,
  UNWRITABLE_NOTE,
} from '../../src/tools/outputFolder';
import { pastTense } from '../../shared/verbs';
import { type Options, TAKES_MINUTES, type ToolJob } from '../../shared/tools';
import { loadTools } from './toolLaunches';

/** Mute, as the tests run it: it runs as it is. */
const mute: Launch = {
  kind: 'instant',
  action: 'Mute',
  words: { doing: 'Muting', done: 'Muted' },
};
const launchOf = (toolId: string) =>
  toolId === 'mute-video' ? mute : undefined;

const tools = loadTools();
const launches = new Map(
  tools.flatMap(({ id, launch }) => (launch ? [[id, launch] as const] : [])),
);

test('⌘K runs on a file what runs on several at once, as it is or its first choice', () => {
  const ready = tools
    .filter(({ hasHandler }) => hasHandler)
    .map(({ id, name, oneFile }) => ({
      id,
      name,
      accepts: [],
      ...(oneFile && { oneFile }),
    }));
  const of = (name: string, kind: 'audio' | 'video' | 'image') =>
    quickActions(
      ready.filter(({ id }) =>
        tools.find((tool) => tool.id === id)?.accepts.includes(kind),
      ),
      (id) => launches.get(id),
      [namedFacts(name, kind)],
    ).map(({ title, choice }) => `${title}${choice ? ` (${choice})` : ''}`);
  assert.deepEqual(of('b.wav', 'audio'), [
    'Clean Up Audio',
    'Convert to MP3 (mp3)',
    'Transcribe as Plain Text (plain-text)',
  ]);
  assert.deepEqual(of('b.MP3', 'audio'), [
    'Clean Up Audio',
    'Convert to M4A (m4a)',
    'Transcribe as Plain Text (plain-text)',
  ]);
  assert.deepEqual(of('c.mov', 'video'), [
    'Transcribe as Plain Text (plain-text)',
    'Compress Video',
    'Convert to MP4 (mp4)',
    'Mute Video',
  ]);
  assert.deepEqual(of('d.png', 'image'), [
    'Add Backdrop',
    'Compress Images',
    'Convert to JPEG (jpeg)',
    'Remove Background',
    'Remove Metadata',
    'Resize to 1920 px (1920-px)',
    'Rotate 90° Right (90-right)',
    'Extract Text',
  ]);
});

const options = {
  muted: { kind: 'toggle', label: 'Muted', value: true },
} as unknown as Options;

/** The feature, over a queue whose jobs end when told to. */
function setup({
  open = false,
  saves = true,
  launch = mute,
  tool,
}: {
  open?: boolean;
  saves?: boolean;
  launch?: Launch;
  /** The tool's title, as the catalog gives it. */
  tool?: string;
} = {}) {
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
  const notes: Omit<QuickNote, 'ms'>[] = [];
  const quick = new QuickRuns({
    queue,
    ready: (toolId) => toolId === 'mute-video',
    launchOf: (toolId) => (toolId === 'mute-video' ? launch : undefined),
    visible: () => state.open,
    changed: () => void (state.changes += 1),
    notify: ({ title, body, outputs }) => notes.push({ title, body, outputs }),
    ...(tool && { titleOf: () => tool }),
  });
  return { quick, asked, notes, end, events, state, cancelled };
}

describe('running', () => {
  test('starts the tool with its defaults, and shows how it goes', () => {
    const { quick, asked, notes, end, state } = setup({ open: true });
    const id = quick.start({ toolId: 'mute-video', paths: ['/v/clip.mov'] });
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

  test('one said to take a few minutes says so under how far it is, until it ends', () => {
    const { quick, end } = setup({ open: true });
    quick.start({ toolId: 'mute-video', paths: ['/v/clip.mov'] });
    end('0', { status: 'running', progress: 10 });
    assert.equal(quick.list()[0].detail, '10%');
    end('0', { status: 'running', progress: 10, slow: true });
    assert.equal(quick.list()[0].detail, `10%\n${TAKES_MINUTES}`);
    // The queue lets it go as the job ends; the card's line goes too.
    end('0', { status: 'done', slow: undefined });
    assert.equal(quick.list()[0].detail, 'Saved as 0-muted.mov.');
  });

  test('what it is doing while its progress can’t move is said in place of how long it takes', () => {
    const { quick, end } = setup({ open: true });
    quick.start({ toolId: 'mute-video', paths: ['/v/clip.mov'] });
    const ready =
      'Getting text recognition ready… This takes longer the first time.';
    end('0', { status: 'running', progress: 55, slow: true, step: ready });
    assert.equal(quick.list()[0].detail, `55%\n${ready}`);
    // The step passed: how long it can take is said again.
    end('0', { status: 'running', progress: 60, slow: true, step: undefined });
    assert.equal(quick.list()[0].detail, `60%\n${TAKES_MINUTES}`);
  });

  test('of several, the line is there while one that is slow still runs', () => {
    const { quick, end } = setup({ open: true });
    quick.start({ toolId: 'mute-video', paths: ['/a.mov', '/b.mov'] });
    end('0', { status: 'running', progress: 50, slow: true });
    assert.equal(quick.list()[0].detail, `0 of 2 done\n${TAKES_MINUTES}`);
    end('0', { status: 'done', slow: undefined });
    end('1', { status: 'running', progress: 10 });
    assert.equal(quick.list()[0].detail, '1 of 2 done');
  });

  test('where it was saved and why is one sentence, said first', () => {
    for (const [note, why] of [
      [CLEARED_NOTE, 'so it isn’t deleted with the original.'],
      [SPLIT_NOTE, 'as its files are in different folders.'],
      [UNWRITABLE_NOTE, 'as Offlane can’t save beside the original.'],
    ]) {
      const { quick, end } = setup({ open: true });
      quick.start({ toolId: 'mute-video', paths: ['/v/clip.mov'] });
      end('0', { status: 'done', note: `${note} It had no sound.` });
      const [job] = quick.list();
      assert.equal(
        job.detail,
        `Saved as 0-muted.mov in the Download Folder, ${why} It had no sound.`,
      );
    }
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
      launchOf,
      visible: () => true,
      changed: () => {},
      notify: () => {},
    });
    quick.start({ toolId: 'mute-video', paths: ['/clip.mov'] });
    assert.equal(quick.list()[0].detail, 'Starting…');
  });

  test('several files are shown as one', () => {
    const { quick, end } = setup({ open: true });
    quick.start({
      toolId: 'mute-video',
      paths: ['/a.mov', '/b.mov', '/c.mov', '/d.mov'],
    });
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
      [
        'done',
        'Muted a.mov and d.mov, 1 failed',
        '1 failed. b.mov: Broken.',
        2,
      ],
    );
  });

  test('a failure says why', () => {
    const { quick, end } = setup({ open: true });
    quick.start({ toolId: 'mute-video', paths: ['/v/clip.mov'] });
    end('0', { status: 'failed', error: 'No video.' });
    const [job] = quick.list();
    assert.deepEqual(
      [job.state, job.title, job.detail],
      ['failed', 'Mute failed', 'clip.mov: No video.'],
    );
  });

  test('a failure that names its file says the name once', () => {
    const { quick, end } = setup({ open: true });
    quick.start({ toolId: 'mute-video', paths: ['/v/scan.png'] });
    end('0', { status: 'failed', error: 'No text was found in scan.png.' });
    assert.equal(quick.list()[0].detail, 'No text was found in scan.png.');
    // Named at the start of its words too.
    const start = setup({ open: true });
    start.quick.start({ toolId: 'mute-video', paths: ['/v/scan.png'] });
    start.end('0', {
      status: 'failed',
      error: 'scan.png can’t be read as a picture.',
    });
    assert.equal(
      start.quick.list()[0].detail,
      'scan.png can’t be read as a picture.',
    );
    // Only the whole name names it: one inside another doesn't.
    const inside = setup({ open: true });
    inside.quick.start({ toolId: 'mute-video', paths: ['/v/a.png'] });
    inside.end('0', { status: 'failed', error: 'No text in data.png.' });
    assert.equal(inside.quick.list()[0].detail, 'a.png: No text in data.png.');
    // Among several, the first failure is said the same way.
    const several = setup({ open: true });
    several.quick.start({
      toolId: 'mute-video',
      paths: ['/v/a.png', '/v/b.png'],
    });
    several.end('0', {
      status: 'failed',
      error: 'No text was found in a.png.',
    });
    several.end('1', { status: 'done' });
    assert.equal(
      several.quick.list()[0].detail,
      '1 failed. No text was found in a.png.',
    );
  });

  test('is told it worked once it has ended, if anything of it did', () => {
    const { quick, end } = setup({ open: true });
    let worked = 0;
    quick.start(
      { toolId: 'mute-video', paths: ['/a.mov', '/b.mov'] },
      { worked: () => void (worked += 1) },
    );
    end('0', { status: 'failed', error: 'No video.' });
    assert.equal(worked, 0);
    end('1', { status: 'done' });
    assert.equal(worked, 1);
    // Told again of a job it has, nothing more is said.
    end('1', { status: 'done' });
    assert.equal(worked, 1);
  });

  test('a run refused, failed or cancelled throughout never worked', () => {
    const { quick, end } = setup({ open: true });
    let worked = 0;
    const told = { worked: () => void (worked += 1) };
    quick.start({ toolId: 'mute-video', paths: ['/scan.mov'] }, told);
    end('0', { status: 'failed', error: 'It is a scan.' });
    const id = quick.start({ toolId: 'mute-video', paths: ['/b.mov'] }, told);
    quick.act(id, 'cancel');
    assert.equal(worked, 0);
    // Nor what can't start.
    assert.throws(() =>
      quick.start({ toolId: 'mute-video', paths: ['/gone.mov'] }, told),
    );
    assert.equal(worked, 0);
  });

  test('tried again, is told it worked once the new run has', () => {
    const { quick, end } = setup({ open: true });
    let worked = 0;
    const id = quick.start(
      { toolId: 'mute-video', paths: ['/a.mov'] },
      { worked: () => void (worked += 1) },
    );
    end('0', { status: 'failed', error: 'Busy.' });
    assert.equal(worked, 0);
    quick.retry(id);
    end('1', { status: 'done' });
    assert.equal(worked, 1);
  });

  test('tried again after some of it worked, is told only the once', () => {
    const { quick, end } = setup({ open: true });
    let worked = 0;
    const id = quick.start(
      { toolId: 'mute-video', paths: ['/a.mov', '/b.mov'] },
      { worked: () => void (worked += 1) },
    );
    end('0', { status: 'done' });
    end('1', { status: 'failed', error: 'Busy.' });
    assert.equal(worked, 1);
    quick.retry(id);
    end('2', { status: 'done' });
    assert.equal(worked, 1);
  });

  test('its own mistake in being told changes nothing of the run', () => {
    const { quick, end } = setup({ open: true });
    const quiet = console.error;
    console.error = () => {};
    try {
      quick.start(
        { toolId: 'mute-video', paths: ['/a.mov'] },
        {
          worked: () => {
            throw new Error('No store');
          },
        },
      );
      end('0', { status: 'done' });
    } finally {
      console.error = quiet;
    }
    assert.equal(quick.list()[0]?.state, 'done');
  });

  test('what can’t start throws, and leaves nothing shown', () => {
    const { quick } = setup({ open: true });
    assert.throws(
      () => quick.start({ toolId: 'mute-video', paths: ['/gone.mov'] }),
      /Can't read/,
    );
    for (const other of ['trim-video', 'compress-video', 'constructor', '']) {
      assert.ok(!quick.can(other), other);
      assert.throws(
        () => quick.start({ toolId: other, paths: ['/a.mov'] }),
        /own page/,
      );
    }
    assert.deepEqual(quick.list(), []);
  });
});

describe('with the launcher closed', () => {
  test('a notification says how it ended, once', () => {
    const { quick, notes, end } = setup();
    quick.start({ toolId: 'mute-video', paths: ['/v/clip.mov'] });
    end('0', { status: 'running', progress: 50 });
    assert.deepEqual(notes, []);
    end('0', { status: 'done' });
    end('0', { status: 'done' });
    assert.deepEqual(notes, [
      {
        title: 'Muted clip.mov',
        body: 'Saved as 0-muted.mov.',
        outputs: ['/out/0-muted.mov'],
      },
    ]);
  });

  test('one that failed can’t be shown in Finder', () => {
    const { quick, notes, end } = setup();
    quick.start({ toolId: 'mute-video', paths: ['/a.mov', '/b.mov'] });
    end('0', { status: 'failed', error: 'Broken.' });
    end('1', { status: 'failed', error: 'Broken.' });
    assert.deepEqual(notes, [
      { title: 'Mute failed', body: '2 files. a.mov: Broken.', outputs: [] },
    ]);
  });

  test('its end is there when next opened, until closed again', () => {
    const { quick, end, state } = setup({ open: true });
    quick.start({ toolId: 'mute-video', paths: ['/a.mov'] });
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
    quick.start({ toolId: 'mute-video', paths: ['/a.mov'] });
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
    quick.start({ toolId: 'mute-video', paths: ['/a.mov'] });
    quick.start({ toolId: 'mute-video', paths: ['/b.mov'] });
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

describe('the row selected as the panel next shows', () => {
  /** The panel shows: what it is handed first, its cards then its rows. */
  const show = (quick: QuickRuns, state: { open: boolean }) => {
    state.open = true;
    quick.list();
    return freshRunSelected(quick.finished());
  };
  const hide = (quick: QuickRuns, state: { open: boolean }) => {
    state.open = false;
    quick.closed();
  };

  test('the newest run that ended since it last showed, once', () => {
    const { quick, end, state } = setup({ open: true });
    const first = quick.start({ toolId: 'mute-video', paths: ['/a.mov'] });
    end('0', { status: 'done' });
    // Ended with the panel open: its card said so.
    assert.equal(show(quick, state), null);
    hide(quick, state);
    // Shown again: the run's row is first, and selected.
    assert.equal(show(quick, state), runItemId(first));
    hide(quick, state);
    // And again with nothing new: as it always was.
    assert.equal(show(quick, state), null);
    assert.equal(quick.finished()[0]?.id, runItemId(first));
    hide(quick, state);
    // A newer run ends while the panel shows: next time its row takes the
    // selection, not the older one's.
    show(quick, state);
    const second = quick.start({ toolId: 'mute-video', paths: ['/b.mov'] });
    end('1', { status: 'done' });
    quick.list();
    hide(quick, state);
    assert.equal(show(quick, state), runItemId(second));
    assert.deepEqual(
      quick.finished().map(({ id }) => id),
      [runItemId(second), runItemId(first)],
    );
  });

  test('one that ended while it was hidden: its card first, then its row', () => {
    const { quick, end, state } = setup({ open: true });
    const id = quick.start({ toolId: 'mute-video', paths: ['/a.mov'] });
    hide(quick, state);
    end('0', { status: 'done' });
    assert.equal(show(quick, state), null);
    assert.equal(quick.list()[0].state, 'done');
    hide(quick, state);
    assert.equal(show(quick, state), runItemId(id));
  });

  test('no run ended: as it always was', () => {
    const { quick, state } = setup();
    assert.equal(show(quick, state), null);
    quick.start({ toolId: 'mute-video', paths: ['/a.mov'] });
    hide(quick, state);
    // Still going: a card, not a row.
    assert.equal(show(quick, state), null);
  });
});

describe('its buttons', () => {
  test('are those for how it stands', () => {
    const { quick, end } = setup({ open: true });
    const may = () => quickJobActions(quick.list()[0]);
    quick.start({ toolId: 'mute-video', paths: ['/a.mov'] });
    assert.deepEqual(may(), ['background', 'cancel']);
    end('0', { status: 'done' });
    assert.deepEqual(may(), ['reveal', 'open', 'dismiss']);
    quick.start({ toolId: 'mute-video', paths: ['/b.mov'] });
    end('1', { status: 'failed', error: 'x' });
    // Failed: tried again, opened to change its settings, or put away.
    assert.deepEqual(may(), ['retry', 'settings', 'dismiss']);
    quick.start({ toolId: 'mute-video', paths: ['/c.mov', '/d.mov'] });
    end('2', { status: 'done' });
    end('3', { status: 'done' });
    assert.deepEqual(may(), ['reveal', 'dismiss']);
  });

  test('its run is opened in Offlane, as the app’s own run card says', () => {
    assert.equal(quickJobTitles.session, 'Open in Offlane');
  });

  test('cancel stops what is left, and it goes, with nothing said', () => {
    // Asked of its card, which only a panel that shows has.
    const { quick, notes, end, cancelled } = setup({ open: true });
    const id = quick.start({
      toolId: 'mute-video',
      paths: ['/a.mov', '/b.mov'],
    });
    end('0', { status: 'running', progress: 5 });
    quick.act(id, 'cancel');
    assert.deepEqual(cancelled, ['0', '1']);
    assert.deepEqual(quick.list(), []);
    assert.deepEqual(notes, []);
  });

  test('cancelled with some done, it says what was made', () => {
    const { quick, end } = setup({ open: true });
    const id = quick.start({
      toolId: 'mute-video',
      paths: ['/a.mov', '/b.mov'],
    });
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
    const id = quick.start({ toolId: 'mute-video', paths: ['/a.mov'] });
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
    const id = quick.start({ toolId: 'mute-video', paths: ['/a.mov'] });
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
    quick.start({ toolId: 'mute-video', paths: ['/a.mov'] });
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
    // And a choice, by a well-formed id; main checks it is one it offered.
    assert.equal(
      ask({ itemId: 'file:a', toolId: 'mute-video', choice: 'mp3' })?.inChoice,
      'mp3',
    );
    for (const choice of ['MP3', '../x', 5, '', 'a'.repeat(40)]) {
      assert.equal(
        ask({ itemId: 'file:a', toolId: 'mute-video', choice }),
        null,
        String(choice),
      );
    }
    for (const toolId of [undefined, 5, 'nope']) {
      assert.equal(ask({ itemId: 'file:a', toolId }), null);
    }
    assert.equal(ask({ itemId: 'file:b', toolId: 'mute-video' }), null);
  });

  test('held files are run by their row, never asked of it', () => {
    assert.equal(ask({ itemId: row, toolId: 'trim-video' }), null);
    assert.equal(ask({ itemId: row, toolId: 'mute-video' }), null);
    assert.equal(ask({ itemId: 'context:copied-link' }), null);
    assert.equal(ask({ itemId: 'tool:mute-video' }), null);
  });

  test('⌘K lists them among the tools, before those to open it in', () => {
    const titles = describeActions(
      { kind: 'file', itemId: 'file:a' },
      [{ id: 'trim-video', name: 'Trim Video' }],
      [
        { toolId: 'compress-video', title: 'Compress Video' },
        { toolId: 'mute-video', title: 'Mute Video' },
      ],
    )
      .filter(({ group }) => group === 'tools')
      .map(({ title }) => title);
    assert.deepEqual(titles, [
      'Compress Video',
      'Mute Video',
      'Open in Trim Video',
    ]);
    assert.deepEqual(
      describeActions(
        { kind: 'held', itemId: row },
        [],
        [{ toolId: 'mute-video', title: 'Mute Video' }],
      )
        .filter(({ id }) => id === 'do' || id === 'quick-run')
        .map(({ title, toolId }) => [title, toolId]),
      [
        ['Open in Tool', undefined],
        ['Mute Video', 'mute-video'],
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
    done: 'Muted video',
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

  test('several files open as their page would have them', async () => {
    const { sessions, deps } = setupHistory();
    const files = ['a', 'b', 'c', 'd', 'e'].map((name) => {
      const file = path.join(dir, `${name}.mov`);
      writeFileSync(file, name);
      return file;
    });
    await recordQuickRun(
      {
        toolId: 'convert-video',
        files,
        jobs: files.map(
          (_, at) =>
            ({ id: `j${at}`, status: at === 0 ? 'done' : 'queued' }) as ToolJob,
        ),
        options: {
          format: {
            kind: 'select',
            label: 'Format',
            options: ['MP4', 'MOV'],
            value: 'MP4',
          },
        } as unknown as Options,
        values: { format: 'MOV' },
        done: 'Converted',
      },
      deps,
    );
    const [listed] = sessions.list();
    assert.equal(listed.title, 'a.mov and 4 more');
    assert.equal(listed.summary, 'MOV');
    assert.equal(listed.meta.done, 'Converted');
    // One that ended before it was saved is saved as ended.
    assert.deepEqual(listed.meta.jobs, {
      j0: 'done',
      j1: 'running',
      j2: 'running',
      j3: 'running',
      j4: 'running',
    });
    const state = JSON.parse(sessions.get(listed.id)?.state ?? '');
    // The keys its page keeps with its tab, and nothing else.
    assert.deepEqual(Object.keys(state).sort(), [
      'attachments',
      'items',
      'jobs',
      'link',
      'notice',
      'session',
      'steps',
      'values',
    ]);
    assert.deepEqual(state.values, { format: 'MOV' });
    assert.deepEqual(state.jobs, ['j0', 'j1', 'j2', 'j3', 'j4']);
    // Each file by the token a page would have for it, in order.
    assert.deepEqual(
      state.items.map(({ token }: { token: string }) =>
        sessions.filePath(token),
      ),
      files,
    );
    assert.deepEqual(
      state.items.map(({ token }: { token: string }) => token),
      files.map(
        (file) => sessions.addFile(file, { name: '', size: 0, type: '' }).token,
      ),
    );
    assert.ok(!JSON.stringify(state).includes(dir));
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

  test('its action word has a past tense of its own', () => {
    for (const { id, launch } of tools) {
      if (!launch || (launch.kind !== 'instant' && launch.kind !== 'choice')) {
        continue;
      }
      assert.notEqual(pastTense(launch.action), 'Done', id);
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
      launchOf,
      visible: () => true,
      changed: () => {},
      notify: () => {},
      record: ({ jobs, done }) => {
        recorded.push(jobs.map(({ id }) => id));
        assert.equal(done, 'Muted');
      },
    });
    quick.start({ toolId: 'mute-video', paths: ['/a', '/b'] });
    assert.throws(() =>
      quick.start({ toolId: 'mute-video', paths: ['/gone'] }),
    );
    assert.deepEqual(recorded, [['/a', '/b']]);
  });
});

describe('a run names the files it was on', () => {
  /** The row of a run of Mute on `paths`, all of which worked. */
  function rowOf(paths: string[]) {
    const { quick, end, state } = setup({ open: true });
    quick.start({ toolId: 'mute-video', paths });
    for (const at of paths.keys()) end(`${at}`, { status: 'done' });
    quick.list();
    quick.closed();
    state.open = true;
    return quick.finished()[0];
  }

  test('one by its name, two by both, more as the first and a count', () => {
    assert.equal(rowOf(['/p/pond.png']).title, 'Muted pond.png');
    assert.equal(
      rowOf(['/p/pond.png', '/p/hill.png']).title,
      'Muted pond.png and hill.png',
    );
    assert.equal(
      rowOf(['/p/pond.png', '/p/hill.png', '/p/sky.png']).title,
      'Muted pond.png and 2 more',
    );
    assert.equal(
      rowOf(['/1.png', '/2.png', '/3.png', '/4.png', '/5.png']).title,
      'Muted 1.png and 4 more',
    );
  });

  test('two runs of one tool on different files are two different rows', () => {
    const { quick, end, state } = setup({ open: true });
    quick.start({
      toolId: 'mute-video',
      paths: ['/p/pond.png', '/p/hill.png'],
    });
    quick.start({ toolId: 'mute-video', paths: ['/p/sky.png', '/p/sea.png'] });
    for (const at of [0, 1, 2, 3]) end(`${at}`, { status: 'done' });
    quick.list();
    quick.closed();
    state.open = true;
    const titles = quick.finished().map(({ title }) => title);
    assert.deepEqual(titles.sort(), [
      'Muted pond.png and hill.png',
      'Muted sky.png and sea.png',
    ]);
  });

  test('only the files that worked are named, beside how many failed', () => {
    const { quick, end } = setup({ open: true });
    quick.start({
      toolId: 'mute-video',
      paths: ['/a.mov', '/b.mov', '/c.mov'],
    });
    end('0', { status: 'failed', error: 'Broken.' });
    end('1', { status: 'done' });
    end('2', { status: 'done' });
    assert.equal(quick.list()[0].title, 'Muted b.mov and c.mov, 1 failed');
  });

  test('a long name is cut in the middle, so its extension shows', () => {
    const long = 'Holiday in the hills, the whole family.final.png';
    const cut = nameInTitle(long);
    assert.equal(Array.from(cut).length, TITLE_NAME_MAX);
    assert.equal(cut, 'Holiday in the hill…ly.final.png');
    assert.ok(cut.endsWith('.png'));
    assert.equal(nameInTitle('pond.png'), 'pond.png');
    // Never through the middle of a character made of two.
    const faces = `${'😀'.repeat(40)}.png`;
    assert.equal(Array.from(nameInTitle(faces)).length, TITLE_NAME_MAX);
    assert.ok(!/[\uD800-\uDBFF]…|…[\uDC00-\uDFFF]/.test(nameInTitle(faces)));
    assert.equal(namesSaid([long, 'hill.png']), `${cut} and hill.png`);
    assert.equal(namesSaid([long, 'b', 'c']), `${cut} and 2 more`);
    assert.equal(namesSaid([]), '0 files');
    assert.equal(rowOf([`/p/${long}`]).title, `Muted ${cut}`);
  });

  test('a run that joins several files keeps how many besides, after the cut', () => {
    // A tool that makes one file of several names its one job by the first
    // and how many besides: the cut is in the file's name, so its
    // extension still shows.
    const long = 'Holiday in the hills, the whole family.final.pdf';
    const joined = `${long} and 2 more`;
    assert.equal(nameInTitle(joined), `${nameInTitle(long)} and 2 more`);
    assert.ok(nameInTitle(joined).includes('.pdf and 2 more'));
    assert.equal(nameInTitle('a.pdf and 2 more'), 'a.pdf and 2 more');
    const { quick, end } = setup({ open: true });
    quick.start({ toolId: 'mute-video', paths: [`/p/${long}`] });
    end('0', { status: 'done', input: joined });
    assert.equal(
      quick.list()[0].title,
      'Muted Holiday in the hill…ly.final.pdf and 2 more',
    );
  });
});

describe('a run that saved nothing', () => {
  // A picture already as small as it gets ends done, with no file.
  const note = 'Already as small as it gets.';

  test('says why, not "Saved as"', () => {
    const { quick, end, notes } = setup({ open: true, saves: false });
    quick.start({ toolId: 'mute-video', paths: ['/v/clip.mov'] });
    end('0', { status: 'done', note });
    const [shown] = quick.list();
    assert.equal(shown.state, 'done');
    assert.equal(shown.detail, note);
    assert.equal(shown.made, 0);
    assert.deepEqual(notes, []);
  });

  test('its row says it worked with nothing to save, never that it failed', () => {
    const { quick, end, state } = setup({
      open: true,
      saves: false,
      tool: 'Mute Video',
    });
    const id = quick.start({ toolId: 'mute-video', paths: ['/v/clip.mov'] });
    end('0', { status: 'done', note });
    quick.list();
    quick.closed();
    state.open = true;
    const [row] = quick.finished();
    assert.equal(row.id, runItemId(id));
    // Nothing was muted: the title names the tool and the file, and claims
    // nothing.
    assert.equal(row.title, 'Mute Video: clip.mov');
    assert.equal(row.subtitle, note);
    assert.equal(row.label, FINISHED_LABELS.nothing);
    assert.notEqual(row.label, FINISHED_LABELS.failed);
  });

  // Compress, as Compress PDF's launch says it.
  const compress: Launch = {
    kind: 'instant',
    action: 'Compress',
    words: { doing: 'Compressing', done: 'Compressed' },
  };
  const compressing = (more: Parameters<typeof setup>[0] = {}) =>
    setup({ saves: false, launch: compress, tool: 'Compress PDF', ...more });

  /** How often `words` are said in `text`, whatever their case. */
  const times = (text: string, words: string) =>
    text.toLowerCase().split(words.toLowerCase()).length - 1;

  test('compressed to no smaller, it is said once: on its card, its row and its notification', () => {
    const { quick, end, notes, state } = compressing();
    quick.start({ toolId: 'mute-video', paths: ['/p/tiny.pdf'] });
    end('0', { status: 'done', note });
    // The title names the tool and the file; the reason is the body.
    assert.deepEqual(notes, [
      { title: 'Compress PDF: tiny.pdf', body: note, outputs: [] },
    ]);
    state.open = true;
    const [card] = quick.list();
    assert.equal(card.title, 'Compress PDF: tiny.pdf');
    assert.equal(card.detail, note);
    quick.closed();
    state.open = true;
    const [row] = quick.finished();
    assert.equal(row.title, 'Compress PDF: tiny.pdf');
    assert.equal(row.subtitle, note);
    assert.equal(row.label, 'Nothing Saved');
    // Each thing once in all the row says: the reason, and that nothing
    // was saved, which is only its state at its right.
    const all = [row.title, row.subtitle, row.label].join(' / ');
    assert.equal(times(all, 'as small as'), 1);
    assert.equal(times(all, 'nothing saved'), 1);
    assert.equal(times(`${card.title} / ${card.detail}`, 'as small as'), 1);
    assert.equal(times(`${card.title} / ${card.detail}`, 'nothing saved'), 0);
  });

  test('without a tool’s title, its title is the file alone', () => {
    const { quick, end, notes } = setup({ saves: false, launch: compress });
    quick.start({ toolId: 'mute-video', paths: ['/p/tiny.pdf'] });
    end('0', { status: 'done', note });
    assert.deepEqual(notes, [{ title: 'tiny.pdf', body: note, outputs: [] }]);
  });

  test('several compressed to no smaller are named, and why is said of them all', () => {
    const { quick, end, notes } = compressing();
    quick.start({ toolId: 'mute-video', paths: ['/p/a.pdf', '/p/b.pdf'] });
    end('0', { status: 'done', note });
    end('1', { status: 'done', note });
    assert.deepEqual(notes, [
      {
        title: 'Compress PDF: a.pdf and b.pdf',
        body: 'Already as small as they get.',
        outputs: [],
      },
    ]);
    assert.equal(ALREADY_SMALL_ALL, 'Already as small as they get.');
  });

  test('every tool that saves nothing is said alike', () => {
    // A picture's note, from Compress Images, or any other tool's.
    for (const tool of ['Compress Images', 'Mute Video']) {
      const { quick, end, notes } = setup({ saves: false, tool });
      quick.start({ toolId: 'mute-video', paths: ['/p/tiny.png'] });
      end('0', { status: 'done', note });
      assert.deepEqual(notes, [
        { title: `${tool}: tiny.png`, body: note, outputs: [] },
      ]);
    }
  });

  test('whatever else its note says stays, as the tool wrote it', () => {
    const { quick, end } = compressing({ open: true });
    quick.start({ toolId: 'mute-video', paths: ['/p/tiny.png'] });
    end('0', { status: 'done', note: `${note} Its colours were kept.` });
    assert.equal(quick.list()[0].detail, `${note} Its colours were kept.`);

    // A picture's note says what its format loses before it says that
    // nothing was saved.
    const first = compressing({ open: true });
    first.quick.start({ toolId: 'mute-video', paths: ['/p/tiny.gif'] });
    const lost = 'GIF files made here don’t keep the camera details and dates.';
    first.end('0', { status: 'done', note: `${lost} ${note}` });
    const [shown] = first.quick.list();
    assert.equal(shown.title, 'Compress PDF: tiny.gif');
    assert.equal(shown.detail, `${lost} ${note}`);
  });

  test('of several, a shared note is said of them all; differing notes are not guessed at', () => {
    assert.equal(saidOfSeveral(note), ALREADY_SMALL_ALL);
    assert.equal(saidOfSeveral(`Kept. ${note}`), `Kept. ${ALREADY_SMALL_ALL}`);
    assert.equal(
      saidOfSeveral(`${note} Its colours were kept.`),
      `${ALREADY_SMALL_ALL} Its colours were kept.`,
    );
    // Only as a sentence of its own: words that merely end alike stay.
    assert.equal(saidOfSeveral(`Not ${note}`), `Not ${note}`);
    assert.equal(saidOfSeveral('Left as it is.'), 'Left as it is.');

    const { quick, end, notes } = compressing();
    quick.start({ toolId: 'mute-video', paths: ['/p/a.png', '/p/b.png'] });
    end('0', { status: 'done', note });
    end('1', { status: 'done', note: 'Already under 10 MB.' });
    assert.equal(notes[0].title, 'Compress PDF: a.png and b.png');
    assert.equal(notes[0].body, 'Nothing needed saving.');
  });

  test('its note is the tools’ own, word for word', () => {
    assert.equal(ALREADY_SMALL, note);
  });

  test('compressed to no smaller beside a failure, both are said, once each', () => {
    const { quick, end, notes } = compressing();
    quick.start({
      toolId: 'mute-video',
      paths: ['/p/tiny.pdf', '/p/broken.pdf'],
    });
    end('0', { status: 'done', note });
    end('1', { status: 'failed', error: 'This PDF is damaged.' });
    assert.equal(notes[0].title, 'Compress PDF: tiny.pdf, 1 failed');
    assert.equal(
      notes[0].body,
      `${note} 1 failed. broken.pdf: This PDF is damaged.`,
    );
    assert.equal(quick.list()[0].title, 'Compress PDF: tiny.pdf, 1 failed');
  });

  test('compressed smaller, it is still "Compressed"', () => {
    const { quick, end, notes } = compressing({ saves: true });
    quick.start({ toolId: 'mute-video', paths: ['/p/big.pdf'] });
    end('0', { status: 'done' });
    assert.equal(notes[0].title, 'Compressed big.pdf');
    assert.equal(quick.list()[0].title, 'Compressed big.pdf');
  });

  test('its notification has nothing to show in Finder', () => {
    const { quick, end, notes } = setup({ saves: false, tool: 'Mute Video' });
    quick.start({ toolId: 'mute-video', paths: ['/v/a.mov', '/v/b.mov'] });
    end('0', { status: 'done' });
    end('1', { status: 'done' });
    assert.deepEqual(notes, [
      {
        title: 'Mute Video: a.mov and b.mov',
        body: 'Nothing needed saving.',
        outputs: [],
      },
    ]);
  });

  test('VoiceOver is told why with its title, as the title alone no longer says', () => {
    const { quick, end } = compressing({ open: true });
    quick.start({ toolId: 'mute-video', paths: ['/p/tiny.pdf'] });
    end('0', { status: 'done', note });
    assert.equal(
      jobAnnouncement(new Map(), quick.list()),
      `Compress PDF: tiny.pdf. ${note}`,
    );
    // One that saved something is said by its title, as before.
    const saved = setup({ open: true });
    saved.quick.start({ toolId: 'mute-video', paths: ['/v/clip.mov'] });
    saved.end('0', { status: 'done' });
    assert.equal(
      jobAnnouncement(new Map(), saved.quick.list()),
      'Muted clip.mov',
    );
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
        done: 'Muted video',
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

  test('in History it says nothing was saved, once every run of it has', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'quick-none-'));
    const sessions = new SessionStore(path.join(dir, 'sessions.db'));
    after(() => {
      sessions.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const tiny = path.join(dir, 'tiny.pdf');
    const big = path.join(dir, 'big.pdf');
    writeFileSync(tiny, 'x');
    writeFileSync(big, 'x');
    const deps = {
      sessions,
      preview: async () => ({ thumbnail: null, duration: null }),
      aspectOf: () => null,
      changed: () => {},
    };
    const record = (files: string[], ids: string[], session: string) =>
      recordQuickRun(
        {
          toolId: 'compress-pdf',
          files,
          jobs: ids.map(
            (id) =>
              ({ id, status: 'running', outputs: [] }) as unknown as ToolJob,
          ),
          options,
          values: { muted: true },
          done: 'Compressed',
          session,
        },
        deps,
      );
    /** As the core records a run's end: its results, then its status. */
    const ended = (id: string, results: string[]) => {
      sessions.setResults(id, results);
      sessions.setJobStatus(id, 'done');
    };
    const word = (id: string) => sessions.get(id)?.meta.done;

    await record([tiny], ['j1'], 'one');
    ended('j1', []);
    assert.equal(sessions.noteNothingSaved('j1'), true);
    assert.equal(word('one'), NOTHING_SAVED);
    // Said once.
    assert.equal(sessions.noteNothingSaved('j1'), false);

    // Its page, saving it again with the same runs, knows only its tool's
    // word: History's stays. A new run of the page's own starts over.
    const saved = sessions.get('one')!;
    sessions.save({ ...saved, meta: { ...saved.meta, done: 'Compressed' } });
    assert.equal(word('one'), NOTHING_SAVED);
    sessions.save({
      ...saved,
      meta: {
        ...saved.meta,
        jobs: { ...saved.meta.jobs, j9: 'running' },
        done: 'Compressed',
      },
    });
    assert.equal(word('one'), 'Compressed');

    // Of two runs, one that saved a file keeps the tool's word; and none is
    // said before every run has ended.
    await record([tiny, big], ['j2', 'j3'], 'two');
    ended('j2', []);
    assert.equal(sessions.noteNothingSaved('j2'), false);
    ended('j3', [path.join(dir, 'big-compressed.pdf')]);
    assert.equal(sessions.noteNothingSaved('j2'), false);
    assert.equal(word('two'), 'Compressed');
  });
});

describe('starting from a tool’s launch', () => {
  const convert: Launch = {
    kind: 'choice',
    action: 'Convert',
    words: { doing: 'Converting', done: 'Converted' },
    remember: ['bitrate'],
    choices: [
      { id: 'mp3', title: 'Convert to MP3', values: { format: 'MP3' } },
      { id: 'wav', title: 'Convert to WAV', values: { format: 'WAV' } },
    ],
  };
  const extract: Launch = {
    kind: 'choice',
    action: 'Extract',
    words: { doing: 'Extracting', done: 'Extracted' },
    defaultsFor: ({ audioTracks }) =>
      audioTracks === 1 ? { tracks: '0' } : null,
    choices: [{ id: 'original', title: 'Extract', values: {} }],
  };
  const trim: Launch = { kind: 'editor', action: 'Trim' };
  const formats = {
    format: {
      kind: 'select',
      label: 'Format',
      options: ['MP3', 'WAV'],
      value: 'MP3',
    },
    bitrate: {
      kind: 'select',
      label: 'Bitrate',
      options: ['192 kbps', '320 kbps'],
      value: '192 kbps',
    },
    tracks: { kind: 'editorList', label: 'Tracks', value: '' },
  } as unknown as Options;

  function make(remembered?: Record<string, string>) {
    const asked: { toolId: string; values: unknown }[] = [];
    const ran: unknown[] = [];
    let n = 0;
    const quick = new QuickRuns({
      queue: {
        run: (toolId, { files, values }) => {
          asked.push({ toolId, values });
          return files.map((file) => ({
            id: `j${n++}`,
            toolId,
            input: path.basename(file),
            status: 'queued',
            progress: null,
            outputs: [],
            createdAt: 0,
          }));
        },
        cancel: () => {},
        optionsOf: () => formats,
        outputsOf: () => [],
        on: () => undefined,
      },
      ready: () => true,
      launchOf: (id) =>
        ({
          'convert-audio': convert,
          'extract-audio': extract,
          'trim-audio': trim,
        })[id],
      remembered: () => remembered,
      ran: (toolId, values) => void ran.push([toolId, values]),
      visible: () => true,
      changed: () => {},
      notify: () => {},
    });
    return { quick, asked, ran };
  }

  test('its values are main’s: the choice’s, over what was remembered', () => {
    const { quick, asked, ran } = make({ bitrate: '320 kbps', format: 'WAV' });
    quick.start({ toolId: 'convert-audio', choice: 'mp3', paths: ['/a.wav'] });
    assert.deepEqual(asked[0].values, {
      format: 'MP3',
      bitrate: '320 kbps',
      tracks: '',
    });
    // Noted, to be remembered for next time.
    assert.deepEqual(ran, [['convert-audio', asked[0].values]]);
    const [shown] = quick.list();
    assert.equal(shown.title, 'Converting a.wav');
    assert.equal(shown.label, 'a.wav');
    assert.equal(shown.toolId, 'convert-audio');
  });

  test('never what must be opened, or a choice it doesn’t offer', () => {
    const { quick, asked } = make();
    const refused: [string, string | undefined][] = [
      ['trim-audio', undefined],
      // A choice tool needs its choice.
      ['convert-audio', undefined],
      // One the file must tell of, before it is known.
      ['extract-audio', 'original'],
      ['no-launch', undefined],
    ];
    for (const [toolId, choice] of refused) {
      assert.throws(
        () => quick.start({ toolId, choice, paths: ['/a.mov'] }),
        /own page/,
        toolId,
      );
    }
    assert.throws(
      () =>
        quick.start({ toolId: 'convert-audio', choice: 'ogg', paths: ['/a'] }),
      /isn’t one of/,
    );
    assert.equal(asked.length, 0);
    assert.equal(quick.can('trim-audio'), false);
    assert.equal(quick.can('convert-audio'), true);
    // With what the file tells, it runs.
    quick.start({
      toolId: 'extract-audio',
      choice: 'original',
      paths: ['/a.mov'],
      facts: {
        name: 'a.mov',
        ext: 'mov',
        kind: 'video',
        count: 1,
        audioTracks: 1,
      },
    });
    const [first] = asked as { values: { tracks?: string } }[];
    assert.equal(first.values.tracks, '0');
  });

  test('several files are one run, said as such', () => {
    const { quick } = make();
    quick.start({
      toolId: 'convert-audio',
      choice: 'wav',
      paths: ['/a.mp3', '/b.mp3'],
      label: '2 audio files',
    });
    assert.equal(quick.list()[0].label, '2 audio files');
    assert.equal(quick.list()[0].title, 'Converting 2 files');
  });

  test('keeps twenty, the oldest ended going first', () => {
    const { quick } = make();
    for (let n = 0; n < 25; n += 1) {
      quick.start({
        toolId: 'convert-audio',
        choice: 'mp3',
        paths: [`/${n}.wav`],
      });
    }
    // None has ended: all are kept, so none is lost from sight.
    assert.equal(quick.list().length, 25);
  });
});

describe('what was saved, in size', () => {
  test('smaller, by how much; else the size, or how many', () => {
    const mb = 1_000_000;
    assert.equal(
      sizesSaid([{ inputSize: 244 * mb, outputSize: 61 * mb }], {
        smaller: true,
      }),
      '61 MB, 75% smaller',
    );
    assert.equal(
      sizesSaid([{ inputSize: 10 * mb, outputSize: 12 * mb }], {
        smaller: true,
      }),
      '12 MB',
    );
    assert.equal(sizesSaid([{ outputSize: 3 * mb }]), '3.0 MB');
    assert.equal(
      sizesSaid([{ outputSize: 2 * mb }, { outputSize: 3 * mb }]),
      '2 files, 5.0 MB',
    );
    assert.equal(sizesSaid([{ outputSize: 1 }, {}]), null);
    assert.equal(sizesSaid([]), null);
  });

  test('with the folder, where Save Results put it in the Download Folder', () => {
    const setting = {
      status: 'done',
      savedTo: 'download-folder',
      savedWhy: 'setting',
    } as const;
    const one = setup({ open: true });
    one.quick.start({ toolId: 'mute-video', paths: ['/v/clip.mov'] });
    one.end('0', { ...setting, outputs: ['0-muted.mov'], outputSize: 254_000 });
    assert.equal(
      one.quick.list()[0].detail,
      'Saved as 0-muted.mov (254 KB) in the Download Folder.',
    );
    const several = setup({ open: true });
    several.quick.start({
      toolId: 'mute-video',
      paths: ['/v/a.mov', '/v/b.mov'],
    });
    for (const id of ['0', '1']) {
      several.end(id, { ...setting, outputs: [`${id}.mov`], outputSize: 1000 });
    }
    assert.equal(
      several.quick.list()[0].detail,
      'All saved in the Download Folder: 2 files, 2.0 KB.',
    );
    // Beside the original, nothing more is said; for another reason, the
    // reason's own line says where, first, so a long name never hides it.
    const beside = setup({ open: true });
    beside.quick.start({ toolId: 'mute-video', paths: ['/v/clip.mov'] });
    beside.end('0', { status: 'done', savedTo: 'beside' });
    assert.equal(beside.quick.list()[0].detail, 'Saved as 0-muted.mov.');
    const link = setup({ open: true });
    link.quick.start({ toolId: 'mute-video', paths: ['/v/clip.mov'] });
    link.end('0', {
      status: 'done',
      savedTo: 'download-folder',
      savedWhy: 'link',
    });
    assert.equal(
      link.quick.list()[0].detail,
      'Saved in your Download Folder: a link has no folder.\nSaved as 0-muted.mov.',
    );
  });

  test('is said with what was saved', () => {
    const events = new EventEmitter();
    const quick = new QuickRuns({
      queue: {
        run: () => [{ id: 'j', input: 'big.mov', status: 'queued' } as ToolJob],
        cancel: () => {},
        optionsOf: () => options,
        outputsOf: () => ['/out/big-compressed.mp4'],
        on: (event: string, listener: (value: never) => void) =>
          events.on(event, listener as (value: unknown) => void),
      },
      ready: () => true,
      launchOf: () => ({
        kind: 'instant',
        action: 'Compress',
        words: { doing: 'Compressing', done: 'Compressed' },
      }),
      visible: () => true,
      changed: () => {},
      notify: () => {},
      now: () => 42,
    });
    quick.start({ toolId: 'compress-video', paths: ['/big.mov'] });
    events.emit('job-updated', {
      id: 'j',
      input: 'big.mov',
      status: 'done',
      outputs: ['big-compressed.mp4'],
      inputSize: 200_000_000,
      outputSize: 50_000_000,
    });
    const [shown] = quick.list();
    assert.equal(
      shown.detail,
      'Saved as big-compressed.mp4 (50 MB, 75% smaller).',
    );
    assert.equal(shown.endedAt, 42);
  });
});
