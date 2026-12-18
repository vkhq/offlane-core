// SPDX-License-Identifier: GPL-3.0-or-later
// The row the launcher selects to begin with: never a command that captures,
// records or acts on the screen while nothing is typed, nor a run already
// seen; what is typed is answered as it always was.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { RECORD_COMMANDS } from '../../../shared/capture/recording';
import { CAPTURE_COMMANDS } from '../../../shared/capture/types';
import { PICK_COLOUR_COMMAND } from '../../../shared/launcher/colourSampler';
import { firstSelected } from '../../../shared/launcher/finished';
import { isScreenCommand } from '../../../shared/launcher/screenCommands';
import { SCREEN_TEXT_COMMAND } from '../../../shared/launcher/screenText';
import type { LauncherItem, Source } from '../../../shared/launcher/types';

const row = (id: string, source: Source, fresh = false): LauncherItem => ({
  id,
  source,
  title: id,
  ...(fresh && { fresh: true as const }),
  actions: ['run'],
});

const capture = row('command:capture-screen', 'command');
const record = row('command:record-area', 'command');
const seenRun = row('run:r0', 'run');
const freshRun = row('run:r1', 'run', true);
const history = row('command:history', 'command');
const safari = row('app:/Applications/Safari.app', 'app');

describe('screen commands', () => {
  test('every capture, recording and screen reading is one', () => {
    for (const { id } of [
      ...CAPTURE_COMMANDS,
      ...RECORD_COMMANDS,
      SCREEN_TEXT_COMMAND,
      PICK_COLOUR_COMMAND,
    ]) {
      assert.equal(isScreenCommand({ id }), true, id);
    }
  });

  test('others are not, nor what only looks at captures already taken', () => {
    for (const id of [
      'command:history',
      'command:screenshot-finder',
      'command:search-recordings',
      'app:/Applications/Screenshot.app',
      'run:command:capture-area',
    ]) {
      assert.equal(isScreenCommand({ id }), false, id);
    }
  });
});

describe('the row selected to begin with', () => {
  test('nothing typed: past a capture at the top', () => {
    assert.equal(firstSelected([capture, record, history, safari]), 2);
    assert.equal(firstSelected([capture, history], ''), 1);
    assert.equal(firstSelected([capture, history], '  '), 1);
  });

  test('nothing typed: a fresh run, else past seen runs and captures', () => {
    assert.equal(firstSelected([freshRun, capture, history]), 0);
    assert.equal(firstSelected([seenRun, capture, history]), 2);
  });

  test('the first row when every row is one to pass over, or none', () => {
    assert.equal(firstSelected([seenRun, capture, record]), 0);
    assert.equal(firstSelected([]), 0);
  });

  test('typed: as it always was, a capture at the top included', () => {
    assert.equal(firstSelected([capture, history], 'capture'), 0);
    assert.equal(firstSelected([seenRun, capture, history], 'cap'), 1);
  });
});
