// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  nextFreeName,
  recipeValues,
  resultNames,
  runProgress,
  splitExtension,
} from '../../../shared/recipes/run';
import type { Options } from '../../../shared/tools';

const options = {
  quality: {
    kind: 'select',
    label: 'Quality',
    options: ['Low', 'High'],
    value: 'High',
  },
  muted: { kind: 'toggle', label: 'Muted', value: false },
  password: { kind: 'password', label: 'Password', value: '' },
} as unknown as Options;

test('a recipe holds only what differs from a tool’s defaults, never a password', () => {
  assert.deepEqual(
    recipeValues(options, {
      quality: 'Low',
      muted: false,
      password: 'secret',
      unknown: 1,
    }),
    { quality: 'Low' },
  );
});

test('names split at their extension', () => {
  assert.deepEqual(splitExtension('clip.mov'), { stem: 'clip', ext: '.mov' });
  assert.deepEqual(splitExtension('a.tar.gz'), { stem: 'a.tar', ext: '.gz' });
  assert.deepEqual(splitExtension('.hidden'), { stem: '.hidden', ext: '' });
  assert.deepEqual(splitExtension('notes'), { stem: 'notes', ext: '' });
});

test('results keep their names, or take the recipe’s with a number', () => {
  assert.deepEqual(resultNames(['a.pdf', 'b.png']), ['a.pdf', 'b.png']);
  assert.deepEqual(resultNames(['a.pdf'], 'Invoice'), ['Invoice.pdf']);
  assert.deepEqual(resultNames(['a.pdf', 'b.png'], 'Invoice'), [
    'Invoice 1.pdf',
    'Invoice 2.png',
  ]);
});

test('a name that is taken gets a number', () => {
  assert.equal(nextFreeName('clip.mp4', 1), 'clip.mp4');
  assert.equal(nextFreeName('clip.mp4', 2), 'clip (2).mp4');
  assert.equal(nextFreeName('notes', 3), 'notes (3)');
});

test('one progress across every step and file', () => {
  assert.equal(runProgress([], 2), 0);
  const going = { weight: 1, step: 0, jobs: [], ended: false };
  assert.equal(runProgress([going, going], 2), 0);
  // Half-way through the first of two steps on one of two files.
  assert.equal(runProgress([{ ...going, jobs: [50] }, going], 2), 13);
  // One file done; the other half-way down its two steps.
  assert.equal(
    runProgress(
      [
        { ...going, ended: true },
        { ...going, step: 1 },
      ],
      2,
    ),
    75,
  );
  // A join carries every file it took.
  assert.equal(
    runProgress(
      [
        { weight: 3, step: 1, jobs: [null], ended: false },
        { ...going, ended: true },
      ],
      2,
    ),
    63,
  );
});
