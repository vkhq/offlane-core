// SPDX-License-Identifier: GPL-3.0-or-later
// The support folder's version file: read as untrusted, what is done for
// each version found, and how it reads after a migration. Versions 2 and 3
// here are made up, as only version 1 has been released.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  afterMigration,
  decideVersion,
  folderNeeds,
  MAX_MIGRATED,
  NEEDS_OFFLANE,
  neededOfflane,
  newVersionFile,
  readVersionFile,
  SUPPORT_NEEDS,
  SUPPORT_VERSION,
  workOutVersion,
} from '../../../shared/folder/version';

const AT = new Date('2027-03-02T09:14:00.000Z');

describe('the version file', () => {
  test('the first release writes version 1', () => {
    assert.equal(SUPPORT_VERSION, 1);
    assert.equal(SUPPORT_NEEDS, 1);
    const file = newVersionFile('2.0.0');
    assert.deepEqual(file, {
      version: 1,
      needs: 1,
      writtenBy: '2.0.0',
      migrated: [],
    });
    // What is written reads back the same, through JSON as on the disk.
    assert.deepEqual(readVersionFile(JSON.parse(JSON.stringify(file))), file);
    // Its first three keys come first.
    assert.deepEqual(Object.keys(file).slice(0, 3), [
      'version',
      'needs',
      'writtenBy',
    ]);
  });

  test('one that is not sound is not read', () => {
    const good = { version: 2, needs: 1, writtenBy: '2.4.0', migrated: [] };
    for (const bad of [
      null,
      undefined,
      [],
      'version 1',
      {},
      { ...good, version: 0 },
      { ...good, version: 1.5 },
      { ...good, version: '2' },
      { ...good, version: Number.MAX_SAFE_INTEGER + 1 },
      { ...good, needs: 0 },
      { ...good, needs: 3 },
      { ...good, writtenBy: '' },
      { ...good, writtenBy: 'x'.repeat(65) },
      { ...good, writtenBy: '2.4.0\n../' },
      { ...good, writtenBy: 2 },
    ]) {
      assert.equal(readVersionFile(bad), null, JSON.stringify(bad));
    }
    assert.ok(readVersionFile(good));
  });

  test('a migration list that is not sound loses only its bad entries', () => {
    const read = readVersionFile({
      version: 3,
      needs: 1,
      writtenBy: '2.4.0',
      migrated: [
        { from: 1, to: 2, by: '2.1.0', at: '2027-01-01T00:00:00Z' },
        { from: 2, to: 4, by: '2.4.0', at: '2027-01-01T00:00:00Z' },
        { from: 2, to: 3, by: 'bad by', at: '2027-01-01T00:00:00Z' },
        { from: 2, to: 3, by: '2.4.0', at: 'yesterday' },
        'not one',
        { from: 2, to: 3, by: '2.4.0', at: '2027-03-02T09:14:00.000Z' },
      ],
    });
    assert.deepEqual(read?.migrated, [
      { from: 1, to: 2, by: '2.1.0', at: '2027-01-01T00:00:00Z' },
      { from: 2, to: 3, by: '2.4.0', at: '2027-03-02T09:14:00.000Z' },
    ]);
    const long = readVersionFile({
      version: 2,
      needs: 1,
      writtenBy: '2.4.0',
      migrated: Array.from({ length: MAX_MIGRATED + 5 }, () => ({
        from: 1,
        to: 2,
        by: '2.1.0',
        at: '2027-01-01T00:00:00Z',
      })),
    });
    assert.equal(long?.migrated.length, MAX_MIGRATED);
  });
});

describe('what is done for the version found', () => {
  const file = (version: number, needs: number) => ({
    version,
    needs,
    writtenBy: '9.9.9',
    migrated: [],
  });

  test('the same version carries on', () => {
    assert.deepEqual(decideVersion(file(1, 1)), { action: 'carry-on' });
    assert.deepEqual(decideVersion(file(3, 2), 3), { action: 'carry-on' });
  });

  test('an older version is migrated, all the way, in one go', () => {
    assert.deepEqual(decideVersion(file(1, 1), 3), {
      action: 'migrate',
      from: 1,
      to: 3,
    });
    assert.deepEqual(decideVersion(file(2, 1), 4), {
      action: 'migrate',
      from: 2,
      to: 4,
    });
  });

  test('a newer version this one may still write is used as it is', () => {
    assert.deepEqual(decideVersion(file(3, 1)), {
      action: 'carry-on-newer',
      version: 3,
    });
    assert.deepEqual(decideVersion(file(3, 2), 2), {
      action: 'carry-on-newer',
      version: 3,
    });
  });

  test('a newer version this one may not write is left alone', () => {
    assert.deepEqual(decideVersion(file(3, 2)), {
      action: 'newer',
      version: 3,
      needs: 2,
    });
  });

  test('no version file, or a damaged one, is worked out and asked about', () => {
    assert.deepEqual(decideVersion(null), { action: 'work-out' });
    assert.deepEqual(decideVersion(readVersionFile({ version: 'x' })), {
      action: 'work-out',
    });
  });

  test('a folder without one is never taken for an empty one', () => {
    assert.deepEqual(workOutVersion({ names: [] }), { version: 'unknown' });
    assert.deepEqual(workOutVersion({ names: ['.DS_Store', 'mine'] }), {
      version: 'unknown',
    });
    assert.deepEqual(workOutVersion({ names: ['snippets', 'mine'] }), {
      version: 1,
      sure: false,
    });
    assert.deepEqual(
      workOutVersion({ names: ['folder.json', 'settings.json'] }),
      { version: 1, sure: true },
    );
  });
});

describe('the version file after a migration', () => {
  test('keeps what it does not know, and lists each migration', () => {
    const v1 = {
      ...newVersionFile('2.0.0'),
      later: { kept: true },
    };
    const v2 = afterMigration(v1, { to: 2, needs: 1, by: '2.1.0', at: AT });
    const v3 = afterMigration(v2, { to: 3, needs: 2, by: '2.4.0', at: AT });
    assert.deepEqual(v3, {
      version: 3,
      needs: 2,
      writtenBy: '2.4.0',
      migrated: [
        { from: 1, to: 2, by: '2.1.0', at: '2027-03-02T09:14:00.000Z' },
        { from: 2, to: 3, by: '2.4.0', at: '2027-03-02T09:14:00.000Z' },
      ],
      later: { kept: true },
    });
    assert.deepEqual(Object.keys(v3).slice(0, 3), [
      'version',
      'needs',
      'writtenBy',
    ]);
    assert.ok(readVersionFile(v3));
  });

  test('what a folder needs never goes down', () => {
    const v2 = { version: 2, needs: 2, writtenBy: '2.1.0', migrated: [] };
    const v3 = afterMigration(v2, { to: 3, needs: 1, by: '2.4.0', at: AT });
    assert.equal(v3.needs, 2);
  });

  test('only one step at a time, from a sound file', () => {
    const v1 = newVersionFile('2.0.0');
    for (const step of [
      { to: 3, needs: 1 },
      { to: 1, needs: 1 },
      { to: 2, needs: 3 },
    ]) {
      assert.throws(() => afterMigration(v1, { ...step, by: '2.1.0', at: AT }));
    }
    assert.throws(() =>
      afterMigration(
        { version: 'x' },
        { to: 2, needs: 1, by: '2.1.0', at: AT },
      ),
    );
  });

  test('a key named like an object property is only kept, never used', () => {
    const v1 = JSON.parse(
      '{"version":1,"needs":1,"writtenBy":"2.0.0","migrated":[],"__proto__":{"polluted":true}}',
    );
    const v2 = afterMigration(v1, { to: 2, needs: 1, by: '2.1.0', at: AT });
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.ok(Object.hasOwn(v2, '__proto__'));
    assert.equal((v2 as { polluted?: unknown }).polluted, undefined);
  });
});

describe('what a folder from a newer Offlane needs', () => {
  const file = { version: 2, needs: 2, writtenBy: '2.4.0', migrated: [] };

  test('the Offlane it names is read as untrusted, and kept by a migration', () => {
    assert.equal(neededOfflane({ ...file, [NEEDS_OFFLANE]: '2.3.0' }), '2.3.0');
    for (const bad of [
      null,
      [],
      'needsOfflane',
      file,
      { ...file, [NEEDS_OFFLANE]: 2.3 },
      { ...file, [NEEDS_OFFLANE]: '' },
      { ...file, [NEEDS_OFFLANE]: '2.3.0 or later' },
      { ...file, [NEEDS_OFFLANE]: '../2.3' },
      { ...file, [NEEDS_OFFLANE]: '1'.repeat(65) },
    ]) {
      assert.equal(neededOfflane(bad), null);
    }
    // This Offlane writes no such key, and keeps one that is there.
    assert.equal(NEEDS_OFFLANE in newVersionFile('2.0.0'), false);
    const later = afterMigration(
      { ...newVersionFile('2.0.0'), [NEEDS_OFFLANE]: '2.3.0' },
      { to: 2, needs: 1, by: '2.1.0', at: AT },
    );
    assert.equal(neededOfflane(later), '2.3.0');
    // Read as a version file all the same.
    assert.deepEqual(
      readVersionFile({ ...file, [NEEDS_OFFLANE]: '2.3.0' }),
      file,
    );
  });

  test('a folder this Offlane can use whole needs nothing', () => {
    const base = {
      needsOfflane: null,
      newer: 0,
      whole: false,
      appVersion: '2.0.0',
    };
    assert.equal(folderNeeds({ ...base, version: 1 }), null);
    assert.equal(folderNeeds({ ...base, version: null }), null);
    // Not even where it names an Offlane.
    assert.equal(
      folderNeeds({ ...base, version: 1, needsOfflane: '2.3.0' }),
      null,
    );
  });

  test('things in later forms, or a later version, say how many', () => {
    const base = {
      version: 1,
      needsOfflane: '2.3.0',
      whole: false,
      appVersion: '2.0.0',
    };
    assert.deepEqual(folderNeeds({ ...base, newer: 12 }), {
      offlane: '2.3.0',
      things: 12,
    });
    assert.deepEqual(folderNeeds({ ...base, newer: 0, version: 2 }), {
      offlane: '2.3.0',
      things: 0,
    });
    assert.deepEqual(folderNeeds({ ...base, newer: 3, needsOfflane: null }), {
      things: 3,
    });
    // `known` stands for this Offlane's support version.
    assert.equal(
      folderNeeds({ ...base, newer: 0, version: 2, known: 2 }),
      null,
    );
  });

  test('a folder it can’t use at all says no count, as nothing was read', () => {
    const base = { version: 3, newer: 5, whole: true, appVersion: '2.0.0' };
    assert.deepEqual(folderNeeds({ ...base, needsOfflane: '2.10.1' }), {
      offlane: '2.10.1',
    });
    assert.deepEqual(folderNeeds({ ...base, needsOfflane: null }), {});
  });

  test('an Offlane named that this one already is, or passes, is left out', () => {
    const base = { version: 2, newer: 1, whole: false, appVersion: '2.10.0' };
    for (const named of ['2.10.0', '2.9.9', '1.0', '2.10.0-beta.1']) {
      assert.deepEqual(folderNeeds({ ...base, needsOfflane: named }), {
        things: 1,
      });
    }
    assert.deepEqual(folderNeeds({ ...base, needsOfflane: '2.10.1' }), {
      offlane: '2.10.1',
      things: 1,
    });
  });
});
