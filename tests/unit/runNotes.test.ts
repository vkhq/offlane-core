import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, test } from 'node:test';

import {
  NOTE_AFTER_MS,
  type NoteWindow,
  RunNotes,
} from '../../main/launcher/service/notify';

describe('notifications of runs', () => {
  function make(state = { wanted: true }) {
    const made: (EventEmitter & {
      title: string;
      buttons: readonly string[];
      shows: number;
    })[] = [];
    const calls: unknown[] = [];
    const notes = new RunNotes({
      wanted: () => state.wanted,
      make: ({ title, buttons }) => {
        const note = Object.assign(new EventEmitter(), {
          title,
          buttons,
          shows: 0,
          show() {
            this.shows += 1;
          },
        });
        made.push(note);
        return note as unknown as NoteWindow;
      },
      open: () => calls.push('open'),
      reveal: (files) => calls.push(['reveal', files]),
      copy: (files) => calls.push(['copy', files]),
      log: (_message, error) => calls.push(['log', error]),
    });
    const end = (more: { outputs?: string[]; ms?: number } = {}) =>
      notes.ended({
        title: 'Muted a.mov',
        body: 'Saved as a-muted.mov.',
        outputs: ['/out/a-muted.mov'],
        ms: NOTE_AFTER_MS,
        ...more,
      });
    return { made, calls, end, state };
  }

  test('one for a run that took a while, if wanted', () => {
    const { made, end, state } = make();
    end();
    assert.deepEqual(
      made.map(({ title, buttons, shows }) => [title, buttons, shows]),
      [['Muted a.mov', ['Show in Finder', 'Copy'], 1]],
    );
    end({ ms: NOTE_AFTER_MS - 1 });
    state.wanted = false;
    end();
    assert.equal(made.length, 1);
  });

  test('one that failed has no buttons', () => {
    const { made, end } = make();
    end({ outputs: [] });
    assert.deepEqual(made[0].buttons, []);
  });

  test('clicked it opens the launcher; its buttons show and copy', () => {
    const { made, calls, end } = make();
    end();
    made[0].emit('click');
    end();
    made[1].emit('action', { actionIndex: 0 });
    end();
    made[2].emit('action', { actionIndex: 1 });
    assert.deepEqual(calls, [
      'open',
      ['reveal', ['/out/a-muted.mov']],
      ['copy', ['/out/a-muted.mov']],
    ]);
  });

  test('where macOS refuses, it is logged once, not for each run', () => {
    const { made, calls, end } = make();
    end();
    end();
    for (const note of made) note.emit('failed', {}, 'not allowed');
    assert.deepEqual(calls, [['log', 'not allowed']]);
  });
});
