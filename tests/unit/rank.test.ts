import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { matchScore, normalize, rank } from '../../shared/launcher/rank';
import type { LauncherItem } from '../../shared/launcher/types';

const tool = (title: string, keywords?: string[]): LauncherItem => ({
  id: `tool:${title.toLowerCase().replace(/ /g, '-')}`,
  source: 'tool',
  title,
  keywords,
});

const titles = (items: LauncherItem[]) => items.map((item) => item.title);

describe('normalize', () => {
  test('lower-cases, strips accents, trims and collapses spaces', () => {
    assert.equal(normalize('  Résumé   Ñandú\tGIF  '), 'resume nandu gif');
  });
});

describe('matchScore', () => {
  test('title starts with the query: 1.0', () => {
    assert.equal(matchScore('trim', tool('Trim Video')), 1);
  });

  test('a later word starts with the query: 0.92', () => {
    assert.equal(matchScore('vid', tool('Trim Video')), 0.92);
    // The query may run on across words.
    assert.equal(matchScore('to gif', tool('Video to GIF')), 0.92);
  });

  test('the query matches the initials: 0.9', () => {
    assert.equal(matchScore('cv', tool('Convert Video')), 0.9);
    assert.equal(matchScore('vtg', tool('Video to GIF')), 0.9);
    // Spaces in the query don't stop an initials match.
    assert.equal(matchScore('v t g', tool('Video to GIF')), 0.9);
  });

  test('a keyword starts with the query: 0.85', () => {
    assert.equal(
      matchScore('cut', tool('Trim Video', ['cut', 'shorten'])),
      0.85,
    );
  });

  test('the title contains the query: 0.7', () => {
    assert.equal(matchScore('ide', tool('Trim Video')), 0.7);
  });

  test('a keyword contains the query: 0.6', () => {
    assert.equal(matchScore('ort', tool('Trim Video', ['shorten'])), 0.6);
  });

  test('no match: 0', () => {
    assert.equal(matchScore('zip', tool('Trim Video', ['cut'])), 0);
  });

  test('the best rule wins', () => {
    // "vi" is a keyword prefix (0.85) and a word prefix (0.92).
    assert.equal(matchScore('vi', tool('Trim Video', ['visual'])), 0.92);
  });

  test('case and accents are ignored on both sides', () => {
    assert.equal(matchScore('resume', tool('Résumé Builder')), 1);
    assert.equal(matchScore('RÉSUMÉ', tool('resume builder')), 1);
  });

  test('an empty or blank query scores 0', () => {
    assert.equal(matchScore('   ', tool('Trim Video')), 0);
  });
});

describe('rank', () => {
  const items = [
    tool('Trim Video', ['cut']),
    tool('Video to GIF'),
    tool('Convert Video'),
    tool('Extract Audio'),
    tool('Trim Audio', ['cut']),
  ];

  test('best score first, non-matches dropped', () => {
    assert.deepEqual(titles(rank('vid', items)), [
      'Video to GIF', // 1.0
      'Convert Video', // 0.92
      'Trim Video', // 0.92
    ]);
  });

  test('equal scores are ordered by title', () => {
    assert.deepEqual(titles(rank('trim', items)), ['Trim Audio', 'Trim Video']);
    assert.deepEqual(titles(rank('cut', items)), ['Trim Audio', 'Trim Video']);
  });

  test('accents: "resume" finds "Résumé"', () => {
    assert.deepEqual(titles(rank('resume', [tool('Résumé'), tool('Trim')])), [
      'Résumé',
    ]);
  });

  test('an empty query gives no results', () => {
    assert.deepEqual(rank('', items), []);
    assert.deepEqual(rank('   ', items), []);
  });

  test('at most `limit` results, 8 by default', () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      tool(`Tool ${String(i).padStart(2, '0')}`),
    );
    assert.equal(rank('tool', many).length, 8);
    assert.deepEqual(titles(rank('tool', many, 2)), ['Tool 00', 'Tool 01']);
  });

  test("doesn't change the list it was given", () => {
    const before = titles(items);
    rank('video', items);
    assert.deepEqual(titles(items), before);
  });
});
