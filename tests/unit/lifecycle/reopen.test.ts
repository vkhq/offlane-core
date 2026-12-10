// SPDX-License-Identifier: GPL-3.0-or-later
// What macOS asks of Offlane through the core: passed to the app when it
// follows `app:open`, or kept in order while the app is started, at most
// once in 10 s; what is kept is bounded, dropped after 60 s, and checked as
// untrusted; once the core is stopping, all of it is ignored. The app is
// started as itself: the core's binary less the core's own arguments, and
// never as launchd's agent.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { AppOpenRequest } from '../../../shared/core/topics';
import { AGENT_LABEL } from '../../../src/lifecycle/login';
import {
  appCommand,
  appEnv,
  AppOpener,
  FILES_MAX,
  isFullPath,
  isOfflaneLink,
  LONGEST_LINK,
  PENDING_MAX,
  PENDING_MS,
  START_EVERY_MS,
} from '../../../src/lifecycle/reopen';

function opener(mayStart = true) {
  let clock = 5_000_000;
  let follows = false;
  const told: AppOpenRequest[] = [];
  const starts: number[] = [];
  const log: string[] = [];
  const it = new AppOpener({
    appFollows: () => follows,
    tell: (request) => void told.push(request),
    startApp: () => void starts.push(clock),
    mayStart,
    now: () => clock,
    log: (line) => void log.push(line),
  });
  return {
    it,
    told,
    starts,
    log,
    wait: (ms: number) => void (clock += ms),
    follow: (now = true) => {
      follows = now;
      it.followed();
    },
  };
}

describe('passing what macOS asks on to the app', () => {
  test('tells the app at once when it follows, starting nothing', () => {
    const o = opener();
    o.follow();
    o.it.reopen();
    o.it.link('offlane://a');
    o.it.files(['/x', '/y']);
    assert.deepEqual(o.told, [
      { kind: 'reopen' },
      { kind: 'link', url: 'offlane://a' },
      { kind: 'files', files: ['/x', '/y'] },
    ]);
    assert.deepEqual(o.starts, []);
    assert.deepEqual(o.it.pending, []);
  });

  test('starts the app at most once in 10 s, and again after', () => {
    const o = opener();
    o.it.reopen();
    o.it.link('offlane://a');
    o.wait(START_EVERY_MS - 1);
    o.it.files(['/x']);
    assert.equal(o.starts.length, 1);
    o.wait(1);
    o.it.reopen();
    assert.equal(o.starts.length, 2);
  });

  test('says it is starting the app for 10 s after it did, and never once stopping', () => {
    const o = opener();
    assert.equal(o.it.starting, false);
    o.it.reopen();
    assert.equal(o.it.starting, true);
    o.wait(START_EVERY_MS - 1);
    assert.equal(o.it.starting, true);
    o.wait(1);
    assert.equal(o.it.starting, false);
    o.it.link('offlane://a');
    assert.equal(o.it.starting, true);
    o.it.stop();
    assert.equal(o.it.starting, false);
    // One that may not start the app never is.
    const never = opener(false);
    never.it.reopen();
    assert.equal(never.it.starting, false);
  });

  test('keeps links and files in order, one reopen, and tells them once the app follows', () => {
    const o = opener();
    o.it.reopen();
    o.it.link('offlane://a');
    o.it.reopen();
    o.it.files(['/x']);
    o.it.link('offlane://b');
    // A client that isn't the app following tells nothing.
    o.follow(false);
    assert.deepEqual(o.told, []);
    o.follow();
    assert.deepEqual(o.told, [
      { kind: 'reopen' },
      { kind: 'link', url: 'offlane://a' },
      { kind: 'files', files: ['/x'] },
      { kind: 'link', url: 'offlane://b' },
    ]);
    assert.deepEqual(o.it.pending, []);
    o.follow();
    assert.equal(o.told.length, 4);
  });

  test('keeps at most its limit, dropping the oldest', () => {
    const o = opener();
    for (let n = 0; n < PENDING_MAX + 5; n += 1) o.it.link(`offlane://${n}`);
    const kept = o.it.pending;
    assert.equal(kept.length, PENDING_MAX);
    assert.deepEqual(kept[0], { kind: 'link', url: 'offlane://5' });
    assert.deepEqual(kept.at(-1), {
      kind: 'link',
      url: `offlane://${PENDING_MAX + 4}`,
    });
    assert.ok(o.log.some((line) => /dropped/.test(line)));
  });

  test('drops what waited longer than 60 s', () => {
    const o = opener();
    o.it.link('offlane://old');
    o.wait(PENDING_MS);
    o.it.link('offlane://newer');
    assert.equal(o.it.pending.length, 2);
    o.wait(1);
    assert.deepEqual(o.it.pending, [{ kind: 'link', url: 'offlane://newer' }]);
    o.wait(PENDING_MS);
    o.follow();
    assert.deepEqual(o.told, []);
  });

  test('once the core is stopping, nothing is kept, told or started', () => {
    for (const following of [false, true]) {
      const o = opener();
      o.it.link('offlane://before');
      assert.equal(o.starts.length, 1);
      o.follow(following);
      o.it.stop();
      o.it.stop();
      assert.equal(o.it.stopped, true);
      o.wait(START_EVERY_MS * 10);
      o.it.reopen();
      o.it.link('offlane://after');
      o.it.files(['/x']);
      assert.deepEqual(o.it.pending, []);
      // The app following now is told nothing that waited before the stop.
      o.follow();
      assert.equal(o.starts.length, 1);
      assert.deepEqual(
        o.told,
        following ? [{ kind: 'link', url: 'offlane://before' }] : [],
      );
      assert.ok(o.log.some((line) => /while its core stops/.test(line)));
    }
  });

  test('a core that may not start the app keeps what comes, and says so once', () => {
    const o = opener(false);
    o.it.reopen();
    o.it.link('offlane://a');
    assert.deepEqual(o.starts, []);
    assert.equal(o.log.filter((line) => /starts no app/.test(line)).length, 1);
    o.follow();
    assert.equal(o.told.length, 2);
  });

  test('checks links and files as untrusted', () => {
    const o = opener();
    o.follow();
    for (const url of [
      'https://example.com/',
      'file:///etc/passwd',
      'offlane://a\nb',
      `offlane://${'a'.repeat(LONGEST_LINK)}`,
      42,
      null,
    ]) {
      o.it.link(url);
    }
    o.it.files(['relative', '/ok', 7, '/bad\u0000', `/${'a'.repeat(1024)}`]);
    o.it.files([]);
    o.it.files(Array.from({ length: FILES_MAX + 3 }, (_, n) => `/f${n}`));
    assert.deepEqual(o.told[0], { kind: 'files', files: ['/ok'] });
    assert.equal(o.told.length, 2);
    assert.equal((o.told[1] as { files: string[] }).files.length, FILES_MAX);
    assert.ok(isOfflaneLink('OFFLANE://Tool'));
    assert.ok(!isFullPath('~/a'));
  });

  test('passes a page on at once when the app follows', () => {
    const o = opener();
    o.follow();
    o.it.page({ path: '/history', from: 'Safari' });
    assert.deepEqual(o.told, [
      { kind: 'page', request: { path: '/history', from: 'Safari' } },
    ]);
    assert.deepEqual(o.starts, []);
  });

  test('keeps each page and starts the app, then tells them once it follows', () => {
    const o = opener();
    const first = { path: '/video-to-gif', items: [], values: { fps: 10 } };
    const second = { path: '/history' };
    o.it.page(first);
    o.it.page(second);
    // Two pages are two, never merged as two reopens are.
    o.it.page(second);
    assert.equal(o.starts.length, 1);
    assert.deepEqual(o.told, []);
    assert.equal(o.it.pending.length, 3);
    o.follow();
    assert.deepEqual(o.told, [
      { kind: 'page', request: first },
      { kind: 'page', request: second },
      { kind: 'page', request: second },
    ]);
    assert.deepEqual(o.it.pending, []);
  });

  test('drops a page that waited longer than 60 s', () => {
    const o = opener();
    o.it.page({ path: '/history' });
    o.wait(PENDING_MS + 1);
    o.follow();
    assert.deepEqual(o.told, []);
    // And once the core is stopping, a page is neither kept nor told.
    o.it.stop();
    o.it.page({ path: '/settings' });
    assert.deepEqual(o.told, []);
    assert.deepEqual(o.it.pending, []);
  });

  test('a tell that throws is noted, and the rest are still told', () => {
    let calls = 0;
    const log: string[] = [];
    const it = new AppOpener({
      appFollows: () => true,
      tell: () => {
        calls += 1;
        throw new Error('gone');
      },
      startApp: () => {},
      mayStart: true,
      now: () => 0,
      log: (line) => void log.push(line),
    });
    it.reopen();
    it.link('offlane://a');
    assert.equal(calls, 2);
    assert.equal(log.length, 2);
  });
});

describe('starting the app from the core', () => {
  test('is the same binary less the core’s own arguments', () => {
    assert.deepEqual(
      appCommand('/A/Offlane.app/Contents/MacOS/Offlane', [
        '/A/Offlane.app/Contents/MacOS/Offlane',
        '--core',
        '--login',
      ]),
      { file: '/A/Offlane.app/Contents/MacOS/Offlane', args: [] },
    );
    assert.deepEqual(
      appCommand('/x/Electron', ['/x/Electron', '.', '--core']),
      {
        file: '/x/Electron',
        args: ['.'],
      },
    );
  });

  test('never carries launchd’s name for the core’s agent', () => {
    assert.deepEqual(appEnv({ XPC_SERVICE_NAME: AGENT_LABEL, HOME: '/h' }), {
      HOME: '/h',
    });
    assert.deepEqual(appEnv({ XPC_SERVICE_NAME: '0', HOME: '/h' }), {
      XPC_SERVICE_NAME: '0',
      HOME: '/h',
    });
  });
});
