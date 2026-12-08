import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  DEFAULT_DOWNLOAD_AGE,
  downloadAge,
  fullDiskAccessText,
  groupState,
  insideHome,
  keptFor,
  keptReason,
  keptText,
  listable,
  movable,
  movedText,
  moveRefusal,
  needsFullDiskAccess,
  oldEnough,
  TIDY_RULE_IDS,
  TIDY_RULES,
  type TidyGroup,
  tickedAtFirst,
  tidyRule,
  tidySize,
  trashQuestion,
} from '../../../shared/tidy/rules';

const DAY = 24 * 60 * 60 * 1000;
const notes = {
  bundleId: 'com.maker.notes',
  path: '/Applications/Notes Pro.app',
};

describe('the rules as data', () => {
  test('one rule for each id, in their order', () => {
    assert.deepEqual(
      TIDY_RULES.map(({ id }) => id),
      [...TIDY_RULE_IDS],
    );
  });

  test('every place is inside the home folder', () => {
    for (const rule of TIDY_RULES) {
      assert.ok(rule.places.length > 0, rule.id);
      for (const place of rule.places) {
        assert.ok(!place.startsWith('/'), place);
        assert.ok(!place.split('/').includes('..'), place);
        assert.ok(insideHome('/Users/me', `/Users/me/${place}`), place);
      }
    }
  });

  test('every rule says what it is, why, and how sure we are', () => {
    for (const rule of TIDY_RULES) {
      assert.match(rule.title, /^[A-Za-z][^.]*$/, rule.id);
      assert.match(rule.why, /\.$/, rule.id);
      assert.ok(['sure', 'likely', 'check'].includes(rule.sure), rule.id);
    }
  });

  test('backups are only listed, the Trash only emptied', () => {
    assert.equal(tidyRule('ios-backups').action, 'list');
    assert.equal(tidyRule('trash').action, 'empty');
    assert.ok(tidyRule('ios-backups').private);
    assert.ok(tidyRule('trash').private);
  });

  test('only Downloads are found by age, and they are looked at first', () => {
    assert.deepEqual(
      TIDY_RULES.filter(({ aged }) => aged).map(({ id }) => id),
      ['old-downloads'],
    );
    assert.equal(tidyRule('old-downloads').sure, 'check');
  });
});

describe('the age Downloads are found older than', () => {
  test('one of those offered, or the default', () => {
    assert.equal(downloadAge(30), 30);
    assert.equal(downloadAge(365), 365);
    for (const bad of [0, -1, 31, '30', null, undefined, Number.NaN, {}]) {
      assert.equal(downloadAge(bad), DEFAULT_DOWNLOAD_AGE, String(bad));
    }
  });

  test('runs from the later of when it was made here and last changed', () => {
    const now = 1_000 * DAY;
    // A server's old date on a file downloaded yesterday isn't its age.
    assert.equal(
      oldEnough({ modifiedMs: now - 500 * DAY, createdMs: now - DAY }, now, 90),
      false,
    );
    assert.equal(
      oldEnough(
        { modifiedMs: now - 100 * DAY, createdMs: now - 200 * DAY },
        now,
        90,
      ),
      true,
    );
    assert.equal(
      oldEnough({ modifiedMs: now - 90 * DAY, createdMs: 0 }, now, 90),
      false,
    );
    assert.equal(
      oldEnough({ modifiedMs: now - 90 * DAY - 1, createdMs: 0 }, now, 90),
      true,
    );
  });

  test('a time in the future, or none, is never old', () => {
    const now = 1_000 * DAY;
    assert.equal(
      oldEnough({ modifiedMs: now + DAY, createdMs: 0 }, now, 30),
      false,
    );
    assert.equal(
      oldEnough({ modifiedMs: Number.NaN, createdMs: Number.NaN }, now, 30),
      false,
    );
  });
});

describe('what running apps keep', () => {
  test('entries named by a running app’s bundle id, or one under it', () => {
    for (const name of [
      'com.maker.notes',
      'COM.Maker.Notes',
      'com.maker.notes.ShipIt',
      'com.maker.notes.log',
      'com.maker.notes.plist',
    ]) {
      assert.deepEqual(keptFor(name, [notes]), notes, name);
    }
  });

  test('entries named as the app', () => {
    assert.deepEqual(keptFor('Notes Pro', [notes]), notes);
    assert.deepEqual(keptFor('notes pro', [notes]), notes);
  });

  test('never what only starts the same, nor a name too short', () => {
    for (const name of ['com.maker.notesextra', 'com.maker', 'Notes']) {
      assert.equal(keptFor(name, [notes]), null, name);
    }
    const short = { bundleId: '', path: '/Applications/Go.app' };
    assert.equal(keptFor('Go', [short]), null);
    assert.equal(keptFor('anything', [{ bundleId: '', path: '' }]), null);
  });

  test('a running app’s caches and logs are kept', () => {
    for (const id of ['user-caches', 'logs'] as const) {
      assert.equal(
        keptReason(tidyRule(id), 'com.maker.notes', [notes]),
        'running',
      );
      assert.equal(keptReason(tidyRule(id), 'com.other.app', [notes]), null);
    }
  });

  test('all of Xcode’s build output is kept while Xcode runs', () => {
    const xcode = {
      bundleId: 'com.apple.dt.Xcode',
      path: '/Applications/Xcode.app',
    };
    for (const id of [
      'xcode-derived-data',
      'xcode-device-support',
      'simulator-caches',
      'xcode-archives',
    ] as const) {
      assert.equal(keptReason(tidyRule(id), 'Project-abc', [xcode]), 'running');
      assert.equal(keptReason(tidyRule(id), 'Project-abc', [notes]), null);
    }
  });

  test('where the running apps can’t be read, nothing an app uses goes', () => {
    assert.equal(
      keptReason(tidyRule('user-caches'), 'com.other.app', null),
      'apps-unknown',
    );
    assert.equal(
      keptReason(tidyRule('xcode-derived-data'), 'Project-abc', null),
      'apps-unknown',
    );
    // Downloads aren't an app's.
    assert.equal(keptReason(tidyRule('old-downloads'), 'a.zip', null), null);
  });
});

describe('what may go', () => {
  test('only what may be moved, and only what we are sure of, is ticked', () => {
    assert.equal(tickedAtFirst(tidyRule('user-caches'), { kept: null }), true);
    assert.equal(
      tickedAtFirst(tidyRule('user-caches'), { kept: 'running' }),
      false,
    );
    assert.equal(
      tickedAtFirst(tidyRule('package-caches'), { kept: null }),
      false,
    );
    assert.equal(
      tickedAtFirst(tidyRule('old-downloads'), { kept: null }),
      false,
    );
    assert.equal(tickedAtFirst(tidyRule('trash'), { kept: null }), false);
    assert.equal(tickedAtFirst(tidyRule('ios-backups'), { kept: null }), false);
  });

  test('each refusal says why, without a path', () => {
    const cases = [
      [tidyRule('ios-backups'), null],
      [tidyRule('trash'), null],
      [tidyRule('user-caches'), 'running'],
      [tidyRule('user-caches'), 'apps-unknown'],
    ] as const;
    for (const [rule, kept] of cases) {
      const said = moveRefusal(rule, { kept });
      assert.ok(said, `${rule.id} ${kept}`);
      assert.doesNotMatch(said, /\//);
      assert.equal(movable(rule, { kept }), false);
    }
    assert.equal(moveRefusal(tidyRule('logs'), { kept: null }), null);
    assert.equal(movable(tidyRule('logs'), { kept: null }), true);
    assert.equal(keptText(null), null);
    assert.match(keptText('running') ?? '', /open/);
  });
});

describe('inside the home folder', () => {
  test('below it only, never the home folder or above it', () => {
    assert.equal(insideHome('/Users/me', '/Users/me/Library/Caches/x'), true);
    assert.equal(insideHome('/Users/me/', '/Users/me/Downloads'), true);
    for (const where of [
      '/Users/me',
      '/Users/me/',
      '/Users/meet/Downloads',
      '/Users/other/Downloads',
      '/Library/Caches',
      '/Users/me/Library/../../other',
      '/Users/me/./Downloads',
    ]) {
      assert.equal(insideHome('/Users/me', where), false, where);
    }
  });

  test('a home folder of the whole disk, or none, has nothing inside it', () => {
    assert.equal(insideHome('/', '/Users'), false);
    assert.equal(insideHome('', '/Users'), false);
    assert.equal(insideHome('Users/me', 'Users/me/x'), false);
  });

  test('hidden entries, and names that reach out, are never listed', () => {
    assert.equal(listable('com.maker.notes'), true);
    for (const name of ['', '.DS_Store', '..', 'a/b', 'a\0b']) {
      assert.equal(listable(name), false, JSON.stringify(name));
    }
  });
});

describe('what is said', () => {
  const group = (patch: Partial<TidyGroup>): TidyGroup => ({
    rule: 'user-caches',
    title: 'App Caches',
    why: '',
    sure: 'sure',
    action: 'trash',
    state: 'found',
    count: 0,
    bytes: 0,
    whole: true,
    movableBytes: 0,
    ...patch,
  });

  test('Full Disk Access only when a private place was kept from the scan', () => {
    assert.equal(
      needsFullDiskAccess([group({ rule: 'trash', state: 'blocked' })]),
      true,
    );
    assert.equal(
      needsFullDiskAccess([group({ rule: 'ios-backups', state: 'blocked' })]),
      true,
    );
    assert.equal(
      needsFullDiskAccess([group({ rule: 'user-caches', state: 'blocked' })]),
      false,
    );
    assert.equal(
      needsFullDiskAccess([group({ rule: 'trash', state: 'empty' })]),
      false,
    );
    const said = fullDiskAccessText('Offlane');
    assert.match(said, /Full Disk Access for Offlane/);
    assert.match(said, /System Settings › Privacy & Security/);
    assert.doesNotMatch(said, /\/(Users|Library)/);
  });

  test('a section is blocked only when nothing was found in another place', () => {
    assert.equal(groupState(['blocked', 'found']), 'found');
    assert.equal(groupState(['blocked', 'empty']), 'blocked');
    assert.equal(groupState(['empty', 'empty']), 'empty');
    assert.equal(groupState([]), 'empty');
  });

  test('sizes, questions and how it went', () => {
    assert.equal(tidySize(248_000_000, true), '248 MB');
    assert.equal(tidySize(1_200_000_000, false), 'At least 1.2 GB');
    assert.equal(
      trashQuestion(1, 2_000),
      'Move 1 item (2.0 KB) to the Trash? ↵ again',
    );
    assert.equal(
      trashQuestion(1_500, 3_000_000),
      'Move 1,500 items (3.0 MB) to the Trash? ↵ again',
    );
    assert.equal(movedText(0, 0, 0), 'Nothing was moved to the Trash.');
    assert.equal(
      movedText(1, 0, 5_000),
      '1 item (5.0 KB) was moved to the Trash. Empty the Trash to win the space back.',
    );
    assert.equal(
      movedText(3, 2, 5_000_000),
      '3 items (5.0 MB) were moved to the Trash. 2 couldn’t be moved. Empty the Trash to win the space back.',
    );
    assert.equal(
      movedText(0, 1, 0),
      'Nothing was moved to the Trash. 1 couldn’t be moved.',
    );
  });
});
