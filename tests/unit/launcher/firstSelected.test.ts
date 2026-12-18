// SPDX-License-Identifier: GPL-3.0-or-later
// The row the launcher selects to begin with, and once the selected row goes:
// with nothing typed, only a row whose ↵ opens or shows something, or none
// at all; what is typed is answered as it always was. And every command is
// marked as one that opens or shows, or one that acts.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { RECORD_COMMANDS } from '../../../shared/capture/recording';
import { CAPTURE_COMMANDS } from '../../../shared/capture/types';
import { COMMAND_MARKS } from '../../../shared/launcher/commandMarks';
import { APP_COMMANDS } from '../../../shared/launcher/commands';
import {
  firstSelected,
  NOTHING_SELECTED,
  safeFirstRow,
  selectedAfter,
} from '../../../shared/launcher/finished';
import { SYSTEM_COMMANDS } from '../../../shared/launcher/systemCommands';
import type {
  ActionId,
  LauncherItem,
  Source,
} from '../../../shared/launcher/types';
import {
  WINDOW_COMMANDS,
  WINDOW_MORE_COMMANDS,
} from '../../../shared/windows/commands';

const row = (
  id: string,
  source: Source,
  enter: ActionId,
  fresh = false,
): LauncherItem => ({
  id,
  source,
  title: id,
  ...(fresh && { fresh: true as const }),
  actions: [enter],
});

const command = (id: string) => row(id, 'command', 'run');
const capture = command('command:capture-screen');
const record = command('command:record-area');
const sleepDisplays = command('command:system-sleep-displays');
const history = command('command:history');
const seenRun = row('run:r0', 'run', 'open');
const freshRun = row('run:r1', 'run', 'open', true);
const safari = row('app:/Applications/Safari.app', 'app', 'open');
const notes = row('app:/Applications/Notes.app', 'app', 'open');
const script = row('script:/Users/someone/tidy.sh', 'script', 'run');

describe('each command’s mark', () => {
  test('every command has one, and none is left over', () => {
    const ids = APP_COMMANDS.map(({ id }) => id);
    for (const id of ids) {
      assert.ok(Object.hasOwn(COMMAND_MARKS, id), `${id} has no mark`);
    }
    assert.deepEqual(Object.keys(COMMAND_MARKS).sort(), [...ids].sort());
  });

  test('those that act by themselves are never marked as showing', () => {
    const acting = [
      ...CAPTURE_COMMANDS,
      ...RECORD_COMMANDS,
      ...SYSTEM_COMMANDS,
      ...WINDOW_COMMANDS,
      ...WINDOW_MORE_COMMANDS,
    ].map(({ id }) => id);
    for (const id of [
      ...acting,
      'command:copy-screen-text',
      'command:pick-colour',
      'command:mute-microphones',
      'command:unmute-microphones',
      'command:next-output',
      'command:dismiss-notifications',
      'command:wipe-down-lock',
      'command:paste-plain-text',
      'command:keep-open',
    ]) {
      assert.equal(COMMAND_MARKS[id as keyof typeof COMMAND_MARKS], 'acts', id);
    }
  });

  test('those that open a view are', () => {
    for (const id of [
      'command:history',
      'command:clipboard-history',
      'command:search-windows',
      'command:screenshot-finder',
    ] as const) {
      assert.equal(COMMAND_MARKS[id], 'shows', id);
    }
  });
});

describe('a row that may be selected first', () => {
  test('an app, a file or folder, a tool, a pane, or a command that shows', () => {
    for (const item of [
      safari,
      row('file:/Users/someone/a.pdf', 'file', 'open'),
      row('output:/Users/someone/Movies/a.mov', 'output', 'open'),
      row('tool:compress-video', 'tool', 'open'),
      row('setting:com.apple.Displays', 'setting', 'open'),
      history,
      freshRun,
    ]) {
      assert.equal(safeFirstRow(item), true, item.id);
    }
  });

  test('not one that acts, nor a run seen, nor a row of another source', () => {
    for (const item of [
      capture,
      record,
      sleepDisplays,
      command('command:window-left-half'),
      command('command:made-while-running'),
      seenRun,
      script,
      row('clip:c1', 'clip', 'paste-clip'),
      row('quicklink:q1', 'quicklink', 'open'),
      // An app whose ↵ does something other than open it.
      row('app:/Applications/Odd.app', 'app', 'quit-app'),
      // A command marked as showing, given another ↵.
      row('command:history', 'command', 'delete'),
    ]) {
      assert.equal(safeFirstRow(item), false, item.id);
    }
  });
});

describe('the row selected to begin with', () => {
  test('nothing typed: past whatever acts at the top', () => {
    assert.equal(
      firstSelected([capture, record, sleepDisplays, script, safari]),
      4,
    );
    assert.equal(firstSelected([capture, history], ''), 1);
    assert.equal(firstSelected([capture, history], '  '), 1);
  });

  test('nothing typed: a fresh run, else past seen runs and captures', () => {
    assert.equal(firstSelected([freshRun, capture, safari]), 0);
    assert.equal(firstSelected([seenRun, capture, safari]), 2);
  });

  test('nothing typed, and none may be: nothing selected', () => {
    assert.equal(
      firstSelected([seenRun, capture, record, script]),
      NOTHING_SELECTED,
    );
    assert.equal(firstSelected([]), NOTHING_SELECTED);
  });

  test('typed: as it always was, a capture at the top included', () => {
    assert.equal(firstSelected([capture, safari], 'capture'), 0);
    assert.equal(firstSelected([seenRun, capture, safari], 'cap'), 1);
    assert.equal(firstSelected([seenRun], 'cap'), 0);
  });

  test('something held, nothing typed: as it always was', () => {
    const action = row('held:compress', 'held', 'run');
    assert.equal(firstSelected([action, capture], '', true), 0);
    assert.equal(firstSelected([seenRun, action], '', true), 1);
    assert.equal(selectedAfter([action, safari], 'held:gone', '', true), 0);
  });
});

describe('the row selected once the selected one goes', () => {
  test('one still there stays selected, wherever it moved', () => {
    assert.equal(selectedAfter([capture, notes, safari], safari.id), 2);
    // Even one that acts, which the person chose.
    assert.equal(selectedAfter([safari, capture], capture.id), 1);
  });

  test('hidden: the next by the same rule, never what acts', () => {
    // Safari was selected, past the capture, and is hidden.
    assert.equal(selectedAfter([capture, notes], safari.id), 1);
    assert.equal(selectedAfter([capture, record], safari.id), NOTHING_SELECTED);
  });

  test('ranked away: the same', () => {
    assert.equal(selectedAfter([capture, sleepDisplays, notes], safari.id), 2);
    assert.equal(selectedAfter([capture, notes], null), 1);
  });

  test('typed: the first row, as before', () => {
    assert.equal(selectedAfter([capture, notes], safari.id, 'no'), 0);
  });
});
