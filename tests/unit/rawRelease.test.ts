// SPDX-License-Identifier: GPL-3.0-or-later
// offlane-raw's release, as the Media toolkit downloads it, is pinned by
// its real hash and size, filled in from the published zip.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RAW_RELEASE } from '../../src/toolkits/catalog';

test('offlane-raw’s release is pinned by its hash and size', () => {
  assert.match(RAW_RELEASE.sha256, /^[a-f0-9]{64}$/);
  assert.notEqual(RAW_RELEASE.sha256, '0'.repeat(64));
  assert.ok(RAW_RELEASE.size > 0);
});
