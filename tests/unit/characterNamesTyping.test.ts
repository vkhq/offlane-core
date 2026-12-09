// SPDX-License-Identifier: GPL-3.0-or-later
// Characters by name while typing: when what was typed opens the list, the
// rules given to the input monitor, each step from what happens to what is
// shown, where the list goes, and how much is taken back as a character is
// put in place. Pure functions only: nothing is typed or shown.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkInputRules,
  type InputMatch,
  mergeRules,
  type TypedWord,
} from '../../shared/input/rules';
import type { CharacterMatch } from '../../shared/launcher/characters/search';
import {
  caretRectOf,
  inFrame,
  NAME_KEYS,
  NAMES_LIST,
  NAMES_OVERLAY_ID,
  NAMES_SHOWN,
  namesEffect,
  namesInputOf,
  type NamesOpen,
  namesOverlay,
  namesPlace,
  namesResized,
  namesRowOf,
  namesRules,
  namesStep,
  opensNames,
  readNameSettings,
} from '../../shared/launcher/characters/typing';
import { TERMINAL_APPS } from '../../shared/launcher/expansions';
import { overlayOf } from '../../shared/launcher/overlay';

const word = (text: string, before = ''): TypedWord => ({ text, before });

const NOTES = 'com.apple.Notes';
const MAIL = 'com.apple.mail';

const CHARACTERS: CharacterMatch[] = [
  { character: '👍', plain: '👍', name: 'thumbs up', toned: true },
  { character: '🤔', plain: '🤔', name: 'thinking face', toned: false },
  { character: '🌩️', plain: '🌩️', name: 'cloud with lightning', toned: false },
];

/** Finds by the start of any word of the name, as Character Finder does. */
const find = (name: string): CharacterMatch[] =>
  CHARACTERS.filter((one) =>
    one.name.split(' ').some((part) => part.startsWith(name)),
  );

describe('when the list opens', () => {
  test('after the lead and two letters, at the start or after a space', () => {
    assert.equal(opensNames(word('th')), true);
    assert.equal(opensNames(word('thu', 'Great work ')), true);
    assert.equal(opensNames(word('th', 'line one\n')), true);
    // Letters of any script count.
    assert.equal(opensNames(word('éc')), true);
  });

  test('not with fewer than two letters, or a digit among the first two', () => {
    assert.equal(opensNames(word('t')), false);
    assert.equal(opensNames(word('3t')), false);
    assert.equal(opensNames(word('t3')), false);
    assert.equal(opensNames(word('_t')), false);
    // A digit after two letters is part of a name.
    assert.equal(opensNames(word('ab1')), true);
  });

  test('not after a digit, as in a time or a ratio', () => {
    assert.equal(opensNames(word('am', 'at 10')), false);
    assert.equal(opensNames(word('pm', '7')), false);
  });

  test('not after a letter or other punctuation', () => {
    assert.equal(opensNames(word('ab', 'note')), false);
    assert.equal(opensNames(word('ab', 'std:')), false);
    assert.equal(opensNames(word('ab', 'end.')), false);
  });

  test('after an opening bracket or quote', () => {
    assert.equal(opensNames(word('sm', 'said (')), true);
    assert.equal(opensNames(word('sm', '“')), true);
  });

  test('never inside a link', () => {
    assert.equal(opensNames(word('ab', 'https://x.org/(')), false);
    assert.equal(opensNames(word('ab', 'www.x.org/[')), false);
    assert.equal(opensNames(word('ab', 'see (www.x.org/[')), false);
    // The link before a space is over.
    assert.equal(opensNames(word('ab', 'https://x.org ')), true);
  });
});

describe('what the input monitor is given', () => {
  const settings = readNameSettings({});

  test('the word after the lead, outside terminal apps unless asked', () => {
    assert.deepEqual(namesRules(settings, null), {
      words: [{ id: 'name', lead: ':', apps: { except: [...TERMINAL_APPS] } }],
    });
    assert.deepEqual(namesRules(readNameSettings({ terminals: true }), null), {
      words: [{ id: 'name', lead: ':' }],
    });
  });

  test('while it shows, its keys are kept from that app alone', () => {
    const rules = namesRules(settings, NOTES);
    assert.deepEqual(
      rules.swallow?.map((rule) => [rule.id, 'key' in rule && rule.key]),
      Object.entries(NAME_KEYS),
    );
    for (const rule of rules.swallow ?? []) {
      assert.deepEqual(rule.apps, { only: [NOTES] });
    }
    // Picking and closing forget the word; moving keeps it.
    const forgets = (rules.swallow ?? [])
      .filter((rule) => 'forget' in rule && rule.forget)
      .map((rule) => rule.id);
    assert.deepEqual(forgets, ['return', 'enter', 'tab', 'escape']);
    // Clicks are watched, never dropped.
    assert.ok(rules.buttons?.every((rule) => rule.drop !== true));
  });

  test('pass the checker, and merge with another feature’s', () => {
    const merged = mergeRules(
      new Map([
        ['character-names', namesRules(settings, NOTES)],
        ['hold-to-quit', { swallow: [{ id: 'quit', key: 12, mods: ['cmd'] }] }],
      ]),
    );
    assert.ok(merged.ok, merged.ok ? '' : merged.error);
    assert.ok(checkInputRules(merged.value).ok);
  });

  test('matches are read as its own, and others are left', () => {
    const at = { app: NOTES, at: 1 };
    const of = (match: Partial<InputMatch>) =>
      namesInputOf({ kind: 'down', id: '', ...at, ...match } as InputMatch);
    assert.deepEqual(of({ kind: 'word', id: 'name', word: word('ab') }), {
      type: 'word',
      app: NOTES,
      word: word('ab'),
    });
    assert.deepEqual(of({ kind: 'word', id: 'name' }), {
      type: 'word',
      app: NOTES,
      word: null,
    });
    assert.deepEqual(of({ id: 'tab' }), {
      type: 'key',
      app: NOTES,
      key: 'pick',
    });
    assert.deepEqual(of({ id: 'escape' }), {
      type: 'key',
      app: NOTES,
      key: 'close',
    });
    assert.deepEqual(of({ id: 'click-0', point: { x: 1, y: 2 } }), {
      type: 'click',
      point: { x: 1, y: 2 },
    });
    assert.equal(of({ id: 'other' }), null);
    assert.equal(of({ kind: 'up', id: 'tab' }), null);
    assert.equal(of({ kind: 'word', id: 'other', word: word('ab') }), null);
  });
});

describe('each step', () => {
  const open = (text = 'th', app = NOTES) =>
    namesStep(null, { type: 'word', app, word: word(text) }, find);

  test('a name that finds characters opens the list, the first selected', () => {
    const step = open();
    assert.deepEqual(step.state?.found, [CHARACTERS[0], CHARACTERS[1]]);
    assert.equal(step.state?.selected, 0);
    assert.deepEqual(step.actions, [{ type: 'show', open: step.state }]);
  });

  test('one that finds nothing, or doesn’t open it, shows nothing', () => {
    assert.deepEqual(open('zz'), { state: null, actions: [] });
    assert.deepEqual(open('t'), { state: null, actions: [] });
    // Typed on until nothing is found, the list goes.
    const was = open().state;
    assert.deepEqual(
      namesStep(was, { type: 'word', app: NOTES, word: word('thz') }, find),
      { state: null, actions: [{ type: 'hide' }] },
    );
  });

  test('never shows more than its rows', () => {
    const many = Array.from({ length: 20 }, () => CHARACTERS[0]);
    const step = namesStep(
      null,
      { type: 'word', app: NOTES, word: word('ab') },
      () => many,
    );
    assert.equal(step.state?.found.length, NAMES_SHOWN);
  });

  test('↑ and ↓ move, round from one end to the other', () => {
    let state = open().state;
    const key = (key: 'up' | 'down') => {
      state = namesStep(state, { type: 'key', app: NOTES, key }, find).state;
      return state?.selected;
    };
    assert.equal(key('down'), 1);
    assert.equal(key('down'), 0);
    assert.equal(key('up'), 1);
  });

  test('the one selected stays selected as the name is typed on', () => {
    let state = open('t').state;
    assert.equal(state, null);
    state = open().state;
    state = namesStep(
      state,
      { type: 'key', app: NOTES, key: 'down' },
      find,
    ).state;
    state = namesStep(
      state,
      { type: 'word', app: NOTES, word: word('thi') },
      find,
    ).state;
    assert.equal(state?.found[state.selected].character, '🤔');
  });

  test('↵ or Tab picks the one selected; Esc closes', () => {
    const state = namesStep(
      open().state,
      { type: 'key', app: NOTES, key: 'down' },
      find,
    ).state;
    assert.deepEqual(
      namesStep(state, { type: 'key', app: NOTES, key: 'pick' }, find),
      {
        state: null,
        actions: [
          { type: 'hide' },
          { type: 'pick', app: NOTES, word: word('th'), character: '🤔' },
        ],
      },
    );
    assert.deepEqual(
      namesStep(state, { type: 'key', app: NOTES, key: 'close' }, find),
      { state: null, actions: [{ type: 'hide' }] },
    );
  });

  test('a space, or the word ending any other way, closes it', () => {
    assert.deepEqual(
      namesStep(open().state, { type: 'word', app: NOTES, word: null }, find),
      { state: null, actions: [{ type: 'hide' }] },
    );
  });

  test('a key from another app picks nothing', () => {
    assert.deepEqual(
      namesStep(open().state, { type: 'key', app: MAIL, key: 'pick' }, find),
      { state: null, actions: [{ type: 'hide' }] },
    );
    assert.deepEqual(
      namesStep(null, { type: 'key', app: NOTES, key: 'pick' }, find),
      { state: null, actions: [] },
    );
  });

  test('a row pressed is picked; one it doesn’t list is not', () => {
    const state = open().state;
    assert.deepEqual(
      namesStep(state, { type: 'press', index: 1 }, find).actions.at(-1),
      { type: 'pick', app: NOTES, word: word('th'), character: '🤔' },
    );
    assert.deepEqual(namesStep(state, { type: 'press', index: 5 }, find), {
      state,
      actions: [],
    });
    assert.deepEqual(namesStep(state, { type: 'press', index: -1 }, find), {
      state,
      actions: [],
    });
  });

  test('a click on the list is left to its press; one away closes it', () => {
    const state = open().state;
    const inList = (point: { x: number; y: number }) => point.x < 10;
    assert.deepEqual(
      namesStep(state, { type: 'click', point: { x: 5, y: 0 } }, find, inList),
      { state, actions: [] },
    );
    assert.deepEqual(
      namesStep(state, { type: 'click', point: { x: 50, y: 0 } }, find, inList),
      { state: null, actions: [{ type: 'hide' }] },
    );
    assert.deepEqual(namesStep(state, { type: 'click', point: null }, find), {
      state: null,
      actions: [{ type: 'hide' }],
    });
  });

  test('Secure Input or stopping closes it', () => {
    assert.deepEqual(namesStep(open().state, { type: 'cancel' }, find), {
      state: null,
      actions: [{ type: 'hide' }],
    });
  });
});

describe('putting the character in place', () => {
  test('takes back the lead and each character of the name', () => {
    assert.deepEqual(namesEffect(word('thumbs'), '👍'), {
      kind: 'expand',
      erase: 7,
      content: { text: '👍' },
    });
  });

  test('counts letters as a person sees them, however they were typed', () => {
    // An e and its accent typed apart are one letter on screen.
    assert.equal(namesEffect(word('café'), '☕').erase, 5);
    assert.equal(namesEffect(word('ca'), '☕').erase, 3);
  });
});

describe('the list, and where it goes', () => {
  const state = (): NamesOpen => ({
    app: NOTES,
    word: word('th'),
    found: CHARACTERS.slice(0, 2),
    selected: 1,
  });

  test('just under the caret, with a row for each character', () => {
    const place = namesPlace(2, { x: 100, y: 200, width: 1, height: 18 }, null);
    assert.deepEqual(place, {
      frame: {
        x: 100,
        y: 200 + 18 + NAMES_LIST.gap,
        width: NAMES_LIST.width,
        height: 2 * NAMES_LIST.row + 2 * NAMES_LIST.margin,
      },
    });
  });

  test('by the pointer when the app doesn’t say where its caret is', () => {
    const place = namesPlace(1, null, { x: 10, y: 20 });
    assert.ok('frame' in place);
    assert.ok(place.frame.x > 10 && place.frame.y > 20);
    assert.deepEqual(namesPlace(1, null, null), { at: 'pointer' });
  });

  test('keeps its corner as it narrows', () => {
    const place = namesPlace(3, { x: 1, y: 2, width: 1, height: 10 }, null);
    const smaller = namesResized(place, 1);
    assert.ok('frame' in place && 'frame' in smaller);
    assert.equal(smaller.frame.x, place.frame.x);
    assert.equal(smaller.frame.y, place.frame.y);
    assert.ok(smaller.frame.height < place.frame.height);
    assert.deepEqual(namesResized({ at: 'pointer' }, 1), { at: 'pointer' });
  });

  test('is an overlay a screen takes, its rows pressed by their ids', () => {
    const view = namesOverlay(
      state(),
      namesPlace(2, { x: 1, y: 2, width: 1, height: 10 }, null),
    );
    assert.equal(view.id, NAMES_OVERLAY_ID);
    assert.deepEqual(overlayOf(view), view);
    assert.equal(view.content.kind, 'list');
    if (view.content.kind !== 'list') return;
    assert.deepEqual(
      view.content.items.map((item) => [item.title, item.detail]),
      [
        ['👍', 'thumbs up'],
        ['🤔', 'thinking face'],
      ],
    );
    assert.equal(namesRowOf(view.content.selectedId ?? null), 1);
    assert.equal(namesRowOf('row-x'), null);
    assert.equal(namesRowOf(null), null);
  });

  test('a point is on its frame or not', () => {
    const place = { frame: { x: 10, y: 10, width: 20, height: 20 } };
    assert.equal(inFrame(place, { x: 10, y: 29 }), true);
    assert.equal(inFrame(place, { x: 30, y: 15 }), false);
    assert.equal(inFrame({ at: 'pointer' }, { x: 0, y: 0 }), false);
  });

  test('a caret is taken only as a usable rect', () => {
    assert.deepEqual(caretRectOf({ x: 1, y: 2, width: 0, height: 16 }), {
      x: 1,
      y: 2,
      width: 1,
      height: 16,
    });
    assert.equal(caretRectOf(null), null);
    assert.equal(caretRectOf({ x: 1, y: 2, width: 1 }), null);
    assert.equal(caretRectOf({ x: 1, y: 2, width: 1, height: 0 }), null);
    assert.equal(
      caretRectOf({ x: Number.NaN, y: 2, width: 1, height: 9 }),
      null,
    );
  });
});
