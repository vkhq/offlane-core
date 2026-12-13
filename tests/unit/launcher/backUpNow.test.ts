// SPDX-License-Identifier: GPL-3.0-or-later
// Back Up Now: what `tmutil status` and `tmutil destinationinfo` printed,
// read from fixed texts; what the row says; and the list, which starts or
// stops a backup only when pressed twice in the panel, never from a link,
// a hotkey, a script or an AI app, and stops reading once it is gone.
// tmutil is a fake: nothing here starts a backup.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import type { ListView, ViewPatch } from '../../../shared/launcher/views';
import type { EndFrom } from '../../../shared/system/endProcess';
import {
  backupMove,
  type BackupStatus,
  backupText,
  backupTitle,
  readBackupStatus,
  readDestinations,
  TM_SETTING,
} from '../../../shared/system/timeMachine';
import {
  BACKUP_BY_HAND,
  BackUpNow,
} from '../../../src/launcher/features/backUpNow';
import { CARDS } from '../../../src/launcher/system/cards';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { Views } from '../../../src/launcher/views';

const IDLE = `Backup session status:
{
    ClientID = "com.apple.backupd";
    Running = 0;
}
`;

const COPYING = `Backup session status:
{
    BackupPhase = Copying;
    ClientID = "com.apple.backupd";
    DateOfStateChange = "2026-12-13 10:00:00 +0000";
    DestinationID = "B1A2C3D4-0000-1111-2222-333344445555";
    Progress =     {
        Percent = "0.4231";
        TimeRemaining = 754;
        "_raw_totalBytes" = 1000000;
        bytes = 423100;
        totalBytes = 1000000;
    };
    Running = 1;
    Stopping = 0;
}
`;

const DESTINATIONS = `====================================================
Name          : Backup Disk
Kind          : Local
Mount Point   : /Volumes/Backup Disk
ID            : B1A2C3D4-0000-1111-2222-333344445555
====================================================
`;

describe('reading what tmutil printed', () => {
  test('a backup under way, with how far it has got', () => {
    assert.deepEqual(readBackupStatus(COPYING), {
      running: true,
      stopping: false,
      phase: 'Copying',
      share: 0.4231,
      left: 754,
    });
    assert.deepEqual(readBackupStatus(IDLE), {
      running: false,
      stopping: false,
      phase: null,
      share: null,
      left: null,
    });
    assert.equal(readBackupStatus('nothing here'), null);
  });

  test('the backup disks by name', () => {
    assert.deepEqual(readDestinations(DESTINATIONS), ['Backup Disk']);
    assert.deepEqual(
      readDestinations('tmutil: No destinations configured.'),
      [],
    );
  });

  test('what the row says', () => {
    const copying = readBackupStatus(COPYING) as BackupStatus;
    assert.equal(backupTitle(copying), 'Copying: 42%');
    assert.equal(
      backupText(copying, ['Backup Disk']),
      'About 13 min left · To Backup Disk',
    );
    const idle = readBackupStatus(IDLE) as BackupStatus;
    assert.equal(backupTitle(idle), 'Not Backing Up');
    assert.equal(backupText(idle, []), 'No backup disk is set up');
    assert.equal(backupMove(idle, ['Backup Disk']), 'start');
    assert.equal(backupMove(copying, ['Backup Disk']), 'stop');
    assert.equal(backupMove(idle, []), null);
    assert.equal(backupMove({ ...copying, stopping: true }, ['x']), null);
  });

  test('its phrases are read as its card', () => {
    for (const text of ['time machine', 'Back Up Now', 'tmutil status']) {
      assert.equal(readPhrase(CARDS, text, 'en-GB')?.card, 'back-up-now');
    }
  });
});

function setup() {
  let status = readBackupStatus(IDLE);
  const runs: string[][] = [];
  const opened: string[] = [];
  const patches: ViewPatch[] = [];
  let reads = 0;
  let waits = 0;
  let release: () => void = () => {};
  const list = new BackUpNow({
    status: async () => {
      reads += 1;
      return status;
    },
    destinations: async () => ['Backup Disk'],
    tmutil: async (args) => {
      runs.push([...args]);
      if (args[0] === 'startbackup') status = readBackupStatus(COPYING);
      return true;
    },
    openSetting: async (url) => {
      opened.push(url);
      return { kind: 'done', hide: true };
    },
    views: new Views((patch) => patches.push(patch)),
    now: () => 0,
    wait: () =>
      new Promise((done) => {
        waits += 1;
        release = done;
      }),
  });
  return {
    list,
    runs,
    opened,
    patches,
    reads: () => reads,
    waits: () => waits,
    tick: () => release(),
  };
}

const listOf = (result: RunResult) => {
  assert.ok(result.kind === 'push' && result.view.type === 'list');
  return result.view as ListView;
};

const press = (list: BackUpNow, row: LauncherItem, from: EndFrom = 'panel') =>
  list.run(
    { itemId: row.id, action: row.actions[0], query: '' } as ProcessRun,
    from,
  );

const toastOf = (result: RunResult) =>
  result.kind === 'done' ? result.toast : undefined;

const settle = async () => {
  for (let at = 0; at < 10; at += 1) {
    await new Promise((done) => setImmediate(done));
  }
};

describe('the list', () => {
  test('starts a backup when pressed twice, and shows it under way', async () => {
    const one = setup();
    const view = listOf(await one.list.open());
    const [backup] = view.sections[0].items;
    const [settings] = view.sections[1].items;
    assert.equal(backup.title, 'Not Backing Up');
    assert.equal(one.list.actions(backup.id)[0].title, 'Back Up Now');
    assert.equal(
      toastOf(await press(one.list, backup)),
      'Press ↵ again to back up now',
    );
    assert.deepEqual(one.runs, []);
    assert.equal(toastOf(await press(one.list, backup)), 'Backing up…');
    assert.deepEqual(one.runs, [['startbackup']]);
    const last = one.patches.at(-1);
    assert.ok(last?.op === 'set-items');
    assert.equal(last.payload[0].items[0].title, 'Copying: 42%');
    await press(one.list, settings);
    assert.deepEqual(one.opened, [TM_SETTING]);
  });

  test('never from a link, a hotkey, a script or an AI app', async () => {
    const one = setup();
    const [backup] = listOf(await one.list.open()).sections[0].items;
    for (const from of ['link', 'hotkey', 'script', 'ai'] as const) {
      assert.equal(
        toastOf(await press(one.list, backup, from)),
        BACKUP_BY_HAND,
      );
      assert.equal(
        toastOf(await press(one.list, backup, from)),
        BACKUP_BY_HAND,
      );
    }
    assert.deepEqual(one.runs, []);
  });

  test('reads again while it shows, and no more once the panel hides', async () => {
    const one = setup();
    const [backup] = listOf(await one.list.open()).sections[0].items;
    assert.equal(one.reads(), 1);
    await settle();
    one.tick();
    await settle();
    assert.equal(one.reads(), 2);
    one.list.clear();
    one.tick();
    await settle();
    assert.equal(one.reads(), 2);
    assert.equal(one.list.has(backup.id), false);
  });
});
