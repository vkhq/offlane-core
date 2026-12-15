// SPDX-License-Identifier: GPL-3.0-or-later
// The tool groups: Documents comes after PDF, and a group with no tool yet
// is in no list a client is given, so nothing shows a heading with nothing
// under it, while a tool can still be made in it.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { groups as listed } from '../../shared';
import { catalog } from '../../shared/tools/catalog';
import { groups, groupsWithTools } from '../../tools/groups';

describe('the tool groups', () => {
  test('Documents comes straight after PDF', () => {
    const ids = groups.map(({ id }) => id);
    assert.equal(ids.indexOf('documents'), ids.indexOf('pdf') + 1);
    assert.equal(
      groups.find(({ id }) => id === 'documents')?.name,
      'Documents',
    );
  });

  test('a group with no tools is left out, the rest kept in order', () => {
    const all = [
      { id: 'a', name: 'A', icon: 'A' },
      { id: 'empty', name: 'Empty', icon: 'E' },
      { id: 'b', name: 'B', icon: 'B' },
    ];
    assert.deepEqual(
      groupsWithTools(all, [{ group: 'b' }, { group: 'a' }, { group: 'b' }]),
      [all[0], all[2]],
    );
    assert.deepEqual(groupsWithTools(all, []), []);
    // A tool in a group that isn't one adds none.
    assert.deepEqual(groupsWithTools(all, [{ group: 'other' }]), []);
  });

  test('what a client lists is only the groups with a tool', () => {
    const used = new Set(catalog.map(({ group }) => group));
    assert.deepEqual(
      listed,
      groups.filter(({ id }) => used.has(id)),
    );
    for (const group of listed) assert.ok(used.has(group.id), group.id);
    // Every tool's group is still listed.
    for (const id of used) {
      assert.ok(
        listed.some((group) => group.id === id),
        id,
      );
    }
    if (!used.has('documents')) {
      assert.ok(!listed.some(({ id }) => id === 'documents'));
    }
  });
});
