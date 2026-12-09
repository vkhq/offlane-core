// SPDX-License-Identifier: GPL-3.0-or-later
// Play Key Guard's decision: when the play key is kept from macOS, and the
// media apps the person adds.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  decidePlayKey,
  isMediaApp,
  MEDIA_APP_LIMITS,
  type PlayKeyFacts,
  readMediaApps,
  RESUME_MS,
} from '../../../shared/tweaks/playKey';

const NOW = Date.UTC(2026, 11, 8, 12);
const music = {
  bundleId: 'com.apple.Music',
  path: '/System/Applications/Music.app',
};
const notes = {
  bundleId: 'com.apple.Notes',
  path: '/System/Applications/Notes.app',
};
const player = {
  bundleId: 'org.example.player',
  path: '/Applications/Tune Box.app',
};

const facts = (more: Partial<PlayKeyFacts> = {}): PlayKeyFacts => ({
  playing: false,
  lastPlayed: null,
  apps: [notes],
  added: [],
  now: NOW,
  ...more,
});

describe('whether the play key is kept from macOS', () => {
  test('the decision table: playing, a media app running, neither', () => {
    const cases: [string, Partial<PlayKeyFacts>, boolean, string][] = [
      ['playing', { playing: true }, false, 'playing'],
      ['a media app running', { apps: [notes, music] }, false, 'media-app'],
      [
        'playing, with a media app',
        { playing: true, apps: [music] },
        false,
        'playing',
      ],
      ['neither', {}, true, 'nothing-to-play'],
      ['neither, with no apps at all', { apps: [] }, true, 'nothing-to-play'],
    ];
    for (const [name, more, swallow, why] of cases) {
      const decision = decidePlayKey(facts(more));
      assert.equal(decision.swallow, swallow, name);
      assert.equal(decision.why, why, name);
    }
  });

  test('anything that can’t be told lets the key through', () => {
    assert.deepEqual(decidePlayKey(facts({ playing: null })), {
      swallow: false,
      why: 'unknown',
    });
    assert.deepEqual(decidePlayKey(facts({ apps: null })), {
      swallow: false,
      why: 'unknown',
    });
  });

  test('sound that stopped lately still counts, until it has been quiet a while', () => {
    const paused = NOW - 60_000;
    assert.deepEqual(decidePlayKey(facts({ lastPlayed: paused })), {
      swallow: false,
      why: 'played-lately',
      lookAgainAt: paused + RESUME_MS,
    });
    const long = NOW - RESUME_MS;
    assert.equal(decidePlayKey(facts({ lastPlayed: long })).swallow, true);
  });

  test('an app the person added counts, by name or bundle id, in any case', () => {
    assert.equal(decidePlayKey(facts({ apps: [player] })).swallow, true);
    for (const added of [['Tune Box'], ['tune box'], ['ORG.EXAMPLE.PLAYER']]) {
      assert.equal(
        decidePlayKey(facts({ apps: [player], added })).why,
        'media-app',
        added[0],
      );
    }
  });
});

describe('media apps', () => {
  test('Apple’s are known; others aren’t until added', () => {
    assert.equal(isMediaApp(music, []), true);
    assert.equal(isMediaApp({ bundleId: 'com.apple.TV', path: '' }, []), true);
    assert.equal(isMediaApp(notes, []), false);
    assert.equal(isMediaApp(player, ['Tune']), false);
  });

  test('an app with no bundle id or no path matches only by what it has', () => {
    assert.equal(
      isMediaApp({ bundleId: '', path: '/Applications/Tune Box.app' }, [
        'Tune Box',
      ]),
      true,
    );
    assert.equal(isMediaApp({ bundleId: '', path: '' }, ['']), false);
    assert.equal(isMediaApp({ bundleId: '', path: '' }, ['Tune Box']), false);
  });

  test('the setting is read as names with commas between, blanks and repeats left out', () => {
    assert.deepEqual(
      readMediaApps(' Tune Box, ,org.example.player,tune box,'),
      ['Tune Box', 'org.example.player'],
    );
    assert.deepEqual(readMediaApps(''), []);
    assert.deepEqual(readMediaApps(undefined), []);
    assert.deepEqual(readMediaApps(true), []);
  });

  test('too many, or names too long, are left out', () => {
    const many = Array.from({ length: 100 }, (_, i) => `App ${i}`).join(',');
    assert.equal(readMediaApps(many).length, MEDIA_APP_LIMITS.count);
    const long = 'x'.repeat(MEDIA_APP_LIMITS.length + 1);
    assert.deepEqual(readMediaApps(`${long},Tune Box`), ['Tune Box']);
  });
});
