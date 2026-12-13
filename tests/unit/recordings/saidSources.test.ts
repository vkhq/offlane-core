// SPDX-License-Identifier: GPL-3.0-or-later
// Where Search Recordings finds words: transcripts beside the Recordings
// Library's recordings, and files transcribed in History; nothing heard
// only to be searched unless the person asked; and a passage found opened
// at its moment, while its recording is there.
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { wordTimesJson } from '../../../shared/text/words';
import type { ToolJob } from '../../../shared/tools';
import { RecordingsLibrary } from '../../../src/recordings/library';
import {
  hearArgs,
  hearForSearch,
  sweepHeard,
} from '../../../src/recordings/hearForSearch';
import { RecordingSources } from '../../../src/recordings/saidSources';
import { freshDir } from '../../fixtures/texts';

function world(options: { folder?: boolean } = {}) {
  const folder = freshDir('library');
  const library = new RecordingsLibrary({
    file: path.join(freshDir('state'), 'library.json'),
    ffmpeg: () => null,
    convert: async () => {},
  });
  if (options.folder !== false) library.setFolder(folder);
  const jobs: ToolJob[] = [];
  const outputs = new Map<string, string[]>();
  const heard: string[] = [];
  const sources = new RecordingSources({
    library,
    runs: {
      list: () => jobs,
      outputsOf: (id) => outputs.get(id) ?? [],
    },
    transcribe: async (file) => {
      heard.push(path.basename(file));
      return {
        words: [{ text: 'heard', start: 2, end: 2.5 }],
        language: 'en',
        engine: 'macos',
      };
    },
  });
  const job = (id: string, output: string, extra: Partial<ToolJob> = {}) => {
    jobs.push({
      id,
      toolId: 'transcribe',
      input: 'Talk.mp4',
      status: 'done',
      progress: 100,
      outputs: [path.basename(output)],
      createdAt: 5,
      ...extra,
    });
    outputs.set(id, [output]);
  };
  return { folder, library, sources, job, jobs, heard };
}

const signal = new AbortController().signal;

describe('the Recordings Library', () => {
  test('a recording’s words are read from its words file first', async () => {
    const { folder, sources } = world();
    writeFileSync(path.join(folder, 'Weekly.m4a'), 'sound');
    writeFileSync(
      path.join(folder, 'Weekly.words.json'),
      wordTimesJson({
        words: [
          { text: 'Shipping', start: 12.5, end: 13 },
          { text: 'Friday.', start: 13, end: 13.4 },
        ],
        language: 'en',
        engine: 'macos',
      }),
    );
    writeFileSync(path.join(folder, 'Weekly.txt'), 'Weekly\n\n[0:00:12] Me: x');
    const { candidates, unread } = await sources.look(false);
    assert.deepEqual(unread, []);
    assert.equal(candidates.length, 1);
    const [one] = candidates;
    assert.equal(one.key, 'library\0Weekly.m4a');
    assert.equal(one.title, 'Weekly');
    assert.equal(one.source, 'library');
    assert.equal(one.print.includes('Shipping'), false);
    assert.deepEqual(await one.read(signal), [
      { at: 12.5, text: 'Shipping Friday.' },
    ]);
  });

  test('else from its transcript, a meeting’s lines with their times', async () => {
    const { folder, sources } = world();
    writeFileSync(path.join(folder, 'Meeting.m4a'), 'sound');
    writeFileSync(
      path.join(folder, 'Meeting.txt'),
      'Meeting\n\n[0:01:02] Others: The budget is fine.\n',
    );
    // A words file that isn't one is passed over.
    writeFileSync(path.join(folder, 'Meeting.words.json'), '{"v":9}');
    const [one] = (await sources.look(false)).candidates;
    assert.deepEqual(await one.read(signal), [
      { at: null, text: 'Meeting' },
      { at: 62, text: 'Others: The budget is fine.' },
    ]);
  });

  test('a recording with no transcript is heard only when asked', async () => {
    const { folder, sources, heard } = world();
    writeFileSync(path.join(folder, 'Voice.m4a'), 'sound');
    assert.deepEqual((await sources.look(false)).candidates, []);
    const [one] = (await sources.look(true)).candidates;
    assert.equal(one.transcribed, true);
    assert.deepEqual(heard, []);
    assert.deepEqual(await one.read(signal), [{ at: 2, text: 'heard' }]);
    assert.deepEqual(heard, ['Voice.m4a']);
  });

  test('transcripts with no recording, links and hidden files are not', async () => {
    const { folder, sources } = world();
    writeFileSync(path.join(folder, 'Orphan.txt'), 'no recording');
    writeFileSync(path.join(folder, '.offlane-x.m4a'), 'half made');
    mkdirSync(path.join(folder, 'Folder.m4a'));
    assert.deepEqual((await sources.look(true)).candidates, []);
  });

  test('a folder that can’t be read keeps what was kept; none chosen, not', async () => {
    const gone = world();
    rmSync(gone.folder, { recursive: true });
    assert.deepEqual(await gone.sources.look(false), {
      candidates: [],
      unread: ['library'],
    });
    const none = world({ folder: false });
    assert.deepEqual(await none.sources.look(false), {
      candidates: [],
      unread: [],
    });
    assert.equal(none.sources.folder(), null);
  });

  test('a passage opens its recording at its moment, while it is there', async () => {
    const { folder, sources, library } = world();
    writeFileSync(path.join(folder, 'Talk.m4a'), 'sound');
    const moment = await sources.momentOf('library\0Talk.m4a', 12.5);
    assert.ok(moment && 'recording' in moment);
    assert.equal(moment.at, 12.5);
    assert.equal((await library.fileOf(moment.recording)).name, 'Talk.m4a');
    rmSync(path.join(folder, 'Talk.m4a'));
    assert.equal(await sources.momentOf('library\0Talk.m4a', 1), null);
    // Nothing outside the folder, and nothing that isn't a recording.
    assert.equal(await sources.momentOf('library\0../Talk.m4a', 1), null);
    assert.equal(await sources.momentOf('library\0Talk.txt', 1), null);
    assert.equal(await sources.momentOf('elsewhere\0x', 1), null);
  });
});

describe('files transcribed in History', () => {
  test('subtitles give each cue’s moment; plain text its paragraphs’', async () => {
    const { sources, job } = world();
    const srt = path.join(freshDir('out'), 'Talk.srt');
    writeFileSync(srt, '1\n00:00:04,000 --> 00:00:06,000\nHello there\n');
    job('11111111-1111-4111-8111-111111111111', srt);
    const txt = path.join(freshDir('out'), 'Notes.txt');
    writeFileSync(txt, '[0:07] Second file');
    job('22222222-2222-4222-8222-222222222222', txt);
    const { candidates } = await sources.look(false);
    assert.equal(candidates.length, 2);
    assert.equal(candidates[0].source, 'history');
    assert.equal(candidates[0].title, 'Talk.mp4');
    assert.deepEqual(await candidates[0].read(signal), [
      { at: 4, text: 'Hello there' },
    ]);
    assert.deepEqual(await candidates[1].read(signal), [
      { at: 7, text: 'Second file' },
    ]);
    assert.deepEqual(
      await sources.momentOf(
        'history\x0011111111-1111-4111-8111-111111111111',
        4,
      ),
      { job: '11111111-1111-4111-8111-111111111111', at: 4 },
    );
  });

  test('only finished transcripts that are still there', async () => {
    const { sources, job, jobs } = world();
    const out = freshDir('out');
    const kept = path.join(out, 'Kept.txt');
    writeFileSync(kept, 'words');
    job('a', kept, { status: 'running' });
    job('b', kept, { toolId: 'translate' });
    job('c', path.join(out, 'Deleted.txt'));
    const picture = path.join(out, 'Picture.png');
    writeFileSync(picture, 'png');
    job('d', picture);
    assert.deepEqual((await sources.look(false)).candidates, []);
    // A run taken off History is gone, and so is its moment.
    jobs.length = 0;
    assert.equal(await sources.momentOf('history\0b', 0), null);
  });
});

describe('hearing a recording for the search', () => {
  const offer = {
    id: 'macos',
    ready: true,
  } as unknown as import('../../../shared/engines').EngineOffer;

  test('its sound is made, heard and deleted', async () => {
    const dir = freshDir('heard');
    const made: string[] = [];
    const hear = hearForSearch({
      ffmpeg: () => '/fake/ffmpeg',
      engines: {
        offers: () => [offer],
        transcribe: async (_id, request, options) => {
          made.push(request.audio);
          assert.equal(request.words, true);
          options.onWords?.([{ text: 'Hello', start: 1, end: 1.5 }]);
        },
      },
      settings: () => ({ engine: null, vocabulary: [] }),
      locale: () => 'en-GB',
      dir,
      run: (async (_program: string, args: string[]) => {
        writeFileSync(args.at(-1)!.slice('file:'.length), 'wav');
        return { code: 0, killed: false, stdout: '', stderr: '' };
      }) as never,
    });
    const words = await hear('/music/Talk.m4a', signal);
    assert.deepEqual(words, {
      words: [{ text: 'Hello', start: 1, end: 1.5 }],
      language: 'en-GB',
      engine: 'macos',
    });
    assert.equal(made.length, 1);
    assert.equal(path.dirname(made[0]), dir);
    // Deleted however it ends.
    const { readdirSync } = await import('node:fs');
    assert.deepEqual(readdirSync(dir), []);
  });

  test('no engine, no FFmpeg, or FFmpeg failing hears nothing', async () => {
    const dir = freshDir('heard');
    const base = {
      settings: () => ({ engine: null, vocabulary: [] }),
      locale: () => 'en',
      dir,
    };
    const failing = (async () => ({
      code: 1,
      killed: false,
      stdout: '',
      stderr: '',
    })) as never;
    const engines = { offers: () => [offer], transcribe: async () => {} };
    assert.equal(
      await hearForSearch({ ...base, ffmpeg: () => null, engines })(
        'x',
        signal,
      ),
      null,
    );
    assert.equal(
      await hearForSearch({ ...base, ffmpeg: () => 'f', engines: null })(
        'x',
        signal,
      ),
      null,
    );
    assert.equal(
      await hearForSearch({
        ...base,
        ffmpeg: () => 'f',
        engines: { offers: () => [], transcribe: async () => {} },
      })('x', signal),
      null,
    );
    assert.equal(
      await hearForSearch({
        ...base,
        ffmpeg: () => 'f',
        engines,
        run: failing,
      })('x', signal),
      null,
    );
  });

  test('FFmpeg is given the file as a file, never as an option', () => {
    const args = hearArgs('-i evil.m4a', '/tmp/out.wav');
    assert.ok(args.includes('file:-i evil.m4a'));
    assert.equal(args.at(-1), 'file:/tmp/out.wav');
  });

  test('sound left by a core that stopped is swept', async () => {
    const dir = freshDir('heard');
    writeFileSync(path.join(dir, 'left.wav'), 'wav');
    await sweepHeard(dir);
    const { existsSync } = await import('node:fs');
    assert.equal(existsSync(dir), false);
  });
});
