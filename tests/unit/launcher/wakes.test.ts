// SPDX-License-Identifier: GPL-3.0-or-later
// Why Did My Mac Wake: the wakes in macOS's power log, newest first, by
// day, each reason in plain words only where macOS's are plain. No program
// is run: the log is a fixed text, laid out as `pmset -g log` prints it.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { ViewPatch } from '../../../shared/launcher/views';
import { readWakes, wakeReason, wakeRows } from '../../../shared/system/wakes';
import { CARDS } from '../../../src/launcher/system/cards';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import { ReadList } from '../../../src/launcher/system/readList';
import { wakesFeature } from '../../../src/launcher/system/wakes';
import { Views } from '../../../src/launcher/views';

const LOG = [
  'Time stamp                Domain              \tMessage                                                                         \tDuration  \tDelay',
  '==========                ======              \t=======                                                                         \t========  \t=====',
  '2026-12-11 08:00:00 +0000 Wake                \tWake from Deep Idle [CDNVA] : due to EC.LidOpen/Lid Open Using BATT (Charge:76%)\t          ',
  "2026-12-12 23:00:00 +0000 Sleep               \tEntering Sleep state due to 'Idle Sleep':TCPKeepAlive=active Using AC (Charge:100%)\t55 secs   ",
  '2026-12-13 01:12:31 +0000 DarkWake            \tDarkWake from Deep Idle [CDN] : due to EC.ARPT/ Using AC (Charge:100%)\t2 secs    ',
  '2026-12-13 01:12:40 +0000 DarkWake            \tDarkWake from Deep Idle [CDN] : due to RTC/Maintenance Using AC (Charge:100%)\t13 secs   ',
  '2026-12-13 03:30:00 +0100 DarkWake            \tDarkWake from Deep Idle [CDN] : due to NUB.SPMISw3IRQ handler/ Using AC (Charge:100%)\t4 secs    ',
  '2026-12-13 07:45:10 +0000 DarkWake            \tDarkWake to FullWake from Deep Idle [CDNVA] : due to UserActivity Assertion/HID Activity Tickle Using AC (Charge:100%)\t          ',
  '2026-12-13 07:45:10 +0000 Wake Requests       \t[*process=mDNSResponder request=Maintenance deltaSecs=7200]',
  'not a line at all',
].join('\n');

const NOW = Date.UTC(2026, 11, 13, 9, 0, 0);

describe('the power log', () => {
  test('its wakes in the last day, newest first', () => {
    const wakes = readWakes(LOG, NOW - 24 * 3_600_000);
    assert.deepEqual(wakes, [
      {
        at: Date.UTC(2026, 11, 13, 7, 45, 10),
        full: true,
        cause: 'UserActivity Assertion/HID Activity Tickle',
      },
      {
        at: Date.UTC(2026, 11, 13, 2, 30, 0),
        full: false,
        cause: 'NUB.SPMISw3IRQ handler/',
        seconds: 4,
      },
      {
        at: Date.UTC(2026, 11, 13, 1, 12, 40),
        full: false,
        cause: 'RTC/Maintenance',
        seconds: 13,
      },
      {
        at: Date.UTC(2026, 11, 13, 1, 12, 31),
        full: false,
        cause: 'EC.ARPT/',
        seconds: 2,
      },
    ]);
  });

  test('a reason in plain words only where it is plain', () => {
    assert.equal(wakeReason('EC.LidOpen/Lid Open'), 'The lid was opened');
    assert.equal(wakeReason('EC.ARPT/'), 'Wi-Fi woke it');
    assert.equal(
      wakeReason('RTC/Maintenance'),
      'macOS woke it to do its upkeep',
    );
    assert.equal(
      wakeReason('UserActivity Assertion/HID Activity Tickle'),
      'A key, the mouse or the trackpad was used',
    );
    assert.equal(
      wakeReason('NUB.SPMISw3IRQ handler/'),
      'macOS says “NUB.SPMISw3IRQ handler”',
    );
    assert.equal(wakeReason(''), 'macOS didn’t say why');
  });

  test('by day, two in one minute told apart by their seconds', () => {
    const wakes = readWakes(LOG, NOW - 24 * 3_600_000);
    const days = wakeRows(wakes, NOW, 'UTC', 'en-GB');
    assert.deepEqual(days, [
      {
        day: 'Today',
        rows: [
          {
            title: '07:45 · A key, the mouse or the trackpad was used',
            subtitle: 'Woke up',
          },
          {
            title: '02:30 · macOS says “NUB.SPMISw3IRQ handler”',
            subtitle: 'Woke briefly, screen off, for 4 s',
          },
          {
            title: '01:12:40 · macOS woke it to do its upkeep',
            subtitle: 'Woke briefly, screen off, for 13 s',
          },
          {
            title: '01:12:31 · Wi-Fi woke it',
            subtitle: 'Woke briefly, screen off, for 2 s',
          },
        ],
      },
    ]);
    const older = wakeRows(readWakes(LOG, 0), NOW, 'UTC', 'en-GB');
    assert.deepEqual(
      older.map(({ day }) => day),
      ['Today', 'Friday 11 December'],
    );
  });
});

describe('the row', () => {
  test('nothing is read until it is run, then the list follows', async () => {
    const patches: ViewPatch[] = [];
    const list = new ReadList({
      views: new Views((patch) => patches.push(patch)),
      byHand: 'No',
    });
    let read = 0;
    const feature = wakesFeature({
      readLog: async () => {
        read += 1;
        return LOG;
      },
      now: () => NOW,
      timeZone: () => 'UTC',
      locale: () => 'en-GB',
      copy: () => ({ kind: 'done', hide: true }),
      list,
    });
    const match = readPhrase(CARDS, 'why did my mac wake up');
    assert.equal(match?.card, 'why-wake');
    const [row] = feature.rows(match);
    assert.equal(row.command, 'pmset -g log');
    assert.equal(read, 0);
    const pushed = await feature.run(
      { action: 'run' } as PhraseRun,
      match,
      row,
    );
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'list');
    assert.equal(
      pushed.view.sections[0].items[0].title,
      'Reading the power log…',
    );
    await list.settled();
    assert.equal(read, 1);
    const patch = patches[0];
    assert.ok(patch.op === 'set-items');
    assert.equal(patch.payload[0].title, 'Today');
    assert.equal(patch.payload[0].items.length, 4);
  });
});
