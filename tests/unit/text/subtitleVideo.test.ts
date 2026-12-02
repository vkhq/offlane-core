// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type SubtitleRuns,
  videoUnderSubtitles,
} from '../../../shared/text/subtitleVideo';

/** A finished run: its tool, what it read first, what it wrote, and the
 *  file its times are from, as the queue would say. */
type Run = {
  id: string;
  toolId: string;
  input: string;
  outputs: string[];
  source?: string;
};

const runsOf = (runs: Run[]): SubtitleRuns => ({
  madeBy: (file) => {
    const run = runs.find((one) => one.outputs.includes(file));
    return run && { id: run.id, toolId: run.toolId };
  },
  sourceOf: (id) => runs.find((one) => one.id === id)?.source,
  inputOf: (file) => runs.find((one) => one.outputs.includes(file))?.input,
});

const transcript: Run = {
  id: 't',
  toolId: 'transcribe',
  input: '/Users/a/talk.mov',
  outputs: ['/Users/a/talk.srt'],
  source: '/Users/a/talk.mov',
};
const translation: Run = {
  id: 'f',
  toolId: 'translate',
  input: '/Users/a/talk.srt',
  outputs: ['/Users/a/talk-fr.srt'],
};
const any = () => true;

describe('the video under a subtitle file', () => {
  test('a transcript’s own video', () => {
    assert.equal(
      videoUnderSubtitles('/Users/a/talk.srt', runsOf([transcript]), any),
      '/Users/a/talk.mov',
    );
  });

  test('through a translation, and a translation of that', () => {
    const again: Run = {
      id: 'g',
      toolId: 'translate',
      input: '/Users/a/talk-fr.srt',
      outputs: ['/Users/a/talk-fr-de.vtt'],
    };
    const runs = runsOf([transcript, translation, again]);
    assert.equal(
      videoUnderSubtitles('/Users/a/talk-fr.srt', runs, any),
      '/Users/a/talk.mov',
    );
    assert.equal(
      videoUnderSubtitles('/Users/a/talk-fr-de.vtt', runs, any),
      '/Users/a/talk.mov',
    );
  });

  test('none for a transcript of a sound', () => {
    const heard = {
      ...transcript,
      input: '/Users/a/memo.m4a',
      source: '/Users/a/memo.m4a',
    };
    assert.equal(
      videoUnderSubtitles('/Users/a/talk.srt', runsOf([heard]), any),
      null,
    );
  });

  test('none for subtitles no run made, or for what isn’t subtitles', () => {
    const runs = runsOf([transcript, translation]);
    assert.equal(videoUnderSubtitles('/Users/a/own.srt', runs, any), null);
    assert.equal(videoUnderSubtitles('/Users/a/talk.mov', runs, any), null);
    const plain = { ...transcript, outputs: ['/Users/a/talk.txt'] };
    assert.equal(
      videoUnderSubtitles('/Users/a/talk.txt', runsOf([plain]), any),
      null,
    );
  });

  test('a translation of subtitles dropped in has no video', () => {
    const dropped = { ...translation, input: '/Users/a/own.srt' };
    assert.equal(
      videoUnderSubtitles('/Users/a/talk-fr.srt', runsOf([dropped]), any),
      null,
    );
  });

  test('only through tools that keep the times', () => {
    const other: Run = {
      id: 'x',
      toolId: 'batch-rename',
      input: '/Users/a/talk.srt',
      outputs: ['/Users/a/renamed.srt'],
    };
    assert.equal(
      videoUnderSubtitles(
        '/Users/a/renamed.srt',
        runsOf([transcript, other]),
        any,
      ),
      null,
    );
  });

  test('every run on the way must be one the page may read', () => {
    const runs = runsOf([transcript, translation]);
    assert.equal(
      videoUnderSubtitles('/Users/a/talk-fr.srt', runs, (id) => id === 'f'),
      null,
    );
    assert.equal(
      videoUnderSubtitles('/Users/a/talk-fr.srt', runs, (id) => id === 't'),
      null,
    );
  });

  test('a loop in the records ends', () => {
    const loop: Run = {
      id: 'l',
      toolId: 'translate',
      input: '/Users/a/a.srt',
      outputs: ['/Users/a/a.srt'],
    };
    assert.equal(
      videoUnderSubtitles('/Users/a/a.srt', runsOf([loop]), any),
      null,
    );
  });
});
