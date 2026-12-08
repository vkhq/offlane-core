// SPDX-License-Identifier: GPL-3.0-or-later
// The person's colour schemes as kept state: each change to it, what is
// read back of it, and what the launcher is drawn by.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { rgbaOf, type SchemeBody } from '../../../shared/launcher/scheme';
import {
  BUILT_IN_SCHEMES,
  DEFAULT_SCHEME_ID,
} from '../../../shared/launcher/schemeBuiltIns';
import {
  copyName,
  DEFAULT_SCHEME_STATE,
  MAX_CUSTOM_SCHEMES,
  modeOf,
  schemeInUse,
  type SchemeState,
  schemeStateOf,
  schemesOf,
  schemesView,
  withAdded,
  withAppearance,
  withChanged,
  withChosen,
  withRemoved,
} from '../../../shared/launcher/schemeList';

const [own, midnight] = BUILT_IN_SCHEMES;
const mine = (name = 'Mine'): SchemeBody => ({
  name,
  light: midnight.light,
  dark: midnight.dark,
});
const dim = (): SchemeBody => ({
  ...mine(),
  dark: { ...midnight.dark, soft: '#ffffff30' },
});
const withMine = () => withAdded(DEFAULT_SCHEME_STATE, mine(), 'custom-1');

describe('the schemes that are kept', () => {
  test('a new install has Offlane’s own, dark, and none of its own', () => {
    assert.deepEqual(DEFAULT_SCHEME_STATE, {
      chosen: DEFAULT_SCHEME_ID,
      appearance: 'dark',
      custom: [],
    });
    assert.deepEqual(schemesOf(DEFAULT_SCHEME_STATE), [...BUILT_IN_SCHEMES]);
    assert.deepEqual(schemeInUse(DEFAULT_SCHEME_STATE, false), {
      mode: 'dark',
      colours: null,
    });
  });

  test('adding keeps the scheme under its new id, after Offlane’s own', () => {
    const state = withMine();
    assert.deepEqual(state.custom, [{ id: 'custom-1', ...mine() }]);
    assert.equal(state.chosen, DEFAULT_SCHEME_ID);
    assert.deepEqual(DEFAULT_SCHEME_STATE.custom, []);
    const view = schemesView(state);
    assert.deepEqual(
      view.schemes.map(({ id, builtIn }) => [id, builtIn]),
      [...BUILT_IN_SCHEMES.map(({ id }) => [id, true]), ['custom-1', false]],
    );
  });

  test('adding is refused for what is badly formed or can’t be read', () => {
    assert.throws(
      () => withAdded(DEFAULT_SCHEME_STATE, { name: 'x' }, 'custom-1'),
      /no light colours/,
    );
    assert.throws(
      () => withAdded(DEFAULT_SCHEME_STATE, dim(), 'custom-1'),
      /Dark: Subtitles .* need at least 4\.5:1/,
    );
  });

  test('adding is refused under an id that is taken, or isn’t one', () => {
    for (const id of ['custom-1', DEFAULT_SCHEME_ID, 'Not An Id', '']) {
      assert.throws(
        () => withAdded(withMine(), mine(), id),
        /couldn’t be added/,
      );
    }
  });

  test('no more are kept than the most there may be', () => {
    let state = DEFAULT_SCHEME_STATE;
    for (let count = 0; count < MAX_CUSTOM_SCHEMES; count += 1) {
      state = withAdded(state, mine(`Mine ${count}`), `custom-${count}`);
    }
    assert.throws(
      () => withAdded(state, mine(), 'custom-x'),
      /Remove one first/,
    );
  });

  test('changing replaces one of the person’s own, and only that', () => {
    const state = withChanged(withMine(), 'custom-1', mine('Renamed'));
    assert.equal(state.custom[0].name, 'Renamed');
    assert.equal(state.custom[0].id, 'custom-1');
    assert.throws(
      () => withChanged(withMine(), DEFAULT_SCHEME_ID, mine()),
      /can’t be changed/,
    );
    for (const id of ['custom-2', 7, null, undefined]) {
      assert.throws(() => withChanged(withMine(), id, mine()), /no such/);
    }
    assert.throws(
      () => withChanged(withMine(), 'custom-1', dim()),
      /need at least 4\.5:1/,
    );
  });

  test('choosing takes any scheme there is, and no other', () => {
    assert.equal(withChosen(withMine(), 'custom-1').chosen, 'custom-1');
    assert.equal(withChosen(withMine(), 'midnight').chosen, 'midnight');
    for (const id of ['custom-2', '', 7, null, { id: 'midnight' }]) {
      assert.throws(() => withChosen(withMine(), id), /no such/);
    }
  });

  test('removing one in use leaves Offlane’s own in use, and nothing of it', () => {
    const using = withChosen(withMine(), 'custom-1');
    assert.deepEqual(withRemoved(using, 'custom-1'), DEFAULT_SCHEME_STATE);
    const other = withChosen(withMine(), 'midnight');
    assert.equal(withRemoved(other, 'custom-1').chosen, 'midnight');
    assert.throws(() => withRemoved(using, 'midnight'), /can’t be removed/);
    assert.throws(() => withRemoved(using, 'custom-2'), /no such/);
  });

  test('the appearance is one of the three', () => {
    for (const appearance of ['dark', 'light', 'system'] as const) {
      assert.equal(
        withAppearance(DEFAULT_SCHEME_STATE, appearance).appearance,
        appearance,
      );
    }
    for (const raw of ['auto', '', 1, null]) {
      assert.throws(() => withAppearance(DEFAULT_SCHEME_STATE, raw), /Invalid/);
    }
  });

  test('a copy’s name is one no scheme has, cut to fit', () => {
    assert.equal(copyName(['Sand'], 'Sand'), 'Sand Copy');
    assert.equal(copyName(['Sand', 'Sand Copy'], 'Sand'), 'Sand Copy 2');
    const long = 'x'.repeat(40);
    assert.equal(copyName([long], long), `${'x'.repeat(35)} Copy`);
  });
});

describe('what was kept, read back', () => {
  test('a state that was kept is read as it was', () => {
    const state: SchemeState = {
      ...withChosen(withMine(), 'custom-1'),
      appearance: 'system',
    };
    assert.deepEqual(schemeStateOf(JSON.parse(JSON.stringify(state))), state);
  });

  test('nothing readable gives a new install’s', () => {
    for (const raw of [null, undefined, 'x', 7, [], {}]) {
      assert.deepEqual(schemeStateOf(raw), DEFAULT_SCHEME_STATE);
    }
  });

  test('a scheme that is badly formed is left out, the rest kept', () => {
    const state = schemeStateOf({
      chosen: 'custom-2',
      appearance: 'light',
      custom: [
        { id: 'custom-1', name: 'Bad', light: {}, dark: {} },
        { id: 'custom-2', ...mine() },
        // Taken already, Offlane's own, or no id at all.
        { id: 'custom-2', ...mine('Twice') },
        { id: 'midnight', ...mine('Not Midnight') },
        { id: '../x', ...mine() },
        null,
        'x',
      ],
    });
    assert.deepEqual(state, {
      chosen: 'custom-2',
      appearance: 'light',
      custom: [{ id: 'custom-2', ...mine() }],
    });
  });

  test('a choice that names no scheme falls back to Offlane’s own', () => {
    for (const chosen of ['custom-9', 7, null]) {
      assert.equal(
        schemeStateOf({ chosen, appearance: 'nope', custom: 'x' }).chosen,
        DEFAULT_SCHEME_ID,
      );
    }
    assert.equal(schemeStateOf({ appearance: 'nope' }).appearance, 'dark');
  });

  test('no more are read than are kept', () => {
    const custom = Array.from({ length: MAX_CUSTOM_SCHEMES + 5 }, (_, at) => ({
      id: `custom-${at}`,
      ...mine(),
    }));
    assert.equal(schemeStateOf({ custom }).custom.length, MAX_CUSTOM_SCHEMES);
  });
});

describe('what the launcher is drawn by', () => {
  test('the set follows the appearance, and macOS only when asked to', () => {
    assert.equal(modeOf('dark', false), 'dark');
    assert.equal(modeOf('light', true), 'light');
    assert.equal(modeOf('system', true), 'dark');
    assert.equal(modeOf('system', false), 'light');
  });

  test('Offlane’s own dark set is left to the launcher’s CSS', () => {
    assert.equal(schemeInUse(DEFAULT_SCHEME_STATE, false).colours, null);
    const light = withAppearance(DEFAULT_SCHEME_STATE, 'light');
    assert.deepEqual(schemeInUse(light, true), {
      mode: 'light',
      colours: own.light,
    });
    const system = withAppearance(DEFAULT_SCHEME_STATE, 'system');
    assert.equal(schemeInUse(system, true).colours, null);
    assert.equal(schemeInUse(system, false).colours, own.light);
  });

  test('any other scheme is drawn by its set for the mode', () => {
    const state = withChosen(withMine(), 'custom-1');
    assert.deepEqual(schemeInUse(state, false), {
      mode: 'dark',
      colours: midnight.dark,
    });
    assert.deepEqual(schemeInUse(withAppearance(state, 'light'), false), {
      mode: 'light',
      colours: midnight.light,
    });
  });

  test('over glass of the other appearance, the tint is nearly solid', () => {
    const light = withAppearance(DEFAULT_SCHEME_STATE, 'light');
    const drawn = schemeInUse(light, false, 'dark');
    assert.equal(drawn.mode, 'light');
    assert.ok(drawn.colours);
    assert.ok(rgbaOf(drawn.colours.tint).a > 0.9);
    assert.deepEqual({ ...drawn.colours, tint: own.light.tint }, own.light);
    // Offlane's own dark set, over light glass, is drawn too: the CSS's
    // tint would let the light through.
    const dark = schemeInUse(DEFAULT_SCHEME_STATE, false, 'light');
    assert.ok(dark.colours);
    assert.ok(rgbaOf(dark.colours.tint).a > 0.9);
    // Matching glass changes nothing.
    assert.equal(schemeInUse(light, false, 'light').colours, own.light);
  });
});
