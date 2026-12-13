// SPDX-License-Identifier: GPL-3.0-or-later
// Software Updates: what `softwareupdate --list` printed, read from fixed
// texts, a check that failed told apart from one that found nothing; and
// the view, which opens at once, fills in once the check is done, and
// drops a check that ends after the panel hid. The program is a fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { ViewPatch } from '../../../shared/launcher/views';
import {
  readSoftwareUpdates,
  SOFTWARE_UPDATE_SETTING,
  updateCell,
} from '../../../shared/system/softwareUpdates';
import { SoftwareUpdates } from '../../../src/launcher/features/softwareUpdates';
import { CARDS } from '../../../src/launcher/system/cards';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { Views } from '../../../src/launcher/views';

// The heading and "Finding available software" go to the error output,
// which isn't read.
const FOUND = `Software Update found the following new or updated software:
* Label: macOS Tahoe 26.2-25C56
\tTitle: macOS Tahoe 26.2, Version: 26.2, Size: 3245678KiB, Recommended: YES, Action: restart,
* Label: Command Line Tools for Xcode-26.2
\tTitle: Command Line Tools for Xcode, Version: 26.2, Size: 768634K, Recommended: YES,
`;

const NONE = '';

describe('reading what softwareupdate printed', () => {
  test('each update, with its version, size and whether it restarts', () => {
    assert.deepEqual(readSoftwareUpdates(FOUND), [
      {
        label: 'macOS Tahoe 26.2-25C56',
        title: 'macOS Tahoe 26.2',
        version: '26.2',
        size: 3245678 * 1024,
        restarts: true,
        recommended: true,
      },
      {
        label: 'Command Line Tools for Xcode-26.2',
        title: 'Command Line Tools for Xcode',
        version: '26.2',
        size: 768634 * 1024,
        restarts: false,
        recommended: true,
      },
    ]);
  });

  test('nothing found', () => {
    assert.deepEqual(readSoftwareUpdates(NONE), []);
    assert.deepEqual(readSoftwareUpdates('No new software available.\n'), []);
  });

  test('what a cell says', () => {
    const [mac, tools] = readSoftwareUpdates(FOUND);
    // The version is said once: in the name, or in a column of its own.
    assert.deepEqual(updateCell(mac, 'process:x', [mac]).bar?.columns, [
      '',
      '3.3 GB',
      'Needs a restart',
    ]);
    assert.deepEqual(updateCell(tools, 'process:y', [tools]).bar?.columns, [
      '26.2',
      '787 MB',
      '',
    ]);
    assert.equal(
      updateCell(tools, 'process:y', [tools, { ...tools, label: 'other' }])
        .title,
      'Command Line Tools for Xcode (Command Line Tools for Xcode-26.2)',
    );
  });

  test('its phrases are read as its card', () => {
    for (const text of [
      'software update',
      'macOS update',
      'softwareupdate -l',
    ]) {
      assert.equal(readPhrase(CARDS, text, 'en-GB')?.card, 'software-updates');
    }
  });
});

function setup(stdout: string, code = 0) {
  const patches: ViewPatch[] = [];
  const opened: string[] = [];
  let runs = 0;
  const list = new SoftwareUpdates({
    run: async (file, args) => {
      runs += 1;
      assert.equal(file, '/usr/sbin/softwareupdate');
      assert.deepEqual(args, ['--list']);
      return { stdout, code };
    },
    openSetting: async (url) => {
      opened.push(url);
      return { kind: 'done', hide: true };
    },
    views: new Views((patch) => patches.push(patch)),
  });
  return { list, patches, opened, runs: () => runs };
}

const settle = async () => {
  for (let at = 0; at < 10; at += 1) {
    await new Promise((done) => setImmediate(done));
  }
};

describe('the view', () => {
  test('opens at once, and fills in once the check is done', async () => {
    const one = setup(FOUND);
    const pushed = one.list.open();
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'grid');
    assert.match(pushed.view.empty ?? '', /^Looking for updates/);
    await settle();
    const last = one.patches.at(-1);
    assert.ok(last?.op === 'set-cells');
    const cells = last.payload[0].cells;
    assert.deepEqual(
      cells.map(({ title }) => title),
      ['macOS Tahoe 26.2', 'Command Line Tools for Xcode'],
    );
    await one.list.run({
      itemId: cells[0].id,
      action: 'open',
      query: '',
    } as ProcessRun);
    assert.deepEqual(one.opened, [SOFTWARE_UPDATE_SETTING]);
  });

  test('says when the Mac is up to date', async () => {
    const one = setup(NONE);
    one.list.open();
    await settle();
    const last = one.patches.at(-1);
    assert.ok(last?.op === 'replace' && last.payload.type === 'grid');
    assert.equal(last.payload.empty, 'Your Mac is up to date');
  });

  test('says when the check failed', async () => {
    const one = setup('', 1);
    one.list.open();
    await settle();
    const last = one.patches.at(-1);
    assert.ok(last?.op === 'replace' && last.payload.type === 'grid');
    assert.match(last.payload.empty ?? '', /couldn’t be checked/);
  });

  test('a check that ends after the panel hid is dropped', async () => {
    const one = setup(FOUND);
    one.list.open();
    one.list.clear();
    await settle();
    assert.deepEqual(one.patches, []);
  });
});
