import assert from 'node:assert/strict';
import { test } from 'node:test';

import { IPC } from '../../shared/ipc';

// Proves the runner works and that a test can import from src/shared, which
// is where the pure code under test lives.
test('unit tests run and can import shared code', () => {
  assert.equal(IPC.probe, 'dl:probe');
});
