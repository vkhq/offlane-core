// SPDX-License-Identifier: GPL-3.0-or-later
// Cut by Words' edit list, as its page holds it: words struck out and put
// back, Restore All, words put right, Undo and Redo of each, Find, and the
// stretches the page plays and the tool keeps.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  canRedo,
  canUndo,
  findWords,
  FIX_EMPTY,
  FIX_LONG,
  fixedWords,
  fixProblem,
  fixWord,
  isStruck,
  MAX_FOUND,
  MAX_UNDO,
  noEdits,
  redoEdit,
  restoreAll,
  restoreWords,
  skipAt,
  spansToKeep,
  spansToSkip,
  struckCount,
  strikeWords,
  undoEdit,
  type WordEdits,
  wordText,
} from '../../../shared/media/wordEdits';
import type { TimedWord } from '../../../shared/text/words';

/** Words of `text`, each 0.4 s long with 0.1 s between. */
function wordsOf(text: string): TimedWord[] {
  return text.split(' ').map((word, index) => ({
    text: word,
    start: index * 0.5,
    end: index * 0.5 + 0.4,
  }));
}

const talk = wordsOf('So the plan is simple. Um, we ship on Friday.');

describe('striking words out', () => {
  test('Delete strikes the words chosen, in either order, joined', () => {
    let edits = strikeWords(noEdits(), talk.length, 3, 2);
    assert.deepEqual(edits.struck, [{ from: 2, to: 3 }]);
    edits = strikeWords(edits, talk.length, 4, 5);
    assert.deepEqual(edits.struck, [{ from: 2, to: 5 }]);
    edits = strikeWords(edits, talk.length, 8, 8);
    assert.deepEqual(edits.struck, [
      { from: 2, to: 5 },
      { from: 8, to: 8 },
    ]);
    assert.equal(struckCount(edits), 5);
    assert.ok(isStruck(edits, 2) && isStruck(edits, 8));
    assert.ok(!isStruck(edits, 6) && !isStruck(edits, 0));
  });

  test('words already struck, or none, change nothing and add no step', () => {
    const once = strikeWords(noEdits(), talk.length, 1, 3);
    assert.equal(strikeWords(once, talk.length, 2, 3), once);
    assert.equal(strikeWords(once, talk.length, 50, 60), once);
    assert.equal(strikeWords(once, talk.length, 1.5, 3), once);
    assert.equal(strikeWords(once, 0, 0, 0), once);
    assert.equal(once.undo.length, 1);
  });

  test('a choice past the end is kept to the words there are', () => {
    const edits = strikeWords(noEdits(), talk.length, 7, 500);
    assert.deepEqual(edits.struck, [{ from: 7, to: talk.length - 1 }]);
  });

  test('words put back split a run, and none struck changes nothing', () => {
    let edits = strikeWords(noEdits(), talk.length, 0, 6);
    edits = restoreWords(edits, talk.length, 2, 3);
    assert.deepEqual(edits.struck, [
      { from: 0, to: 1 },
      { from: 4, to: 6 },
    ]);
    assert.equal(restoreWords(edits, talk.length, 8, 9), edits);
  });

  test('Restore All puts every word back, and Undo takes it back', () => {
    let edits = strikeWords(noEdits(), talk.length, 0, 1);
    edits = strikeWords(edits, talk.length, 5, 6);
    edits = fixWord(edits, talk, 7, 'shipped');
    const all = restoreAll(edits);
    assert.deepEqual(all.struck, []);
    assert.equal(all.fixes.get(7), 'shipped');
    assert.equal(restoreAll(all), all);
    assert.deepEqual(undoEdit(all).struck, edits.struck);
  });
});

describe('Undo and Redo', () => {
  test('each step is undone and made again in order', () => {
    const states: WordEdits[] = [noEdits()];
    states.push(strikeWords(states.at(-1)!, talk.length, 0, 1));
    states.push(fixWord(states.at(-1)!, talk, 4, 'Um'));
    states.push(strikeWords(states.at(-1)!, talk.length, 5, 5));
    states.push(restoreWords(states.at(-1)!, talk.length, 0, 0));
    let edits = states.at(-1)!;
    for (let at = states.length - 2; at >= 0; at--) {
      assert.ok(canUndo(edits));
      edits = undoEdit(edits);
      assert.deepEqual(edits.struck, states[at].struck);
      assert.deepEqual([...edits.fixes], [...states[at].fixes]);
    }
    assert.ok(!canUndo(edits));
    assert.equal(undoEdit(edits), edits);
    for (let at = 1; at < states.length; at++) {
      assert.ok(canRedo(edits));
      edits = redoEdit(edits);
      assert.deepEqual(edits.struck, states[at].struck);
      assert.deepEqual([...edits.fixes], [...states[at].fixes]);
    }
    assert.ok(!canRedo(edits));
    assert.equal(redoEdit(edits), edits);
  });

  test('a new step after Undo leaves nothing to redo', () => {
    let edits = strikeWords(noEdits(), talk.length, 0, 0);
    edits = undoEdit(edits);
    assert.ok(canRedo(edits));
    edits = strikeWords(edits, talk.length, 3, 3);
    assert.ok(!canRedo(edits));
    assert.deepEqual(edits.struck, [{ from: 3, to: 3 }]);
  });

  test('the edits held before a step are never changed by it', () => {
    const before = strikeWords(noEdits(), talk.length, 0, 2);
    const kept = JSON.stringify(before.struck);
    restoreWords(before, talk.length, 1, 1);
    strikeWords(before, talk.length, 3, 4);
    fixWord(before, talk, 0, 'Well');
    assert.equal(JSON.stringify(before.struck), kept);
    assert.equal(before.fixes.size, 0);
  });

  test('only the last steps are kept to undo', () => {
    let edits = noEdits();
    for (let index = 0; index < MAX_UNDO + 50; index++) {
      edits = strikeWords(edits, 10_000, index * 2, index * 2);
    }
    assert.equal(edits.undo.length, MAX_UNDO);
    for (let index = 0; index < MAX_UNDO; index++) edits = undoEdit(edits);
    assert.equal(struckCount(edits), 50);
  });
});

describe('putting a misheard word right', () => {
  test('shows the word as said, and as heard again once it is the same', () => {
    let edits = fixWord(noEdits(), talk, 9, ' Friday!\n');
    assert.equal(wordText(talk, edits, 9), 'Friday!');
    assert.equal(fixedWords(talk, edits.fixes)[9].text, 'Friday!');
    edits = fixWord(edits, talk, 9, 'Friday.');
    assert.equal(edits.fixes.has(9), false);
    assert.equal(wordText(talk, edits, 9), 'Friday.');
    assert.equal(edits.undo.length, 2);
  });

  test('nothing, only punctuation, too much or no such word is refused', () => {
    const edits = noEdits();
    assert.equal(fixProblem('  '), FIX_EMPTY);
    assert.equal(fixProblem('…!'), FIX_EMPTY);
    assert.equal(fixProblem('a'.repeat(201)), FIX_LONG);
    assert.equal(fixProblem('New York'), null);
    assert.equal(fixWord(edits, talk, 0, ''), edits);
    assert.equal(fixWord(edits, talk, 0, '?!'), edits);
    assert.equal(fixWord(edits, talk, 0, 'a'.repeat(201)), edits);
    assert.equal(fixWord(edits, talk, talk.length, 'x'), edits);
    assert.equal(fixWord(edits, talk, -1, 'x'), edits);
    assert.equal(fixWord(edits, talk, 0, 'So'), edits);
  });
});

describe('Find', () => {
  const words = wordsOf('Café au lait, then CAFÉ again; the café closes.');

  test('finds words whatever their accents, capitals and punctuation', () => {
    assert.deepEqual(findWords(words, noEdits(), 'cafe', 'en'), [
      { from: 0, to: 0 },
      { from: 4, to: 4 },
      { from: 7, to: 7 },
    ]);
  });

  test('finds several words in a row, the last maybe only begun', () => {
    assert.deepEqual(findWords(words, noEdits(), 'au lai', 'en'), [
      { from: 1, to: 2 },
    ]);
    assert.deepEqual(findWords(words, noEdits(), 'the caf', 'en'), [
      { from: 6, to: 7 },
    ]);
    assert.deepEqual(findWords(words, noEdits(), 'lait again', 'en'), []);
  });

  test('finds words as they were put right, not as they were heard', () => {
    const edits = fixWord(noEdits(), words, 5, 'Tuesday');
    assert.deepEqual(findWords(words, edits, 'tuesday', 'en'), [
      { from: 5, to: 5 },
    ]);
    assert.deepEqual(findWords(words, edits, 'again', 'en'), []);
  });

  test('finds inside words in a language written without spaces', () => {
    const japanese: TimedWord[] = ['今日', 'は', '晴れ', 'です'].map(
      (text, index) => ({ text, start: index, end: index + 0.5 }),
    );
    assert.deepEqual(findWords(japanese, noEdits(), 'は晴', 'ja'), [
      { from: 1, to: 2 },
    ]);
  });

  test('nothing for an empty or overlong search, and at most MAX_FOUND', () => {
    assert.deepEqual(findWords(words, noEdits(), '  ', 'en'), []);
    assert.deepEqual(findWords(words, noEdits(), 'a'.repeat(201), 'en'), []);
    const many = wordsOf(
      Array(MAX_FOUND + 10)
        .fill('yes')
        .join(' '),
    );
    assert.equal(findWords(many, noEdits(), 'yes', 'en').length, MAX_FOUND);
  });
});

describe('what is played and kept', () => {
  test('nothing struck keeps the whole file', () => {
    assert.deepEqual(spansToKeep(talk, noEdits(), 6), [{ start: 0, end: 6 }]);
  });

  test('a struck sentence is cut with the pause after it, and skipped', () => {
    // "Um," and "we": cut from where "Um," starts to where "ship" starts.
    const edits = strikeWords(noEdits(), talk.length, 5, 6);
    const kept = spansToKeep(talk, edits, 6);
    assert.deepEqual(kept, [
      { start: 0, end: 2.5 },
      { start: 3.5, end: 6 },
    ]);
    assert.deepEqual(spansToSkip(kept, 6), [{ start: 2.5, end: 3.5 }]);
    assert.equal(skipAt(kept, 1), 1);
    assert.equal(skipAt(kept, 2.5), 3.5);
    assert.equal(skipAt(kept, 3), 3.5);
    assert.equal(skipAt(kept, 6), null);
  });

  test('everything struck keeps nothing, and plays nothing', () => {
    const edits = strikeWords(noEdits(), talk.length, 0, talk.length - 1);
    const kept = spansToKeep(talk, edits, 6);
    assert.deepEqual(kept, []);
    assert.equal(skipAt(kept, 0), null);
  });

  test('a two-hour talk stays quick to edit and to play', () => {
    // About 20,000 words: two hours of speech.
    const long: TimedWord[] = Array.from({ length: 20_000 }, (_, index) => ({
      text: `word${index}`,
      start: index * 0.36,
      end: index * 0.36 + 0.3,
    }));
    let best = Infinity;
    for (let tries = 0; tries < 5; tries++) {
      const began = performance.now();
      let edits = noEdits();
      for (let index = 0; index < 200; index++) {
        edits = strikeWords(edits, long.length, index * 90, index * 90 + 5);
      }
      for (let index = 0; index < 20_000; index += 7) isStruck(edits, index);
      const kept = spansToKeep(long, edits, 7200);
      for (let at = 0; at < 7200; at += 0.5) skipAt(kept, at);
      // The first cut is at the very start, so 200 stretches are left.
      assert.equal(kept.length, 200);
      best = Math.min(best, performance.now() - began);
    }
    assert.ok(best < 500, `${best} ms`);
  });
});
