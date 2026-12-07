// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import { WalkthroughFeature } from '../../src/launcher/features/walkthrough';
import { LauncherStore } from '../../src/launcher/store';
import type { PermissionRow } from '../../shared/launcher/permissions';
import {
  afterStep,
  afterTry,
  newWalkthrough,
  readWalkthrough,
  showsWalkthrough,
  skipped,
  startingWalkthrough,
  type Walkthrough,
  type WalkthroughKept,
  walkthroughView,
} from '../../shared/launcher/walkthrough';

const dir = mkdtempSync(path.join(tmpdir(), 'launcher-walkthrough-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const newFile = () => path.join(dir, `launcher-${++n}.json`);

/** Written before their folder goes. */
const stores: LauncherStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.flush();
});

function make({ filePath = newFile(), hidden = false } = {}) {
  const store = new LauncherStore(filePath, () => 1);
  stores.push(store);
  let accessibility: PermissionRow['state'] = 'denied';
  const told: (Walkthrough | null)[] = [];
  const walkthrough = new WalkthroughFeature({
    store,
    hidden,
    accessibility: () => accessibility,
    changed: (view) => told.push(view),
  });
  return {
    store,
    walkthrough,
    told,
    filePath,
    allow: () => {
      accessibility = 'granted';
    },
  };
}

describe('the first-run walkthrough, decided', () => {
  test('it shows until it is done, and never in hidden mode', () => {
    const kept = newWalkthrough();
    assert.equal(showsWalkthrough({ kept, hidden: false }), true);
    assert.equal(showsWalkthrough({ kept, hidden: true }), false);
    assert.equal(
      showsWalkthrough({ kept: { ...kept, done: true }, hidden: false }),
      false,
    );
  });

  test('each button moves one step on, and the last one ends it', () => {
    let kept = newWalkthrough();
    kept = afterStep(kept, 'hotkey');
    assert.equal(kept.step, 'accessibility');
    kept = afterStep(kept, 'accessibility');
    assert.equal(kept.step, 'try');
    assert.equal(kept.done, false);
    kept = afterStep(kept, 'try');
    assert.equal(kept.done, true);
  });

  test('a press for a step it has left changes nothing', () => {
    const kept = afterStep(newWalkthrough(), 'hotkey');
    assert.deepEqual(afterStep(kept, 'hotkey'), kept);
    assert.deepEqual(afterStep(kept, 'try'), kept);
    const done = skipped(kept);
    assert.deepEqual(afterStep(done, 'accessibility'), done);
  });

  test('skipping marks it done from any step', () => {
    assert.equal(skipped(newWalkthrough()).done, true);
    assert.equal(skipped(afterStep(newWalkthrough(), 'hotkey')).done, true);
  });

  test('a thing tried counts only at the last step, and only once', () => {
    const early = afterTry(newWalkthrough(), 'app');
    assert.deepEqual(early.tried, []);
    let kept: WalkthroughKept = { ...newWalkthrough(), step: 'try' };
    kept = afterTry(kept, 'tool');
    kept = afterTry(kept, 'app');
    kept = afterTry(kept, 'tool');
    // In the order they are listed, and still showing.
    assert.deepEqual(kept.tried, ['app', 'tool']);
    kept = afterTry(kept, 'sum');
    assert.deepEqual(kept.tried, ['app', 'sum', 'tool']);
    assert.equal(kept.done, false);
    assert.deepEqual(afterTry(skipped(kept), 'app').tried, kept.tried);
  });

  test('the hotkey step shows the hotkey and how to free ⌘Space', () => {
    const view = walkthroughView({
      kept: newWalkthrough(),
      hidden: false,
      hotkey: 'Alt+Space',
      accessibility: 'denied',
    });
    assert.equal(view?.step, 'hotkey');
    assert.equal(view?.number, 1);
    assert.equal(view?.count, 3);
    assert.equal(view?.hotkey?.shown, '⌥Space');
    assert.match(view?.detail ?? '', /^⌥Space /);
    assert.equal(view?.hotkey?.freeing.steps.length, 3);
    assert.match(
      view?.hotkey?.freeing.steps.join(' ') ?? '',
      /System Settings/,
    );
    assert.equal(view?.next, 'Continue');
    assert.equal(view?.skip, 'Skip');
    assert.equal(view?.accessibility, undefined);
    assert.equal(view?.tries, undefined);
  });

  test('the Accessibility step says how macOS stands', () => {
    const kept = afterStep(newWalkthrough(), 'hotkey');
    const at = (accessibility: PermissionRow['state']) =>
      walkthroughView({
        kept,
        hidden: false,
        hotkey: 'Alt+Space',
        accessibility,
      });
    assert.equal(at('denied')?.accessibility, 'denied');
    assert.match(at('denied')?.detail ?? '', /only copied/);
    assert.equal(at('granted')?.accessibility, 'granted');
    assert.match(at('granted')?.detail ?? '', /is allowed/);
    assert.equal(at('granted')?.number, 2);
  });

  test('the last step lists the three things, ticked as they are done', () => {
    const view = walkthroughView({
      kept: { done: false, step: 'try', tried: ['sum'] },
      hidden: false,
      hotkey: 'Alt+Space',
      accessibility: 'granted',
    });
    assert.deepEqual(
      view?.tries?.map(({ id, done }) => [id, done]),
      [
        ['app', false],
        ['sum', true],
        ['tool', false],
      ],
    );
    assert.equal(view?.next, 'Done');
  });

  test('nothing is drawn once done, or in hidden mode', () => {
    const facts = { hotkey: 'Alt+Space', accessibility: 'denied' as const };
    assert.equal(
      walkthroughView({ kept: newWalkthrough(), hidden: true, ...facts }),
      null,
    );
    assert.equal(
      walkthroughView({
        kept: skipped(newWalkthrough()),
        hidden: false,
        ...facts,
      }),
      null,
    );
  });

  test('a launcher opened before starts with it done', () => {
    assert.equal(startingWalkthrough(0).done, false);
    assert.equal(startingWalkthrough(3).done, true);
  });

  test('what was kept is read back with care', () => {
    assert.equal(readWalkthrough(undefined), null);
    assert.equal(readWalkthrough('done'), null);
    assert.equal(readWalkthrough({ step: 'try' }), null);
    assert.deepEqual(
      readWalkthrough({
        done: false,
        step: 'finish',
        tried: ['tool', 'tool', 'everything', 'app'],
      }),
      { done: false, step: 'hotkey', tried: ['app', 'tool'] },
    );
    assert.deepEqual(readWalkthrough({ done: true, step: 'try', tried: 7 }), {
      done: true,
      step: 'try',
      tried: [],
    });
  });
});

describe('the first-run walkthrough, kept', () => {
  test('shown once: walked through to the end, it never comes back', () => {
    const { walkthrough, filePath, store } = make();
    assert.equal(walkthrough.state()?.step, 'hotkey');
    assert.equal(walkthrough.next('hotkey')?.step, 'accessibility');
    assert.equal(walkthrough.next('accessibility')?.step, 'try');
    assert.equal(walkthrough.next('try'), null);
    assert.equal(walkthrough.state(), null);
    store.flush();
    assert.equal(make({ filePath }).walkthrough.state(), null);
  });

  test('closed part of the way, it comes back at the step it was at', () => {
    const { walkthrough, filePath, store } = make();
    walkthrough.next('hotkey');
    store.flush();
    assert.equal(make({ filePath }).walkthrough.state()?.step, 'accessibility');
  });

  test('skipping marks it done, at once and after a restart', () => {
    const { walkthrough, filePath, store } = make();
    walkthrough.skip();
    assert.equal(walkthrough.state(), null);
    assert.equal(store.walkthrough().done, true);
    assert.equal(make({ filePath }).walkthrough.state(), null);
    // Nothing brings it back.
    assert.equal(walkthrough.next('hotkey'), null);
    walkthrough.tried('app');
    assert.equal(walkthrough.state(), null);
  });

  test('a late second press of a button moves it no further', () => {
    const { walkthrough } = make();
    walkthrough.next('hotkey');
    assert.equal(walkthrough.next('hotkey')?.step, 'accessibility');
  });

  test('never shown in hidden test mode, and nothing is kept there', () => {
    const { walkthrough, store, told } = make({ hidden: true });
    assert.equal(walkthrough.state(), null);
    assert.equal(walkthrough.next('hotkey'), null);
    walkthrough.tried('app');
    walkthrough.skip();
    assert.deepEqual(store.walkthrough(), newWalkthrough());
    assert.deepEqual(told, []);
  });

  test('the three things are ticked as they are done, and the panel told', () => {
    const { walkthrough, told } = make();
    // Not yet asked for: opening an app now isn't counted.
    walkthrough.tried('app');
    assert.equal(told.length, 0);
    walkthrough.next('hotkey');
    walkthrough.next('accessibility');
    walkthrough.tried('sum');
    walkthrough.tried('sum');
    assert.equal(told.length, 1);
    assert.deepEqual(
      told[0]?.tries?.map(({ done }) => done),
      [false, true, false],
    );
    walkthrough.tried('app');
    walkthrough.tried('tool');
    assert.deepEqual(
      walkthrough.state()?.tries?.map(({ done }) => done),
      [true, true, true],
    );
    // Still there, all ticked, until its button is pressed.
    assert.equal(walkthrough.next('try'), null);
  });

  test('the step shows the hotkey and Accessibility as they are now', () => {
    const { walkthrough, store, allow } = make();
    store.setSettings({ hotkey: 'Command+Space' });
    assert.equal(walkthrough.state()?.hotkey?.shown, '⌘Space');
    assert.equal(walkthrough.next('hotkey')?.accessibility, 'denied');
    allow();
    assert.equal(walkthrough.state()?.accessibility, 'granted');
  });

  test('someone who used the launcher before it existed isn’t shown it', () => {
    const filePath = newFile();
    writeFileSync(
      filePath,
      JSON.stringify({ v: 1, hints: { done: [], opens: 4 } }),
    );
    assert.equal(make({ filePath }).walkthrough.state(), null);
    // A file that never saw the launcher open is a first run.
    const fresh = newFile();
    writeFileSync(
      fresh,
      JSON.stringify({ v: 1, hints: { done: [], opens: 0 } }),
    );
    assert.equal(make({ filePath: fresh }).walkthrough.state()?.step, 'hotkey');
  });

  test('a file that was meddled with starts it safely', () => {
    const filePath = newFile();
    writeFileSync(
      filePath,
      JSON.stringify({
        v: 1,
        walkthrough: { done: false, step: '../etc', tried: [{}, 'sum'] },
      }),
    );
    const { store } = make({ filePath });
    assert.deepEqual(store.walkthrough(), {
      done: false,
      step: 'hotkey',
      tried: ['sum'],
    });
  });

  test('forgetting everything shows it again; forgetting use doesn’t', () => {
    const { walkthrough, store } = make();
    walkthrough.skip();
    store.clearLearning();
    assert.equal(walkthrough.state(), null);
    store.reset();
    assert.equal(walkthrough.state()?.step, 'hotkey');
  });
});
