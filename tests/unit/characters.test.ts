// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { CHARACTER_LANGUAGES } from '../../shared/launcher/characters/data/languages';
import {
  characterKept,
  type CharacterKept,
  clearRecents,
  KEYWORD_REFUSALS,
  MAX_KEYWORD_LENGTH,
  MAX_OWN_KEYWORDS,
  MAX_RECENT,
  NOTHING_KEPT,
  setOwnKeywords,
  usedCharacter,
} from '../../shared/launcher/characters/kept';
import { characterLanguages } from '../../shared/launcher/characters/language';
import {
  browseCharacters,
  RECENTS_TITLE,
  searchCharacters,
} from '../../shared/launcher/characters/search';
import {
  CHARACTER_BASE,
  type CharacterNames,
  characterSet,
  ENGLISH_NAMES,
  englishCharacters,
} from '../../shared/launcher/characters/set';
import {
  SKIN_TONES,
  skinTone,
  skinToneForms,
  takesSkinTone,
  withoutSkinTone,
  withSkinTone,
} from '../../shared/launcher/characters/skinTone';

const DATA = path.join(
  import.meta.dirname,
  '../../shared/launcher/characters/data',
);

const names = (language: string): CharacterNames =>
  JSON.parse(readFileSync(path.join(DATA, `${language}.json`), 'utf8'));

const set = englishCharacters();
const found = (query: string, kept: CharacterKept = NOTHING_KEPT) =>
  searchCharacters(set, query, kept).map((one) => one.character);

describe('character search', () => {
  test('“thumbs” finds 👍 first, then 👎', () => {
    assert.deepEqual(found('thumbs').slice(0, 2), ['👍', '👎']);
    assert.equal(
      searchCharacters(set, 'thumbs', NOTHING_KEPT)[0].name,
      'thumbs up',
    );
  });

  test('by a search word, by part of a word, whatever the case or accents', () => {
    assert.ok(found('like').includes('👍'));
    assert.ok(found('THUMB').includes('👍'));
    assert.equal(found('euro')[0], '€');
    assert.ok(found('pinata').includes('🪅'));
    assert.ok(found('+1').includes('👍'));
  });

  test('every word typed must match, in any order', () => {
    assert.equal(found('up thumbs')[0], '👍');
    assert.ok(!found('thumbs down').includes('👍'));
    assert.deepEqual(found('thumbs zebra'), []);
  });

  test('a name counts for more than a search word, a whole name for most', () => {
    // An anchor only has "ship" among its search words.
    const ship = found('ship');
    assert.equal(ship[0], '🚢');
    assert.ok(ship.indexOf('🛳️') < ship.indexOf('⚓'));
    assert.ok(ship.includes('⚓'));
    assert.equal(found('right arrow')[0], '➡️');
    assert.equal(found('arrow')[0], '💘');
    assert.equal(found('dog')[0], '🐕');
  });

  test('symbols that aren’t emoji are found too', () => {
    assert.ok(found('arrow').includes('→'));
    assert.ok(found('infinity').includes('∞'));
    assert.ok(found('pound').includes('£'));
  });

  test('a character typed finds itself, in the form typed', () => {
    assert.deepEqual(found('👍'), ['👍']);
    assert.deepEqual(found('👍🏿', { ...NOTHING_KEPT, tone: 'light' }), ['👍🏿']);
    assert.deepEqual(found('→'), ['→']);
  });

  test('nothing for an empty search, signs alone, or nonsense', () => {
    for (const query of ['', '   ', '~~~', 'qqqqzzzz']) {
      assert.deepEqual(found(query), [], query);
    }
  });

  test('no more than asked for', () => {
    assert.equal(searchCharacters(set, 'a', NOTHING_KEPT, 7).length, 7);
    assert.deepEqual(searchCharacters(set, 'a', NOTHING_KEPT, 0), []);
    assert.ok(found('a').length <= 120);
  });

  test('those that match alike go by which was used most lately', () => {
    assert.deepEqual(found('thumbs').slice(0, 2), ['👍', '👎']);
    const kept = usedCharacter(NOTHING_KEPT, set, '👎');
    assert.deepEqual(found('thumbs', kept).slice(0, 2), ['👎', '👍']);
  });
});

describe('skin tones', () => {
  test('a tone goes on a character that takes one', () => {
    assert.equal(withSkinTone(set, '👍', 'medium'), '👍🏽');
    assert.equal(withSkinTone(set, '👍🏻', 'dark'), '👍🏿');
    assert.equal(withSkinTone(set, '👍🏿', null), '👍');
    // The tone takes the place of the variation selector, and goes on
    // both people.
    assert.equal(withSkinTone(set, '🕵️‍♂️', 'light'), '🕵🏻‍♂️');
    assert.equal(withSkinTone(set, '🧑‍🤝‍🧑', 'dark'), '🧑🏿‍🤝‍🧑🏿');
  });

  test('and never on one that doesn’t', () => {
    // A family is made of people, but Unicode lists no toned families.
    for (const character of ['❤️', '🇩🇪', '→', '😀', '👨‍👩‍👧', 'x', '']) {
      assert.equal(takesSkinTone(set, character), false, character);
      for (const tone of SKIN_TONES) {
        assert.equal(withSkinTone(set, character, tone), character);
      }
    }
    assert.deepEqual(skinToneForms(set, '❤️'), ['❤️']);
    assert.deepEqual(skinToneForms(set, 'x'), ['x']);
  });

  test('every toned form is an emoji Unicode lists', () => {
    // Asked of this machine's own Unicode tables, which may be older than
    // the data: a character they don't know yet is passed over.
    const listed = /^\p{RGI_Emoji}$/v;
    let checked = 0;
    for (const one of set.characters) {
      if (!one.toned || !listed.test(one.character)) continue;
      const forms = skinToneForms(set, one.character);
      assert.equal(forms.length, 6);
      assert.equal(new Set(forms).size, 6);
      // Tones for a character can come in a later Unicode than the character
      // itself: tables that know none of its toned forms pass it over too.
      const toned = forms.filter((form) => form !== one.character);
      if (!toned.some((form) => listed.test(form))) continue;
      for (const form of forms) {
        assert.ok(listed.test(form), `${one.character} → ${form}`);
        assert.equal(withoutSkinTone(set, form), one.character);
      }
      checked += 1;
    }
    assert.ok(checked > 250, `${checked} checked`);
  });

  test('no emoji that takes a tone is left without one', () => {
    const listed = /^\p{RGI_Emoji}$/v;
    for (const one of set.characters) {
      const light = `${one.character.replaceAll('\uFE0F', '')}\u{1F3FB}`;
      if (listed.test(light)) assert.ok(one.toned, one.character);
    }
  });

  test('searching and browsing use the tone kept, where it applies', () => {
    const kept = { ...NOTHING_KEPT, tone: skinTone('medium-dark') };
    const [thumb] = searchCharacters(set, 'thumbs up', kept);
    assert.deepEqual(thumb, {
      character: '👍🏾',
      plain: '👍',
      name: 'thumbs up',
      toned: true,
    });
    const [heart] = searchCharacters(set, 'red heart', kept);
    assert.equal(heart.character, '❤️');
    assert.equal(heart.toned, false);
  });

  test('a tone that isn’t one is no tone', () => {
    for (const value of ['purple', '', 3, null, undefined, {}]) {
      assert.equal(skinTone(value), null);
    }
    assert.equal(skinTone('dark'), 'dark');
  });
});

describe('characters used lately', () => {
  test('the newest first, each once, whatever its tone', () => {
    let kept = NOTHING_KEPT;
    for (const used of ['👍', '🎉', '→', '👍🏽', '🎉']) {
      kept = usedCharacter(kept, set, used);
    }
    assert.deepEqual(kept.recents, ['🎉', '👍🏽', '→']);
  });

  test('no more than the most kept, the oldest leaving', () => {
    let kept = NOTHING_KEPT;
    const used = set.characters.slice(0, MAX_RECENT + 5);
    for (const one of used) kept = usedCharacter(kept, set, one.character);
    assert.equal(kept.recents.length, MAX_RECENT);
    assert.equal(kept.recents[0], used.at(-1)?.character);
    assert.ok(!kept.recents.includes(used[0].character));
  });

  test('what isn’t a listed character is never kept', () => {
    for (const used of ['x', 'thumbs', '', '👍👍', 7, null, ['👍']]) {
      assert.equal(usedCharacter(NOTHING_KEPT, set, used), NOTHING_KEPT);
    }
  });

  test('they lead what is browsed, in the form used, and clear away', () => {
    let kept: CharacterKept = { ...NOTHING_KEPT, tone: 'light' };
    kept = usedCharacter(kept, set, '👍🏿');
    kept = usedCharacter(kept, set, '∞');
    const sections = browseCharacters(set, kept);
    assert.equal(sections[0].title, RECENTS_TITLE);
    assert.deepEqual(
      sections[0].characters.map((one) => one.character),
      ['∞', '👍🏿'],
    );
    assert.equal(sections[1].title, 'Smileys and Emotion');
    // Elsewhere it is in the tone kept.
    const people = sections.find((one) => one.title === 'People and Body');
    assert.ok(people?.characters.some((one) => one.character === '👍🏻'));

    const cleared = browseCharacters(set, clearRecents(kept));
    assert.equal(cleared[0].title, 'Smileys and Emotion');
    assert.equal(cleared.length, set.groups.length);
    assert.ok(cleared.every((section) => section.characters.length > 0));
  });
});

describe('a person’s own search words', () => {
  const give = (character: unknown, words: unknown, kept = NOTHING_KEPT) =>
    setOwnKeywords(kept, set, character, words);

  test('find the character, ahead of those that only match', () => {
    const given = give('🦆', ['Deploy', 'ship it']);
    assert.ok(given.ok);
    assert.deepEqual(given.kept.own, { '🦆': ['deploy', 'ship it'] });
    assert.equal(found('deploy', given.kept)[0], '🦆');
    assert.equal(found('ship', given.kept)[0], '🦆');
    assert.ok(found('ship').length > 0 && found('ship')[0] !== '🦆');
    assert.deepEqual(found('deploy'), []);
  });

  test('go with the character whatever its tone, and can be taken away', () => {
    const given = give('👍🏽', ['lgtm']);
    assert.ok(given.ok);
    assert.deepEqual(Object.keys(given.kept.own), ['👍']);
    const toned = { ...given.kept, tone: skinTone('dark') };
    assert.equal(found('lgtm', toned)[0], '👍🏿');
    const taken = give('👍', [], given.kept);
    assert.ok(taken.ok);
    assert.deepEqual(taken.kept.own, {});
  });

  test('are refused for a character that isn’t listed', () => {
    for (const character of ['x', '', 'thumbs', 5, null]) {
      assert.deepEqual(give(character, ['word']), {
        ok: false,
        why: 'unknown-character',
      });
    }
  });

  test('are refused when not words, too many or too long', () => {
    const bad: Array<[unknown, string]> = [
      ['word', 'not-words'],
      [[7], 'not-words'],
      [['!!!'], 'not-words'],
      [[' '], 'not-words'],
      [['x'.repeat(MAX_KEYWORD_LENGTH + 1)], 'too-long'],
      [
        Array.from({ length: MAX_OWN_KEYWORDS + 1 }, (_, at) => `word${at}`),
        'too-many',
      ],
    ];
    for (const [words, why] of bad) {
      assert.deepEqual(give('👍', words), { ok: false, why });
    }
    for (const message of Object.values(KEYWORD_REFUSALS)) {
      assert.match(message, /^[A-Z].*\.$/);
    }
  });
});

describe('what was stored about characters', () => {
  test('comes back as it was kept', () => {
    let kept: CharacterKept = { ...NOTHING_KEPT, tone: 'medium' };
    kept = usedCharacter(kept, set, '👍🏽');
    kept = usedCharacter(kept, set, '→');
    const given = setOwnKeywords(kept, set, '🦆', ['deploy']);
    assert.ok(given.ok);
    const stored = JSON.parse(JSON.stringify(given.kept));
    assert.deepEqual(characterKept(stored, set), given.kept);
  });

  test('with everything that can’t be trusted dropped', () => {
    const kept = characterKept(
      {
        recents: ['→', 'x', 9, '👍', '👍🏽', null],
        own: { '🦆': ['deploy'], nope: ['word'], '👍': 'lgtm', '→': [3] },
        tone: 'green',
        extra: true,
      },
      set,
    );
    assert.deepEqual(kept, {
      recents: ['→', '👍'],
      own: { '🦆': ['deploy'] },
      tone: null,
    });
    for (const value of [null, undefined, 'text', 4, [], { recents: 'no' }]) {
      assert.deepEqual(characterKept(value, set), NOTHING_KEPT);
    }
  });
});

describe('the character data', () => {
  const count = CHARACTER_BASE.groups.reduce(
    (sum, group) => sum + group.characters.length,
    0,
  );

  test('lists each character once, each with an English name', () => {
    assert.equal(set.characters.length, count);
    assert.ok(count > 2000);
    assert.equal(
      new Set(set.characters.map((one) => one.character)).size,
      count,
    );
    for (const one of set.characters) assert.ok(one.name, one.character);
    assert.deepEqual(
      set.groups.map((group) => group.title),
      [
        'Smileys and Emotion',
        'People and Body',
        'Animals and Nature',
        'Food and Drink',
        'Travel and Places',
        'Activities',
        'Objects',
        'Symbols',
        'Flags',
        'Arrows',
        'Currency',
        'Maths',
        'Shapes',
        'Punctuation',
        'Other Signs',
      ],
    );
  });

  test('has a file for each language listed, and no other', () => {
    const files = readdirSync(DATA)
      .filter((file) => file.endsWith('.json') && file !== 'base.json')
      .map((file) => file.replace(/\.json$/, ''))
      .sort();
    assert.deepEqual(
      files,
      CHARACTER_LANGUAGES.map((one) => one.language).sort(),
    );
    for (const { language, parent } of CHARACTER_LANGUAGES) {
      const file = names(language);
      assert.equal(file.language, language);
      assert.equal(file.parent, parent);
      assert.equal(file.lines.length, count, language);
      // A whole language names nearly everything (Unicode's Danish has no
      // names for flags, which stay in English); a regional file only what
      // it says differently.
      const named = file.lines.filter(Boolean).length;
      if (parent === null) assert.ok(named > count * 0.85, language);
      else assert.ok(named > 0 && named < count * 0.6, language);
    }
  });

  test('what one Mac loads stays under 600 KB', () => {
    const size = (file: string) => statSync(path.join(DATA, file)).size;
    for (const { language } of CHARACTER_LANGUAGES) {
      const loaded = characterLanguages([language]);
      const bytes = loaded.reduce(
        (sum, one) => sum + size(`${one}.json`),
        size('base.json'),
      );
      assert.ok(bytes < 600 * 1024, `${language}: ${bytes} bytes`);
    }
  });

  test('another language is searched beside English', () => {
    const german = characterSet(CHARACTER_BASE, [ENGLISH_NAMES, names('de')]);
    const thumb = german.byForm.get('👍');
    assert.equal(thumb?.name, 'Daumen hoch');
    const search = (query: string) =>
      searchCharacters(german, query, NOTHING_KEPT)[0]?.character;
    assert.equal(search('daumen'), '👍');
    assert.equal(search('thumbs'), '👍');
    assert.equal(search('gebaeck') ?? null, null);
    assert.equal(search('Bär'), '🐻');
    assert.equal(search('bar'), '🐻');
  });

  test('a regional file changes only what it says differently', () => {
    const british = characterSet(CHARACTER_BASE, [
      ENGLISH_NAMES,
      names('en-GB'),
    ]);
    assert.equal(british.byForm.get('🍬')?.name, 'sweet');
    assert.equal(british.byForm.get('👍')?.name, 'thumbs up');
    const search = (query: string) =>
      searchCharacters(british, query, NOTHING_KEPT)[0]?.character;
    assert.equal(search('sweet'), '🍬');
    assert.equal(search('candy'), '🍬');
  });

  test('writing without spaces is found inside a name', () => {
    const japanese = characterSet(CHARACTER_BASE, [ENGLISH_NAMES, names('ja')]);
    const name = japanese.byForm.get('🐕')?.name ?? '';
    assert.ok(name.length > 0);
    const all = searchCharacters(japanese, name, NOTHING_KEPT);
    assert.equal(all[0].character, '🐕');
    const inside = searchCharacters(japanese, name.slice(-1), NOTHING_KEPT);
    assert.ok(inside.some((one) => one.character === '🐕'));
  });

  test('a file for another base is left out, not misread', () => {
    const short = { language: 'xx', parent: null, lines: ['wrong|name'] };
    for (const bad of [short, null, 'text', { lines: 'no' }, {}]) {
      const made = characterSet(CHARACTER_BASE, [ENGLISH_NAMES, bad]);
      assert.equal(made.characters[0].name, set.characters[0].name);
    }
    const none = characterSet(CHARACTER_BASE, []);
    assert.equal(none.characters.length, count);
    assert.deepEqual(searchCharacters(none, 'thumbs', NOTHING_KEPT), []);
  });
});

describe('the languages loaded for a Mac', () => {
  test('English always, then the Mac’s language and what it rests on', () => {
    const cases: Array<[string[], string[]]> = [
      [['en-US'], ['en']],
      [['en'], ['en']],
      [['en-CA'], ['en']],
      [['en-GB'], ['en', 'en-GB']],
      [['en-NZ'], ['en', 'en-GB']],
      [['en-AU'], ['en', 'en-GB', 'en-AU']],
      [
        ['de-DE', 'en-US'],
        ['en', 'de'],
      ],
      [['de-AT'], ['en', 'de']],
      [['es-ES'], ['en', 'es']],
      [['es-MX'], ['en', 'es', 'es-419', 'es-MX']],
      [['es-AR'], ['en', 'es', 'es-419']],
      [['pt-BR'], ['en', 'pt']],
      [['pt-AO'], ['en', 'pt', 'pt-PT']],
      [['fr-CA'], ['en', 'fr', 'fr-CA']],
      [['nb-NO'], ['en', 'no']],
      [['zh-Hans-CN'], ['en', 'zh']],
      [['zh-CN'], ['en', 'zh']],
      [['zh-TW'], ['en', 'zh-Hant']],
      [['zh-Hant'], ['en', 'zh-Hant']],
      [['zh-HK'], ['en', 'zh-Hant', 'zh-Hant-HK']],
      [['ja-JP'], ['en', 'ja']],
    ];
    for (const [preferred, files] of cases) {
      assert.deepEqual(characterLanguages(preferred), files, preferred[0]);
    }
  });

  test('English alone for a language there is no file for, or none', () => {
    // Only the first language counts: it is the one the Mac is set to.
    for (const preferred of [
      [],
      ['cy-GB'],
      ['cy-GB', 'de-DE'],
      ['not a language'],
      ['../../etc/passwd'],
      [''],
      [7],
      [null],
    ]) {
      assert.deepEqual(characterLanguages(preferred), ['en']);
    }
  });
});
