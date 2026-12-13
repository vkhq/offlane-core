// SPDX-License-Identifier: GPL-3.0-or-later
// Mark Up Image's decisions: what a page may send, where each mark's parts
// go, the SVG drawn of them, and the page's undo.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type Mark,
  type MarkUp,
  type Measure,
  LINE_HEIGHT,
  MOST_LETTERS,
  MOST_MARKS,
  MOST_POINTS,
  MOST_STROKE_POINTS,
  NOTHING_MARKED,
  arrowHead,
  blurCell,
  layersOf,
  lettersUsed,
  markBox,
  markupSvg,
  onColour,
  pixelBox,
  readMarkUp,
  readWork,
  replacesPixels,
  runValues,
  saveReason,
  textLines,
} from '../../shared/images/markup';
import {
  addMark,
  canRedo,
  canUndo,
  changeMark,
  clearAll,
  markUpOf,
  moveMark,
  moved,
  nextStep,
  raiseMark,
  redo,
  removeMark,
  setCrop,
  startEditing,
  undo,
} from '../../shared/images/markupEdit';
import { checkOp } from '../../src/images/messages';

const arrow: Mark = {
  kind: 'arrow',
  from: [10, 10],
  to: [90, 40],
  colour: '#e5383b',
  width: 4,
};
const text: Mark = {
  kind: 'text',
  at: [20, 30],
  text: 'Hi\nthere',
  colour: '#000000',
  size: 20,
};
const step: Mark = {
  kind: 'step',
  at: [50, 50],
  number: 3,
  colour: '#ffd60a',
  size: 30,
};

/** Marks on a 200 by 100 picture, as a page sends them. */
const sent = (marks: unknown[], crop: unknown = null) => ({
  width: 200,
  height: 100,
  marks,
  crop,
});

/** Every letter half its size across, in a face like Noto Sans. */
const measure: Measure = { ascent: 1.069, descent: 0.293, advance: () => 0.5 };

describe('what a page may send', () => {
  test('every kind of mark is read, as sent', () => {
    const marks: Mark[] = [
      arrow,
      { ...arrow, kind: 'line' },
      { kind: 'box', box: [5, 5, 50, 20], colour: '#00aa00', width: 3 },
      { kind: 'oval', box: [5, 5, 50, 20], colour: '#00aa00', width: 3 },
      {
        kind: 'pen',
        points: [
          [1, 1],
          [2, 3],
        ],
        colour: '#000000',
        width: 2,
      },
      { kind: 'highlighter', points: [[1, 1]], colour: '#ffd60a', width: 20 },
      text,
      step,
      { kind: 'blur', box: [10, 10, 40, 20] },
      { kind: 'cover', box: [10, 10, 40, 20], colour: '#000000' },
    ];
    const read = readMarkUp(sent(marks, [0, 0, 100, 50]));
    assert.deepEqual(read, { ...sent(marks), crop: [0, 0, 100, 50] });
  });

  test('anything else, or out of range, is refused whole', () => {
    const bad: unknown[] = [
      { ...arrow, kind: 'star' },
      { ...arrow, colour: 'red' },
      { ...arrow, colour: '#e5383b; fill:url(x)' },
      { ...arrow, width: 0 },
      { ...arrow, width: 201 },
      { ...arrow, from: [Number.NaN, 1] },
      { ...arrow, to: [100_000, 1] },
      { ...arrow, from: [1] },
      { ...text, text: '   ' },
      { ...text, text: 'a\u0000b' },
      { ...text, text: 'x'.repeat(1001) },
      { ...text, text: 'x\n'.repeat(50) },
      { ...text, size: 5 },
      { ...step, number: 0 },
      { ...step, number: 1.5 },
      { ...step, number: 1000 },
      { kind: 'pen', points: [], colour: '#000000', width: 2 },
      { kind: 'cover', box: [0, 0, 10, 10] },
      { kind: 'blur', box: [0, 0, 0, 10] },
      null,
      [],
      'arrow',
    ];
    for (const mark of bad) {
      assert.equal(readMarkUp(sent([mark])), null, JSON.stringify(mark));
    }
    assert.equal(readMarkUp(null), null);
    assert.equal(readMarkUp({ ...sent([arrow]), width: 0 }), null);
    assert.equal(readMarkUp({ ...sent([arrow]), height: 1.5 }), null);
    assert.equal(readMarkUp({ ...sent([arrow]), width: 70_000 }), null);
    assert.equal(readMarkUp({ ...sent([arrow]), marks: 'arrow' }), null);
  });

  test('too many letters in all are refused', () => {
    const long = { ...text, text: 'x'.repeat(1000) };
    assert.ok(readMarkUp(sent(Array(MOST_LETTERS / 1000).fill(long))));
    assert.equal(
      readMarkUp(sent([...Array(MOST_LETTERS / 1000).fill(long), text])),
      null,
    );
  });

  test('too many marks or points are refused', () => {
    assert.ok(readMarkUp(sent(Array(MOST_MARKS).fill(arrow))));
    assert.equal(readMarkUp(sent(Array(MOST_MARKS + 1).fill(arrow))), null);
    const stroke = (count: number) => ({
      kind: 'pen',
      points: Array.from({ length: count }, (_, i) => [i % 200, 1]),
      colour: '#000000',
      width: 2,
    });
    assert.ok(readMarkUp(sent([stroke(MOST_STROKE_POINTS)])));
    assert.equal(readMarkUp(sent([stroke(MOST_STROKE_POINTS + 1)])), null);
    const many = Math.ceil(MOST_POINTS / MOST_STROKE_POINTS) + 1;
    assert.equal(
      readMarkUp(sent(Array(many).fill(stroke(MOST_STROKE_POINTS)))),
      null,
    );
  });

  test('blur, cover and the crop are kept to the picture, in whole pixels', () => {
    const read = readMarkUp(
      sent(
        [
          { kind: 'blur', box: [-10.4, 90.2, 30, 30] },
          { kind: 'cover', box: [190.5, -5, 40, 20.2], colour: '#FFFFFF' },
          // Wholly off the picture: dropped, not refused.
          { kind: 'blur', box: [-50, -50, 20, 20] },
        ],
        [-5, -5, 300.5, 60],
      ),
    );
    assert.deepEqual(read?.marks, [
      { kind: 'blur', box: [0, 90, 20, 10] },
      { kind: 'cover', box: [190, 0, 10, 16], colour: '#ffffff' },
    ]);
    assert.deepEqual(read?.crop, [0, 0, 200, 55]);
    assert.deepEqual(pixelBox([0.5, 0.5, 1, 1], 10, 10), [0, 0, 2, 2]);
    assert.equal(pixelBox([20, 0, 5, 5], 10, 10), null);
  });

  test('a crop too small or off the picture is refused; a whole one is none', () => {
    assert.equal(readMarkUp(sent([arrow], [0, 0, 7, 50])), null);
    assert.equal(readMarkUp(sent([arrow], [300, 0, 50, 50])), null);
    assert.equal(readMarkUp(sent([arrow], [0, 0, 200, 100]))?.crop, null);
  });

  test('nothing to do is refused, and the save button says why', () => {
    assert.equal(readMarkUp(sent([])), null);
    assert.equal(readMarkUp(sent([], [0, 0, 200, 100])), null);
    assert.ok(readMarkUp(sent([], [0, 0, 100, 100])));
    const empty: MarkUp = { width: 200, height: 100, marks: [], crop: null };
    assert.equal(saveReason(empty), NOTHING_MARKED);
    assert.equal(saveReason({ ...empty, marks: [arrow] }), '');
    assert.equal(saveReason({ ...empty, crop: [0, 0, 10, 10] }), '');
  });

  test('a run’s values are read back to what was sent', () => {
    const work = readMarkUp(sent([arrow, text]))!;
    const values = runValues(work, '  Notes  ');
    assert.equal(values.name, 'Notes');
    assert.deepEqual(readWork(values.marks), work);
    assert.equal(readWork('{'), null);
    assert.equal(readWork(''), null);
    assert.equal(readWork(42), null);
    assert.equal(readWork('x'.repeat(600_001)), null);
  });

  test('the image worker checks the marks again', () => {
    const work = readMarkUp(sent([arrow]))!;
    assert.deepEqual(checkOp({ kind: 'markup', work }), {
      kind: 'markup',
      work,
    });
    assert.equal(
      checkOp({ kind: 'markup', work: { ...work, marks: [{ kind: 'x' }] } }),
      null,
    );
    assert.equal(checkOp({ kind: 'markup' }), null);
  });

  test('whether a save replaces pixels', () => {
    assert.equal(replacesPixels([arrow, text]), false);
    assert.equal(replacesPixels([{ kind: 'blur', box: [0, 0, 1, 1] }]), true);
  });
});

describe('where the parts go', () => {
  test('an arrow’s head points at its end and hides the line’s end', () => {
    const { points, shaftEnd } = arrowHead([0, 0], [100, 0], 4);
    assert.deepEqual(points[0], [100, 0]);
    // 4 × 4 long, 0.55 of that either side.
    assert.deepEqual(points[1], [84, 8.8]);
    assert.deepEqual(points[2], [84, -8.8]);
    assert.deepEqual(shaftEnd, [92, 0]);
    // Never longer than the arrow.
    const short = arrowHead([0, 0], [5, 0], 10);
    assert.deepEqual(short.points[1], [0, 2.8]);
  });

  test('lines of text sit a line height apart, as a browser lays them out', () => {
    const lines = textLines(text as never, measure);
    const leading = (LINE_HEIGHT * 20 - (1.069 + 0.293) * 20) / 2;
    assert.equal(lines.length, 2);
    assert.equal(lines[0].baseline, 30 + leading + 1.069 * 20);
    assert.equal(lines[1].baseline - lines[0].baseline, LINE_HEIGHT * 20);
    assert.deepEqual(
      lines.map((line) => line.width),
      [20, 50],
    );
    assert.deepEqual(markBox(text, measure), [20, 30, 50, 50]);
  });

  test('each mark’s box holds it', () => {
    assert.deepEqual(markBox(step, measure), [35, 35, 30, 30]);
    assert.deepEqual(
      markBox(
        { kind: 'box', box: [10, 10, 20, 20], colour: '#000000', width: 4 },
        measure,
      ),
      [8, 8, 24, 24],
    );
    const [x, y, w, h] = markBox(arrow, measure);
    assert.ok(x < 10 && y < 10 && x + w > 90 && y + h > 40);
  });

  test('a step’s number is black on light colours and white on dark', () => {
    assert.equal(onColour('#ffd60a'), '#000000');
    assert.equal(onColour('#ffffff'), '#000000');
    assert.equal(onColour('#e5383b'), '#ffffff');
    assert.equal(onColour('#000000'), '#ffffff');
  });

  test('blur squares grow with the box, and are never tiny', () => {
    assert.equal(blurCell([0, 0, 10, 10]), 16);
    assert.equal(blurCell([0, 0, 400, 200]), 50);
    assert.equal(blurCell([0, 0, 16_000, 9000]), 64);
  });

  test('blur and cover split the drawn marks into layers, in order', () => {
    const blur: Mark = { kind: 'blur', box: [0, 0, 10, 10] };
    assert.deepEqual(layersOf([arrow, text, blur, step]), [
      { drawn: [arrow, text] },
      { region: blur },
      { drawn: [step] },
    ]);
    assert.deepEqual(layersOf([]), []);
  });

  test('the letters a save must have', () => {
    assert.deepEqual(lettersUsed([text, step, arrow]).sort(), [
      '3',
      'H',
      'e',
      'h',
      'i',
      'r',
      't',
    ]);
  });
});

describe('the SVG drawn', () => {
  test('each kind is drawn, and blur and cover are not', () => {
    const svg = markupSvg(
      200,
      100,
      [
        arrow,
        { ...arrow, kind: 'line' },
        { kind: 'box', box: [5, 5, 50, 20], colour: '#00aa00', width: 3 },
        { kind: 'oval', box: [5, 5, 50, 20], colour: '#00aa00', width: 3 },
        {
          kind: 'pen',
          points: [
            [1, 1],
            [2, 3],
          ],
          colour: '#000000',
          width: 2,
        },
        { kind: 'highlighter', points: [[1, 1]], colour: '#ffd60a', width: 20 },
        text,
        step,
      ],
      null,
      measure,
    );
    assert.match(
      svg,
      /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="200" height="100" viewBox="0 0 200 100">/,
    );
    for (const element of [
      '<line',
      '<polygon',
      '<rect',
      '<ellipse',
      '<polyline',
      '<circle',
      '<text',
    ]) {
      assert.ok(svg.includes(element), element);
    }
    // A highlighter can be seen through.
    assert.match(
      svg,
      /<circle cx="1" cy="1" r="10" fill="#ffd60a" opacity="0.4"\/>/,
    );
    // The number on a yellow step is black.
    assert.match(svg, /fill="#000000"[^>]*>3<\/text>/);
  });

  test('text is escaped, and written as shapes when letters are given', () => {
    const sly: Mark = { ...text, text: '<script>&"\'' } as Mark;
    const svg = markupSvg(200, 100, [sly as never], null, measure);
    assert.ok(svg.includes('&lt;script&gt;&amp;&quot;&#39;'));
    assert.ok(!svg.includes('<script>'));
    const shapes = markupSvg(200, 100, [text as never], {
      ...measure,
      capHeight: 0.714,
      outline: (letter) => (letter === 'H' ? 'M0 0L1 0Z' : ''),
    });
    assert.ok(!shapes.includes('<text'));
    assert.match(
      shapes,
      /<path transform="translate\(20 [\d.]+\) scale\(20\)" d="M0 0L1 0Z"\/>/,
    );
  });

  test('a part of the picture is drawn with its own view', () => {
    const svg = markupSvg(
      200,
      100,
      [arrow as never],
      null,
      measure,
      [10, 20, 30, 40],
    );
    assert.match(svg, /width="30" height="40" viewBox="10 20 30 40"/);
  });
});

describe('the page’s undo', () => {
  test('marks are added, changed, moved, raised and removed, and undone to the start', () => {
    let state = startEditing(200, 100);
    const start = markUpOf(state);
    let id: number | null;
    ({ state, id } = addMark(state, arrow));
    const first = id!;
    ({ state, id } = addMark(state, text));
    const second = id!;
    state = changeMark(state, first, { ...arrow, colour: '#000000' });
    state = moveMark(state, second, 5, -5);
    state = raiseMark(state, first);
    state = setCrop(state, [0, 0, 100, 50]);
    state = removeMark(state, second);
    assert.deepEqual(markUpOf(state).marks, [{ ...arrow, colour: '#000000' }]);
    assert.deepEqual(markUpOf(state).crop, [0, 0, 100, 50]);
    let steps = 0;
    while (canUndo(state)) {
      state = undo(state);
      steps++;
    }
    assert.equal(steps, 7);
    assert.deepEqual(markUpOf(state), start);
    // And all the way back again.
    while (canRedo(state)) state = redo(state);
    assert.deepEqual(markUpOf(state).marks, [{ ...arrow, colour: '#000000' }]);
  });

  test('a change after an undo forgets what could be redone', () => {
    let { state } = addMark(startEditing(200, 100), arrow);
    state = undo(state);
    assert.ok(canRedo(state));
    ({ state } = addMark(state, text));
    assert.equal(canRedo(state), false);
  });

  test('what changes nothing adds no undo step', () => {
    let { state } = addMark(startEditing(200, 100), arrow);
    const before = state.past.length;
    state = moveMark(state, 1, 0, 0);
    state = moveMark(state, 1, Number.NaN, 3);
    state = moveMark(state, 99, 3, 3);
    state = removeMark(state, 99);
    state = raiseMark(state, 1);
    state = setCrop(state, null);
    assert.equal(state.past.length, before);
    assert.equal(clearAll(startEditing(1, 1)).past.length, 0);
  });

  test('clearing everything is one step', () => {
    let { state } = addMark(startEditing(200, 100), arrow);
    state = setCrop(state, [0, 0, 50, 50]);
    state = clearAll(state);
    assert.deepEqual(markUpOf(state).marks, []);
    state = undo(state);
    assert.equal(markUpOf(state).marks.length, 1);
    assert.deepEqual(state.crop, [0, 0, 50, 50]);
  });

  test('no more marks than a save takes', () => {
    let state = startEditing(200, 100);
    for (let i = 0; i < MOST_MARKS; i++) ({ state } = addMark(state, arrow));
    const { state: after, id } = addMark(state, arrow);
    assert.equal(id, null);
    assert.equal(after, state);
  });

  test('every kind moves as a whole', () => {
    const kinds: Mark[] = [
      arrow,
      { kind: 'box', box: [1, 2, 3, 4], colour: '#000000', width: 1 },
      {
        kind: 'pen',
        points: [
          [1, 2],
          [3, 4],
        ],
        colour: '#000000',
        width: 1,
      },
      text,
      step,
      { kind: 'cover', box: [1, 2, 3, 4], colour: '#000000' },
    ];
    assert.deepEqual(
      kinds.map((mark) => moved(mark, 10, 20)),
      [
        { ...arrow, from: [20, 30], to: [100, 60] },
        { kind: 'box', box: [11, 22, 3, 4], colour: '#000000', width: 1 },
        {
          kind: 'pen',
          points: [
            [11, 22],
            [13, 24],
          ],
          colour: '#000000',
          width: 1,
        },
        { ...text, at: [30, 50] },
        { ...step, at: [60, 70] },
        { kind: 'cover', box: [11, 22, 3, 4], colour: '#000000' },
      ],
    );
  });

  test('the next step follows the highest there', () => {
    let state = startEditing(200, 100);
    assert.equal(nextStep(state), 1);
    ({ state } = addMark(state, { ...step, number: 1 } as Mark));
    ({ state } = addMark(state, { ...step, number: 4 } as Mark));
    assert.equal(nextStep(state), 5);
    ({ state } = addMark(state, { ...step, number: 999 } as Mark));
    assert.equal(nextStep(state), 999);
  });
});
