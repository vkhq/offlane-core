// What the Back button of a tool opened from the launcher names.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { handBackLabel, handBackName } from '../../shared/launcher/window';

const OWN = 'app.offlane.desktop';

describe('the app gone back to', () => {
  test('is named as the one in front', () => {
    const name = handBackName(
      { bundleId: 'com.apple.Safari', name: 'Safari' },
      OWN,
    );
    assert.equal(handBackLabel(name ?? ''), 'Back to Safari');
  });

  test('is not named after a part of macOS, such as its own questions', () => {
    const name = handBackName(
      {
        bundleId: 'com.apple.UserNotificationCenter',
        name: 'UserNotificationCenter',
      },
      OWN,
    );
    assert.equal(name, '');
    assert.equal(handBackLabel(name ?? ''), 'Back');
  });

  test('is none when that was Offlane', () => {
    assert.equal(handBackName({ bundleId: OWN, name: 'Offlane' }, OWN), null);
  });
});
