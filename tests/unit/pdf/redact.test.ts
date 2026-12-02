import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { Box } from '../../../shared/pdf/jobs';
import {
  MAX_TERM,
  type MarkedWord,
  REDACT_CHECKED,
  SPACING_HINTS,
  attachmentsRemoved,
  countTerms,
  hasTerm,
  overlaps,
  redactNote,
  termOf,
  termPattern,
  termsOf,
  withoutSpokenTerms,
  withoutTerms,
  wordsTaken,
} from '../../../shared/pdf/redact';

/** A word on one line, each character 10 points wide. */
function word(text: string, x: number, y = 0, hyphen = false): MarkedWord {
  const chars = [...text].map((_, i) => ({
    box: [x + i * 10, y, 10, 12] as Box,
  }));
  return { text, box: [x, y, text.length * 10, 12], chars, hyphen };
}

describe('where marks are', () => {
  test('boxes overlap when they share room, not when they only touch', () => {
    assert.equal(overlaps([0, 0, 10, 10], [5, 5, 10, 10]), true);
    assert.equal(overlaps([0, 0, 10, 10], [10, 0, 10, 10]), false);
    assert.equal(overlaps([0, 0, 10, 10], [0, 10, 10, 10]), false);
    assert.equal(overlaps([0, 0, 10, 10], [2, 2, 1, 1]), true);
  });

  test('a word is taken whole when any of its letters is marked', () => {
    const words = [word('Meet', 0), word('Zanzibar', 50), word('now', 140)];
    // Over the "Z" alone.
    const taken = wordsTaken(words, [[52, 2, 4, 4]]);
    assert.deepEqual(taken, { words: [1], texts: ['Zanzibar'] });
  });

  test('a word in the box around a mark but with no letter under it stays', () => {
    // An italic word's box can reach past its letters: only the letters
    // count.
    const slanted: MarkedWord = {
      text: 'ab',
      box: [0, 0, 40, 12],
      chars: [{ box: [0, 0, 10, 12] }, { box: [10, 0, 10, 12] }],
      hyphen: false,
    };
    assert.deepEqual(wordsTaken([slanted], [[30, 0, 10, 12]]).words, []);
  });

  test('a word broken over two lines by a hyphen is taken whole', () => {
    const words = [
      word('Zanzi-', 0, 0, true),
      word('bar', 0, 20),
      word('trip', 40, 20),
    ];
    for (const mark of [
      [2, 2, 4, 4],
      [2, 22, 4, 4],
    ] as Box[]) {
      assert.deepEqual(wordsTaken(words, [mark]), {
        words: [0, 1],
        texts: ['Zanzibar'],
      });
    }
  });

  test('nothing marked takes nothing', () => {
    assert.deepEqual(wordsTaken([word('Meet', 0)], []), {
      words: [],
      texts: [],
    });
  });
});

describe('what is looked for', () => {
  test('a word is looked for without the punctuation around it', () => {
    assert.equal(termOf('Zanzibar.'), 'Zanzibar');
    assert.equal(termOf('(Zanzibar),'), 'Zanzibar');
    assert.equal(termOf('“Zanzibar”'), 'Zanzibar');
    assert.equal(termOf('a@b.com'), 'a@b.com');
    assert.equal(termOf('+44-20-7946'), '44-20-7946');
  });

  test('a word of fewer than two letters or numbers is never looked for', () => {
    for (const text of ['a', '.', '—', '7.', '', ' ']) {
      assert.equal(termOf(text), null, text);
    }
    assert.equal(termOf('42'), '42');
    assert.equal(termOf('x'.repeat(MAX_TERM + 1)), null);
  });

  test('each word is looked for once, whatever its case', () => {
    assert.deepEqual(termsOf(['Zanzibar', 'ZANZIBAR.', 'a', 'Pemba']), [
      'Zanzibar',
      'Pemba',
    ]);
  });

  test('words are found whole and in any case', () => {
    const pattern = termPattern(['art', 'Zanzibar'])!;
    assert.equal(hasTerm('Smart plans', pattern), false);
    assert.equal(hasTerm('Art plans', pattern), true);
    assert.equal(hasTerm('to ZANZIBAR!', pattern), true);
    assert.equal(hasTerm('Zanzibari', pattern), false);
    assert.equal(hasTerm('https://example.com/Zanzibar', pattern), true);
    // Found twice in a row, as a pattern that keeps its place might not.
    assert.equal(hasTerm('Art', pattern), true);
    assert.equal(hasTerm('Art', pattern), true);
  });

  test('a word that starts another is never found in it', () => {
    const pattern = termPattern(['New', 'New York'])!;
    assert.equal(withoutTerms('Go to New York now', pattern), 'Go to now');
  });

  test('what a pattern means in a word is only that word', () => {
    const pattern = termPattern(['a.b', '(x)'])!;
    assert.equal(hasTerm('aXb', pattern), false);
    assert.equal(hasTerm('see a.b here', pattern), true);
    assert.equal(termPattern([]), null);
  });

  test('words are counted by the word, whatever their case', () => {
    const pattern = termPattern(['Zanzibar', 'Pemba'])!;
    assert.deepEqual(
      [...countTerms('Zanzibar, then zanzibar, then Pemba', pattern)],
      [
        ['zanzibar', 2],
        ['pemba', 1],
      ],
    );
  });
});

describe('taking words out of text', () => {
  const pattern = termPattern(['Zanzibar'])!;

  test('the spaces left are made one again', () => {
    assert.equal(withoutTerms('Plans for Zanzibar', pattern), 'Plans for');
    assert.equal(withoutTerms('Zanzibar trip', pattern), 'trip');
    assert.equal(withoutTerms('Meet in Zanzibar now', pattern), 'Meet in now');
    assert.equal(withoutTerms('Remember Zanzibar.', pattern), 'Remember.');
    assert.equal(withoutTerms('Zanzibar', pattern), '');
  });

  test('text without the word is given back as it was', () => {
    assert.equal(withoutTerms('  two  spaces ', pattern), '  two  spaces ');
  });

  test('a composed accent is found however it was written', () => {
    const accented = termPattern(['Café'])!;
    assert.equal(withoutTerms('Le Café bleu', accented), 'Le bleu');
  });
});

describe('the note', () => {
  test('says what was checked, any files removed, and what spacing tells', () => {
    assert.equal(redactNote(0), `${REDACT_CHECKED} ${SPACING_HINTS}`);
    assert.equal(
      redactNote(2),
      `${REDACT_CHECKED} ${attachmentsRemoved(2)} ${SPACING_HINTS}`,
    );
    assert.match(attachmentsRemoved(1), /^An attached file/);
    assert.ok(redactNote(9).length < 1_000);
  });
});

describe('words a drawing gives in place of its letters', () => {
  const pattern = termPattern(['Zanzibar'])!;
  /** UTF-16 text as the scrubber writes it. */
  const hex = (text: string) =>
    `<FEFF${[...text].map((c) => c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')).join('')}>`;

  test('the word is taken out of what is read out and copied', () => {
    assert.equal(
      withoutSpokenTerms(
        '/Span <</ActualText (Meet in Zanzibar)>> BDC BT (x) Tj ET EMC',
        pattern,
      ),
      `/Span <</ActualText ${hex('Meet in')}>> BDC BT (x) Tj ET EMC`,
    );
    assert.equal(
      withoutSpokenTerms('/Figure <</Alt(Zanzibar map)>> BDC EMC', pattern),
      `/Figure <</Alt${hex('map')}>> BDC EMC`,
    );
  });

  test('strings written in any way are read', () => {
    // An octal letter, escaped brackets and brackets in pairs.
    assert.equal(
      withoutSpokenTerms(
        '/Span <</E (Zan\\172ibar \\(far\\) (yes))>> BDC EMC',
        pattern,
      ),
      `/Span <</E ${hex('(far) (yes)')}>> BDC EMC`,
    );
    // UTF-16, in hex.
    assert.equal(
      withoutSpokenTerms(
        `/Span <</ActualText ${hex('to Zanzibar')}>> BDC`,
        pattern,
      ),
      `/Span <</ActualText ${hex('to')}>> BDC`,
    );
  });

  test('strings that are drawn, comments and pictures are never read as keys', () => {
    for (const content of [
      'BT (/ActualText \\(Zanzibar\\)) Tj ET',
      '% /ActualText (Zanzibar)\nBT ET',
      'BI /W 2 /H 1 ID /ActualText (Zanzibar) EI Q',
      '/Span <</ActualText (Pemba)>> BDC EMC',
      '/E gs (Zanzibar) Tj',
    ]) {
      assert.equal(withoutSpokenTerms(content, pattern), null, content);
    }
  });
});
