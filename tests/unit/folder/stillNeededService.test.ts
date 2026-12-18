// SPDX-License-Identifier: GPL-3.0-or-later
// What this Mac still needs, as the Offlane folder's service answers it: a
// page at a time, worked out afresh each time, with no folder needed and
// nothing changed. The parts it gathers from are faked; the notes folder is
// a temporary one, so nothing here can reach a real Offlane folder.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { FOLDER_REFUSALS } from '../../../shared/folder/api';
import {
  type StillNeededGathered,
  stillNeeded,
} from '../../../shared/folder/stillNeeded';
import { OfflaneFolderService } from '../../../src/folder/service';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'still-service-')));
after(() => rmSync(root, { recursive: true, force: true }));

const items = stillNeeded({
  scripts: Array.from({ length: 120 }, (_, i) => ({
    itemId: `script:${String(i).padStart(3, '0')}`,
    title: `Script ${String(i).padStart(3, '0')}`,
  })),
});

function serviceWith(list?: () => Promise<StillNeededGathered>) {
  const notes = path.join(root, `notes-${Math.random().toString(36).slice(2)}`);
  const service = new OfflaneFolderService({
    notes,
    // Nothing else is reached for this list: whatever would be is refused.
    pick: {} as never,
    writtenBy: '1.0.0',
    open: () => {
      throw new Error('No folder is opened for this list.');
    },
    macKey: {} as never,
    inUse: {} as never,
    ...(list && { stillNeeded: list }),
  });
  return { service, notes };
}

describe('what this Mac still needs, from the folder’s service', () => {
  test('a page at a time, with no folder in use', async () => {
    let asked = 0;
    const { service, notes } = serviceWith(async () => {
      asked += 1;
      return { items };
    });
    const first = await service.stillNeeded();
    assert.equal(first.items.length, 50);
    assert.equal(first.total, 120);
    assert.equal(first.next, '50');
    const second = await service.stillNeeded(first.next, 100);
    assert.equal(second.items.length, 70);
    assert.equal(second.next, undefined);
    assert.deepEqual([...first.items, ...second.items], items);
    // Worked out afresh each time.
    assert.equal(asked, 2);
    // Nothing is written for it, not even the notes folder.
    assert.throws(() => readdirSync(notes), { code: 'ENOENT' });
    assert.equal(service.view().state, 'none');
  });

  test('what was done drops off the next ask', async () => {
    let left = items.slice(0, 3);
    const { service } = serviceWith(async () => ({ items: left }));
    assert.equal((await service.stillNeeded()).total, 3);
    left = left.slice(1);
    assert.deepEqual((await service.stillNeeded()).items, left);
  });

  test('nothing to say without the parts, and a failure said plainly', async () => {
    assert.deepEqual(await serviceWith().service.stillNeeded(), {
      items: [],
      total: 0,
    });
    const { service } = serviceWith(async () => {
      throw new Error('at /Users/someone/Library');
    });
    await assert.rejects(service.stillNeeded(), {
      message: FOLDER_REFUSALS.notNow,
    });
  });

  test('the scripts left off are on every page, and only where there are some', async () => {
    const { service } = serviceWith(async () => ({
      items,
      scriptsOff: ['tidy.sh', 'hello.py'],
    }));
    const first = await service.stillNeeded();
    const second = await service.stillNeeded(first.next, 100);
    assert.deepEqual(first.scriptsOff, ['hello.py', 'tidy.sh']);
    assert.deepEqual(second.scriptsOff, ['hello.py', 'tidy.sh']);
    const none = await serviceWith(async () => ({
      items,
    })).service.stillNeeded();
    assert.equal('scriptsOff' in none, false);
  });

  test('a cursor that isn’t sound starts afresh', async () => {
    const { service } = serviceWith(async () => ({ items }));
    const page = await service.stillNeeded('not a cursor', 10);
    assert.deepEqual(page.items, items.slice(0, 10));
  });
});
