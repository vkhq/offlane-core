// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  MeetingRecorder,
  type MeetingDeps,
} from '../../../src/meetings/recorder';
import { Recordings } from '../../../src/tools/recordings';
import { ownerKey } from '../../../shared/core/owner';
import type { EngineOffer } from '../../../shared/engines';
import type { MeetingLine, MeetingState } from '../../../shared/meetings/api';
import { NO_ENGINE_NOTE } from '../../../shared/meetings/transcript';
import type { LibraryRecording } from '../../../shared/recordings/library';
import type { WordTimes } from '../../../shared/text/words';
import type { SavedFile } from '../../../shared/types';
import { freshDir } from '../../fixtures/texts';

const RATE = 16_000;
const owner = ownerKey('c1', '1');
const other = ownerKey('c2', '1');
const STARTED = new Date(2026, 11, 9, 10, 15, 32).getTime();

const whisper: EngineOffer = {
  id: 'whisper-base',
  kind: 'download',
  area: 'speech',
  name: 'Whisper Base',
  ready: true,
  reason: null,
  download: null,
  onDisk: null,
};

/** A second of a loud tone, which the cutter hears as a voice. */
const voice = (seconds: number) =>
  Int16Array.from({ length: seconds * RATE }, (_, at) =>
    Math.round(8000 * Math.sin((2 * Math.PI * 220 * at) / RATE)),
  );
const quiet = (seconds: number) => new Int16Array(seconds * RATE);

/** What a folder holds; nothing if it was never made. */
const inside = (folder: string) =>
  existsSync(folder) ? readdirSync(folder) : [];

function world(
  options: {
    folder?: string | null;
    engines?: boolean;
    keep?: MeetingDeps['library']['keep'];
    keepText?: MeetingDeps['library']['keepText'];
    transcribe?: NonNullable<MeetingDeps['engines']>['transcribe'];
    locale?: string;
  } = {},
) {
  const dir = freshDir('meetings');
  const recordings = new Recordings(path.join(dir, 'takes'));
  const kept: { path: string; name: string; bytes: number }[] = [];
  const texts: { title: string; text: string; words?: WordTimes }[] = [];
  const saved: { file: string; name: string; text: string }[] = [];
  const heard: string[] = [];
  const states: MeetingState[] = [];
  const lines: MeetingLine[] = [];
  const said = ['Morning, everyone.', 'Morning.'];
  const meetings = new MeetingRecorder({
    recordings,
    library: {
      state: () => ({
        folder: options.folder === undefined ? '/library' : options.folder,
        microphone: null,
      }),
      keep:
        options.keep ??
        (async (take) => {
          kept.push({
            ...take,
            bytes: readFileSync(take.path).byteLength,
          });
          return {
            id: 'r1',
            title: take.name.replace(/\.wav$/, ''),
            modified: 0,
            size: 1,
            duration: 1,
          } satisfies LibraryRecording;
        }),
      keepText:
        options.keepText ??
        (async (title, text, words) => {
          texts.push({ title, text, ...(words && { words }) });
        }),
    },
    saveFile: (file, info): SavedFile => {
      saved.push({
        file,
        name: info.name,
        text: readFileSync(file, 'utf8').slice(0, 200),
      });
      return { token: `t${saved.length}`, ...info } as unknown as SavedFile;
    },
    engines:
      options.engines === false
        ? null
        : {
            offers: () => [whisper],
            transcribe:
              options.transcribe ??
              (async (_id, request, run) => {
                assert.ok(existsSync(request.audio), 'the piece is on disk');
                heard.push(request.audio);
                const text = said.shift() ?? '';
                run.onSegment?.({ start: 0, end: 1, text });
                // Each word of it a quarter of a second, from a tenth in.
                if (request.words) {
                  run.onWords?.(
                    text.split(' ').map((word, index) => ({
                      text: word,
                      start: 0.1 + index * 0.25,
                      end: 0.35 + index * 0.25,
                    })),
                  );
                }
                return null;
              }),
          },
    settings: () => ({ engine: null, vocabulary: ['Offlane'] }),
    locale: () => options.locale ?? 'en-GB',
    dir: path.join(dir, 'own'),
    changed: (state) => states.push(state),
    line: (line) => lines.push(line),
    now: () => STARTED,
    log: () => {},
  });
  return { dir, meetings, kept, texts, saved, heard, states, lines };
}

describe('recording a meeting', () => {
  test('both streams are kept as one take, with who said what beside it', async () => {
    const { meetings, kept, texts, heard, lines, dir } = world();
    const { id, engine } = meetings.begin(owner, RATE, [
      'microphone',
      'system',
    ]);
    assert.ok(id);
    assert.equal(engine, 'Whisper Base');
    // The person speaks first, then the others; each stream in pieces.
    meetings.append(owner, id, 'microphone', 0, voice(2));
    meetings.append(owner, id, 'system', 0, quiet(2));
    meetings.append(owner, id, 'microphone', 2 * RATE, quiet(2));
    meetings.append(owner, id, 'system', 2 * RATE, voice(2));
    const saved = await meetings.finish(owner, id);
    assert.equal(saved.problem, null);
    assert.equal(saved.transcriptKept, true);
    assert.equal(saved.recording?.title, 'Meeting 2026-12-09 at 10.15.32');
    // Four seconds, mixed: one channel at the meeting's rate.
    assert.equal(kept[0].bytes, 44 + 4 * RATE * 2);
    assert.equal(kept[0].name, 'Meeting 2026-12-09 at 10.15.32.wav');
    assert.equal(texts.length, 1);
    assert.equal(texts[0].title, 'Meeting 2026-12-09 at 10.15.32');
    // Each piece starts a moment before its first word, so the others'
    // line, said from 0:00:02, starts within 0:00:01.
    assert.equal(
      texts[0].text,
      'Meeting 2026-12-09 at 10.15.32\n\n[0:00:00] Me: Morning, everyone.\n[0:00:01] Others: Morning.\n',
    );
    assert.deepEqual(
      lines.map((line) => [line.source, line.text]),
      [
        ['microphone', 'Morning, everyone.'],
        ['system', 'Morning.'],
      ],
    );
    // No piece is left on disk once each was read.
    assert.equal(heard.length, 2);
    for (const file of heard) assert.equal(existsSync(file), false);
    assert.deepEqual(inside(path.join(dir, 'own')), []);
    assert.equal(meetings.state().id, null);
  });

  test('each word is kept with its time in the meeting, beside the transcript', async () => {
    const { meetings, texts } = world();
    const { id } = meetings.begin(owner, RATE, ['microphone', 'system']);
    meetings.append(owner, id!, 'microphone', 0, voice(2));
    meetings.append(owner, id!, 'system', 0, quiet(2));
    meetings.append(owner, id!, 'microphone', 2 * RATE, quiet(2));
    meetings.append(owner, id!, 'system', 2 * RATE, voice(2));
    await meetings.finish(owner, id!);
    const words = texts[0].words;
    assert.equal(words?.engine, 'whisper-base');
    assert.equal(words?.language, 'en-GB');
    assert.deepEqual(
      words?.words.map((one) => one.text),
      ['Morning,', 'everyone.', 'Morning.'],
    );
    // The others' word is placed where their piece starts, after the
    // person's, in the order they were said.
    const [first, second, third] = words!.words;
    assert.ok(first.start < 0.5 && second.start < 1);
    assert.ok(third.start > 1 && third.start < 2.5, String(third.start));
  });

  test('words written in another script than the meeting’s aren’t kept', async () => {
    // The Mac is in Hindi, but the engine wrote Urdu letters.
    const { meetings: hindi, texts } = world({
      locale: 'hi-IN',
      transcribe: async (_id, _request, run) => {
        run.onSegment?.({ start: 0, end: 1, text: 'آپ کیسے ہیں' });
        run.onWords?.([{ text: 'آپ کیسے ہیں', start: 0.1, end: 0.9 }]);
        return null;
      },
    });
    const { id } = hindi.begin(owner, RATE, ['microphone']);
    hindi.append(owner, id!, 'microphone', 0, voice(2));
    await hindi.finish(owner, id!);
    assert.equal(texts.length, 1);
    assert.equal(texts[0].words, undefined);
  });

  test('lines are told as they are written, while the meeting goes on', async () => {
    const { meetings, lines, states } = world();
    const { id } = meetings.begin(owner, RATE, ['microphone']);
    // Five seconds of voice then a pause: a piece is cut before the end.
    meetings.append(owner, id!, 'microphone', 0, voice(5));
    meetings.append(owner, id!, 'microphone', 5 * RATE, quiet(1));
    for (let tries = 0; tries < 200 && lines.length === 0; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(lines.length, 1);
    assert.equal(meetings.lines(0, 10).lines[0].text, 'Morning, everyone.');
    assert.ok(states.some((state) => state.recording && state.lines === 1));
    await meetings.finish(owner, id!);
  });

  test('with no speech engine it is still recorded, with a note, and no transcript', async () => {
    const { meetings, kept, texts } = world({ engines: false });
    const state = meetings.begin(owner, RATE, ['microphone']);
    assert.equal(state.engine, null);
    assert.equal(state.note, NO_ENGINE_NOTE);
    meetings.append(owner, state.id!, 'microphone', 0, voice(1));
    const saved = await meetings.finish(owner, state.id!);
    assert.equal(saved.transcriptKept, false);
    assert.equal(saved.transcript, null);
    assert.equal(kept.length, 1);
    assert.equal(texts.length, 0);
  });

  test('a take that can’t be kept is handed back, and its transcript with it', async () => {
    const { meetings, saved } = world({
      keep: async () => {
        throw new Error('macOS couldn’t convert the recording.');
      },
    });
    const { id } = meetings.begin(owner, RATE, ['microphone']);
    meetings.append(owner, id!, 'microphone', 0, voice(1));
    const result = await meetings.finish(owner, id!);
    assert.equal(result.recording, null);
    assert.equal(result.problem, 'macOS couldn’t convert the recording.');
    assert.equal(result.take?.name, 'Meeting 2026-12-09 at 10.15.32.wav');
    assert.equal(result.transcript?.name, 'Meeting 2026-12-09 at 10.15.32.txt');
    assert.match(saved[1].text, /\[0:00:00\] Me: Morning, everyone\./);
  });

  test('a transcript that can’t be kept beside the recording is handed back', async () => {
    const { meetings } = world({
      keepText: async () => {
        throw new Error('Offlane couldn’t save the transcript.');
      },
    });
    const { id } = meetings.begin(owner, RATE, ['microphone']);
    meetings.append(owner, id!, 'microphone', 0, voice(1));
    const result = await meetings.finish(owner, id!);
    assert.ok(result.recording);
    assert.equal(result.transcriptKept, false);
    assert.equal(result.problem, 'Offlane couldn’t save the transcript.');
    assert.ok(result.transcript);
  });

  test('its window going ends it as Stop would, and it is kept', async () => {
    const { meetings, kept, states } = world();
    const { id } = meetings.begin(owner, RATE, ['microphone']);
    meetings.append(owner, id!, 'microphone', 0, voice(1));
    meetings.forgetConnection('c2');
    assert.equal(meetings.state().recording, true);
    meetings.forgetConnection('c1');
    assert.equal(meetings.state().saving, true);
    for (let tries = 0; tries < 50 && kept.length === 0; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(kept.length, 1);
    assert.equal(states.at(-1)?.id, null);
  });

  test('throwing it away leaves nothing: no take, no pieces, no lines', async () => {
    const { meetings, kept, dir } = world();
    const { id } = meetings.begin(owner, RATE, ['microphone']);
    meetings.append(owner, id!, 'microphone', 0, voice(5));
    meetings.append(owner, id!, 'microphone', 5 * RATE, quiet(1));
    await meetings.discard(owner, id!);
    assert.equal(kept.length, 0);
    assert.deepEqual(readdirSync(path.join(dir, 'takes')), []);
    assert.deepEqual(inside(path.join(dir, 'own')), []);
    assert.deepEqual(meetings.lines(0, 10).lines, []);
    assert.equal(meetings.state().id, null);
  });
});

describe('what recording a meeting refuses', () => {
  test('a meeting with no folder to keep it in', () => {
    const { meetings } = world({ folder: null });
    assert.throws(
      () => meetings.begin(owner, RATE, ['microphone']),
      /Choose a folder for your recordings\./,
    );
    assert.equal(meetings.state().id, null);
  });

  test('a second meeting while one is recorded', async () => {
    const { meetings } = world();
    const { id } = meetings.begin(owner, RATE, ['microphone']);
    assert.throws(
      () => meetings.begin(other, RATE, ['microphone']),
      /already being recorded/,
    );
    await meetings.discard(owner, id!);
  });

  test('a bad rate, leaving no take behind', () => {
    const { meetings, dir } = world();
    assert.throws(() => meetings.begin(owner, 8000, ['microphone']));
    assert.equal(existsSync(path.join(dir, 'takes')), false);
  });

  test('another caller adding to it, ending it or throwing it away', async () => {
    const { meetings } = world();
    const { id } = meetings.begin(owner, RATE, ['microphone']);
    assert.throws(
      () => meetings.append(other, id!, 'microphone', 0, voice(1)),
      /Invalid recording/,
    );
    assert.throws(() => meetings.finish(other, id!), /Invalid recording/);
    await assert.rejects(meetings.discard(other, id!), /Invalid recording/);
    assert.throws(
      () =>
        meetings.append(
          owner,
          '11111111-1111-1111-1111-111111111111',
          'microphone',
          0,
          voice(1),
        ),
      /Invalid recording/,
    );
    await meetings.discard(owner, id!);
  });

  test('a stream it isn’t recording, and pieces after it ended', async () => {
    const { meetings } = world();
    const { id } = meetings.begin(owner, RATE, ['microphone']);
    assert.throws(
      () => meetings.append(owner, id!, 'system', 0, voice(1)),
      /Invalid recording/,
    );
    meetings.append(owner, id!, 'microphone', 0, voice(1));
    const ending = meetings.finish(owner, id!);
    assert.throws(
      () => meetings.append(owner, id!, 'microphone', RATE, voice(1)),
      /has ended/,
    );
    // Asked twice, it is ended once.
    assert.equal(await meetings.finish(owner, id!), await ending);
  });
});

describe('the core stopping, and starting again', () => {
  test('a meeting cut short leaves no pieces, and its take for next time', async () => {
    const { meetings, dir } = world();
    const { id } = meetings.begin(owner, RATE, ['microphone']);
    meetings.append(owner, id!, 'microphone', 0, voice(5));
    meetings.append(owner, id!, 'microphone', 5 * RATE, quiet(1));
    await meetings.stop();
    assert.equal(meetings.state().id, null);
    assert.deepEqual(inside(path.join(dir, 'own')), []);
    // The take is still marked unfinished, to be offered as the next
    // core starts.
    const takes = readdirSync(path.join(dir, 'takes'));
    assert.equal(takes.length, 1);
    assert.ok(
      readdirSync(path.join(dir, 'takes', takes[0])).includes('.unfinished'),
    );
  });

  test('the sweep removes pieces left over, and old handed-back transcripts', async () => {
    const { meetings, dir } = world();
    const own = path.join(dir, 'own');
    const { mkdirSync, utimesSync } = await import('node:fs');
    mkdirSync(path.join(own, 'pieces-abc'), { recursive: true });
    mkdirSync(path.join(own, 'old'));
    mkdirSync(path.join(own, 'new'));
    const twoDays = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
    utimesSync(path.join(own, 'old'), twoDays, twoDays);
    await meetings.sweep();
    assert.deepEqual(readdirSync(own), ['new']);
  });
});
