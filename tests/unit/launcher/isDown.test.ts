// SPDX-License-Identifier: GPL-3.0-or-later
// Is It Down: only the host typed is asked, at its own secure address,
// once its row is run; curl reads no settings of the person's and follows
// no redirect; what it ends with says whose end it is. No program is run:
// the runner is a fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type PhraseMatch,
  readPhrase,
} from '../../../shared/launcher/systemPhrases';
import type { ViewPatch } from '../../../shared/launcher/views';
import {
  isDownProgram,
  isDownSaid,
  readIsDown,
} from '../../../shared/system/isDown';
import { CARDS } from '../../../src/launcher/system/cards';
import { isDownFeature } from '../../../src/launcher/system/isDown';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import type { RunProgram } from '../../../src/system/processes';
import { Views } from '../../../src/launcher/views';

const read = (text: string): PhraseMatch => {
  const match = readPhrase(CARDS, text, 'en-GB');
  assert.ok(match, text);
  return match;
};

describe('the phrases', () => {
  test('a question about a host', () => {
    for (const text of [
      'is github.com down',
      'Is GitHub.com down?',
      'is example.com up',
      'is example.com down for everyone or just me',
      'example.com down',
      'down 1.1.1.1',
      'curl -I example.com',
    ]) {
      assert.equal(read(text).card, 'is-down', text);
    }
    assert.deepEqual(read('is GitHub.com down').blanks, { host: 'github.com' });
  });

  test('never an option, a path or anything a shell reads', () => {
    for (const text of [
      'is down',
      'is github down',
      'is -o /tmp/x example.com down',
      'is example.com; id down',
      'is https://example.com down',
      'curl example.com',
      'curl -I -o /tmp/x example.com',
    ]) {
      assert.notEqual(readPhrase(CARDS, text)?.card, 'is-down', text);
    }
  });
});

describe('the program', () => {
  test('curl by its full path, no settings read, the address last', () => {
    const { file, args } = isDownProgram('example.com');
    assert.equal(file, '/usr/bin/curl');
    assert.equal(args[0], '-q');
    assert.equal(args.at(-1), 'https://example.com/');
    assert.ok(!args.includes('-L'), 'no redirect is followed');
    assert.deepEqual(args.slice(args.indexOf('--proto'), -1), [
      '--proto',
      '=https',
    ]);
    assert.equal(isDownProgram('::1').args.at(-1), 'https://[::1]/');
  });

  test('what curl ends with says whose end it is', () => {
    assert.deepEqual(readIsDown('200 0.231\n', 0, true), {
      state: 'up',
      status: 200,
      seconds: 0.231,
    });
    assert.equal(readIsDown('301 0.1', 0, true).state, 'up');
    assert.equal(readIsDown('404 0.1', 0, true).state, 'up');
    assert.equal(readIsDown('200 4.5', 0, true).state, 'slow');
    assert.equal(readIsDown('503 0.2', 0, true).state, 'error');
    assert.equal(readIsDown('000 0.000', 6, true).state, 'no-name');
    assert.equal(readIsDown('000 0.01', 7, true).state, 'down');
    assert.equal(readIsDown('000 10.0', 28, true).state, 'down');
    assert.equal(readIsDown('000 0.3', 60, true).state, 'secure');
    assert.equal(readIsDown('000 0.3', 6, false).state, 'offline');
    assert.equal(readIsDown('', 2, true).state, 'unknown');
    // An answer is an answer, whatever the network looks like.
    assert.equal(readIsDown('200 0.2', 0, false).state, 'up');
  });

  test('said plainly', () => {
    assert.equal(
      isDownSaid('example.com', { state: 'up', status: 200, seconds: 0.231 })
        .text,
      'It answered in 0.23 s. If it doesn’t work for you, the problem is in your browser or your account, not the site.',
    );
    assert.equal(
      isDownSaid('example.com', { state: 'offline' }).title,
      'You’re Offline',
    );
  });
});

function setup(
  answer: () => Promise<{ stdout: string; code: number }>,
  online = true,
) {
  const ran: [string, readonly string[]][] = [];
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  const run: RunProgram = async (file, args, options) => {
    assert.ok(options.timeoutMs > 0 && options.maxBytes > 0);
    ran.push([file, args]);
    return answer();
  };
  let shown: Promise<void> = Promise.resolve();
  const feature = isDownFeature({
    run,
    online: () => online,
    views,
    shown: (done) => {
      shown = done;
    },
  });
  return { feature, ran, patches, views, shown: () => shown };
}

describe('the row', () => {
  test('nothing is asked to make it', () => {
    const { feature, ran } = setup(async () => ({ stdout: '', code: 0 }));
    const [row] = feature.rows(read('is example.com down'));
    assert.equal(row.title, 'Is example.com Down?');
    assert.equal(row.command, 'curl -sI https://example.com/');
    assert.deepEqual(ran, []);
  });

  test('run, a page says it is asking, then what came of it', async () => {
    const one = setup(async () => ({ stdout: '200 0.12', code: 0 }));
    const match = read('is example.com down');
    const [row] = one.feature.rows(match);
    const pushed = await one.feature.run(
      { action: 'run' } as PhraseRun,
      match,
      row,
    );
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'detail');
    assert.equal(pushed.view.markdown, 'Asking example.com…');
    await one.shown();
    assert.equal(one.ran.length, 1);
    const [patch] = one.patches;
    assert.ok(patch.op === 'replace' && patch.payload.type === 'detail');
    assert.equal(patch.payload.title, 'example.com Is Up');
    assert.deepEqual(patch.payload.metadata, [
      { label: 'Answer', value: '200' },
      { label: 'Took', value: '0.12 s' },
    ]);
  });

  test('an answer after the panel has hidden is dropped', async () => {
    const one = setup(async () => ({ stdout: '000 0', code: 7 }), false);
    const match = read('is example.com down');
    const [row] = one.feature.rows(match);
    await one.feature.run({ action: 'run' } as PhraseRun, match, row);
    one.views.clear();
    await one.shown();
    assert.deepEqual(one.patches, []);
  });

  test('curl that couldn’t run is said without its words', async () => {
    const one = setup(() => Promise.reject(new Error('curl didn’t finish')));
    const match = read('is example.com down');
    const [row] = one.feature.rows(match);
    await one.feature.run({ action: 'run' } as PhraseRun, match, row);
    await one.shown();
    const [patch] = one.patches;
    assert.ok(patch.op === 'replace' && patch.payload.type === 'detail');
    assert.equal(patch.payload.markdown, 'It couldn’t be asked just now.');
  });
});
