import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  A4,
  apply,
  type Board,
  type BoardCommand,
  type BoardHistory,
  type BoardPage,
  boardOf,
  type Box,
  commandHeard,
  gapAt,
  historyOf,
  isLandscape,
  pageHeard,
  redo,
  redoTitle,
  rowsOf,
  run,
  shownSize,
  undo,
  UNDO_STEPS,
  undoTitle,
  withBoard,
  wordsFor,
} from '../../../shared/pdf/board';

const DOC = 'doc_aaaaaaaaaaaaaaaa';

/** Pages a, b, c… of one made-up document, portrait A4. */
const page = (
  key: string,
  n = 0,
  more: Partial<BoardPage> = {},
): BoardPage => ({
  key,
  doc: DOC,
  page: n,
  turn: 0,
  size: [595, 842],
  ...more,
});
const letters = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    i < 26 ? String.fromCharCode(97 + i) : `p${i}`,
  );
const boardWith = (n: number, more: Partial<Board> = {}): Board => ({
  ...boardOf(letters(n).map((key, i) => page(key, i))),
  ...more,
});
const order = (board: Board) => board.pages.map(({ key }) => key).join('');

/** Boxes for a grid of 100 × 140 pages, 20 apart, `across` to a row. */
const grid = (keys: string[], across: number): Box[] =>
  keys.map((key, i) => ({
    key,
    x: 20 + (i % across) * 120,
    y: 20 + Math.floor(i / across) * 180,
    w: 100,
    h: 140,
  }));

describe('board: move', () => {
  const move = (board: Board, keys: string[], before: string | null) =>
    apply(board, { do: 'move', keys, before });

  test('moves one page forward', () => {
    assert.equal(order(move(boardWith(5), ['a'], 'd')), 'bcade');
  });
  test('moves one page back', () => {
    assert.equal(order(move(boardWith(5), ['d'], 'b')), 'adbce');
  });
  test('moves to the end with before null', () => {
    assert.equal(order(move(boardWith(5), ['b'], null)), 'acdeb');
  });
  test('moves to the start', () => {
    assert.equal(order(move(boardWith(5), ['e'], 'a')), 'eabcd');
  });
  test('a broken-up selection keeps its order', () => {
    assert.equal(order(move(boardWith(6), ['e', 'b', 'd'], null)), 'acfbde');
  });
  test('a broken-up selection keeps its order going back', () => {
    assert.equal(order(move(boardWith(6), ['f', 'd'], 'b')), 'adfbce');
  });
  test('moving onto itself gives the same Board', () => {
    const board = boardWith(5);
    assert.equal(move(board, ['b', 'c'], 'c'), board);
    assert.equal(move(board, ['b', 'c'], 'd'), board);
    assert.equal(move(board, ['b', 'c'], 'b'), board);
  });
  test('moving the last page to the end is no change', () => {
    const board = boardWith(3);
    assert.equal(move(board, ['c'], null), board);
  });
  test('a gap inside a broken-up selection gathers it there', () => {
    assert.equal(order(move(boardWith(5), ['b', 'd'], 'c')), 'abdce');
  });
  test('a gap before a moving page means the next page that stays', () => {
    assert.equal(order(move(boardWith(5), ['a', 'd'], 'd')), 'bcade');
  });
  test('unknown keys are left out', () => {
    assert.equal(order(move(boardWith(4), ['x', 'a'], null)), 'bcda');
  });
  test('only unknown keys change nothing', () => {
    const board = boardWith(4);
    assert.equal(move(board, ['x'], null), board);
  });
  test('an unknown gap changes nothing', () => {
    const board = boardWith(4);
    assert.equal(move(board, ['a'], 'x'), board);
  });
  test('a key named twice moves once', () => {
    assert.equal(order(move(boardWith(4), ['a', 'a'], null)), 'bcda');
  });
  test('focus stays on the page that moved', () => {
    const board = boardWith(5, { focus: 'b', selected: ['b'] });
    const moved = move(board, ['b'], null);
    assert.equal(moved.focus, 'b');
    assert.deepEqual(moved.selected, ['b']);
  });
  test('focus on a page that did not move goes to the first moved', () => {
    const moved = move(boardWith(5, { focus: 'a' }), ['d', 'c'], 'a');
    assert.equal(moved.focus, 'c');
  });
  test('cuts stay with their pages', () => {
    const moved = move(boardWith(5, { cuts: ['c'] }), ['c'], 'e');
    assert.deepEqual(moved.cuts, ['c']);
    assert.equal(order(moved), 'abdce');
  });
  test('a cut page moved to the start loses its cut', () => {
    const moved = move(boardWith(5, { cuts: ['c'] }), ['c'], 'a');
    assert.deepEqual(moved.cuts, []);
  });
  test('the Board moved from is not changed', () => {
    const board = boardWith(4);
    move(board, ['a'], null);
    assert.equal(order(board), 'abcd');
  });
});

describe('board: turn', () => {
  const turn = (board: Board, keys: string[], by: 90 | -90 | 180) =>
    apply(board, { do: 'turn', keys, by });

  test('turns right', () => {
    assert.equal(turn(boardWith(2), ['a'], 90).pages[0].turn, 90);
  });
  test('turns left from upright is 270', () => {
    assert.equal(turn(boardWith(2), ['a'], -90).pages[0].turn, 270);
  });
  test('turns upside down', () => {
    assert.equal(turn(boardWith(2), ['a'], 180).pages[0].turn, 180);
  });
  test('four right turns come back to upright', () => {
    let board = boardWith(1);
    for (let i = 0; i < 4; i++) board = turn(board, ['a'], 90);
    assert.equal(board.pages[0].turn, 0);
  });
  test('turns add to what was turned before', () => {
    const board = turn(turn(boardWith(1), ['a'], 180), ['a'], 90);
    assert.equal(board.pages[0].turn, 270);
  });
  test('turns several pages and leaves the rest', () => {
    const board = turn(boardWith(3), ['a', 'c'], 90);
    assert.deepEqual(
      board.pages.map((p) => p.turn),
      [90, 0, 90],
    );
  });
  test('pages not turned are the same objects', () => {
    const board = boardWith(3);
    assert.equal(turn(board, ['a'], 90).pages[1], board.pages[1]);
  });
  test('a turn of an unknown page changes nothing', () => {
    const board = boardWith(2);
    assert.equal(turn(board, ['x'], 90), board);
  });
  test('a turn by an odd amount changes nothing', () => {
    const board = boardWith(2);
    assert.equal(
      apply(board, { do: 'turn', keys: ['a'], by: 45 as 90 }),
      board,
    );
  });
  test('turning keeps the size as the file has it', () => {
    assert.deepEqual(turn(boardWith(1), ['a'], 90).pages[0].size, [595, 842]);
  });
});

describe('board: remove', () => {
  const remove = (board: Board, keys: string[]) =>
    apply(board, { do: 'remove', keys });

  test('removes pages', () => {
    assert.equal(order(remove(boardWith(5), ['b', 'd'])), 'ace');
  });
  test('removes every page', () => {
    assert.equal(remove(boardWith(2), ['a', 'b']).pages.length, 0);
  });
  test('removing unknown pages changes nothing', () => {
    const board = boardWith(2);
    assert.equal(remove(board, ['x']), board);
  });
  test('removed pages are no longer chosen', () => {
    const board = remove(boardWith(4, { selected: ['a', 'b', 'c'] }), ['b']);
    assert.deepEqual(board.selected, ['a', 'c']);
  });
  test('the anchor goes with its page', () => {
    assert.equal(remove(boardWith(4, { anchor: 'b' }), ['b']).anchor, null);
    assert.equal(remove(boardWith(4, { anchor: 'a' }), ['b']).anchor, 'a');
  });
  test('focus moves to the page that took its place', () => {
    assert.equal(remove(boardWith(5, { focus: 'b' }), ['b', 'c']).focus, 'd');
  });
  test('focus at the end moves to the page before', () => {
    assert.equal(remove(boardWith(5, { focus: 'e' }), ['d', 'e']).focus, 'c');
  });
  test('focus elsewhere stays', () => {
    assert.equal(remove(boardWith(5, { focus: 'a' }), ['d']).focus, 'a');
  });
  test('focus is null when every page goes', () => {
    assert.equal(remove(boardWith(2, { focus: 'a' }), ['a', 'b']).focus, null);
  });
  test('a cut on a removed page moves to the next page', () => {
    assert.deepEqual(remove(boardWith(5, { cuts: ['c'] }), ['c']).cuts, ['d']);
  });
  test('a cut moved onto a cut page is kept once', () => {
    assert.deepEqual(remove(boardWith(5, { cuts: ['b', 'c'] }), ['b']).cuts, [
      'c',
    ]);
  });
  test('a cut on removed last pages is dropped', () => {
    assert.deepEqual(remove(boardWith(5, { cuts: ['e'] }), ['e']).cuts, []);
  });
  test('removing the first page drops a cut that would start the Board', () => {
    assert.deepEqual(remove(boardWith(4, { cuts: ['b'] }), ['a']).cuts, []);
  });
});

describe('board: duplicate', () => {
  const duplicate = (board: Board, keys: string[]) =>
    apply(board, { do: 'duplicate', keys });

  test('puts each copy after its page', () => {
    const board = duplicate(boardWith(3), ['a', 'c']);
    assert.deepEqual(
      board.pages.map((p) => p.key),
      ['a', 'a*1', 'b', 'c', 'c*1'],
    );
  });
  test('copies show the same page', () => {
    const board = duplicate(boardWith(2), ['b']);
    assert.equal(board.pages[2].page, 1);
    assert.equal(board.pages[2].doc, DOC);
  });
  test('copies keep the turn', () => {
    const turned = apply(boardWith(1), { do: 'turn', keys: ['a'], by: 90 });
    assert.equal(duplicate(turned, ['a']).pages[1].turn, 90);
  });
  test('copies are chosen and focused', () => {
    const board = duplicate(boardWith(3, { selected: ['a', 'b'] }), ['a', 'b']);
    assert.deepEqual(board.selected, ['a*1', 'b*1']);
    assert.equal(board.focus, 'a*1');
    assert.equal(board.anchor, 'a*1');
  });
  test('a copy of a copy is named after the first page', () => {
    let board = duplicate(boardWith(1), ['a']);
    board = duplicate(board, ['a*1']);
    assert.deepEqual(
      board.pages.map((p) => p.key),
      ['a', 'a*1', 'a*2'],
    );
  });
  test('keys stay unique however often pages are copied', () => {
    let board = boardWith(2);
    for (let i = 0; i < 10; i++)
      board = duplicate(
        board,
        board.pages.map((p) => p.key),
      );
    const keys = board.pages.map((p) => p.key);
    assert.equal(new Set(keys).size, keys.length);
    assert.equal(keys.length, 2 * 2 ** 10);
  });
  test('a copy has its own size array', () => {
    const board = duplicate(boardWith(1), ['a']);
    assert.notEqual(board.pages[1].size, board.pages[0].size);
  });
  test('unknown pages change nothing', () => {
    const board = boardWith(1);
    assert.equal(duplicate(board, ['x']), board);
  });
});

describe('board: blank and insert', () => {
  test('a blank page goes in the gap', () => {
    const board = apply(boardWith(3), { do: 'blank', before: 'b' });
    assert.equal(board.pages[1].doc, null);
    assert.equal(board.pages.length, 4);
  });
  test('a blank page at the end', () => {
    const board = apply(boardWith(2), { do: 'blank', before: null });
    assert.equal(board.pages[2].doc, null);
  });
  test('a blank page takes the shape of the page before it, as seen', () => {
    const turned = apply(boardWith(2), { do: 'turn', keys: ['a'], by: 90 });
    const board = apply(turned, { do: 'blank', before: 'b' });
    assert.deepEqual(board.pages[1].size, [842, 595]);
    assert.equal(board.pages[1].turn, 0);
  });
  test('a blank page at the start takes the shape of the first page', () => {
    const board = apply(boardOf([page('a', 0, { size: [300, 200] })]), {
      do: 'blank',
      before: 'a',
    });
    assert.deepEqual(board.pages[0].size, [300, 200]);
  });
  test('a blank page on an empty Board is A4', () => {
    const board = apply(boardOf([]), { do: 'blank', before: null });
    assert.deepEqual(board.pages[0].size, A4);
  });
  test('a blank page is chosen and focused', () => {
    const board = apply(boardWith(2), { do: 'blank', before: null });
    assert.deepEqual(board.selected, [board.pages[2].key]);
    assert.equal(board.focus, board.pages[2].key);
  });
  test('two blank pages have different keys', () => {
    let board = apply(boardWith(1), { do: 'blank', before: null });
    board = apply(board, { do: 'blank', before: null });
    assert.notEqual(board.pages[1].key, board.pages[2].key);
  });
  test('a blank page before an unknown page changes nothing', () => {
    const board = boardWith(1);
    assert.equal(apply(board, { do: 'blank', before: 'x' }), board);
  });
  test('inserts pages from another file', () => {
    const board = apply(boardWith(3), {
      do: 'insert',
      pages: [page('x', 0, { doc: 'doc_bbbbbbbbbbbbbbbb' }), page('y', 1)],
      before: 'b',
    });
    assert.equal(order(board), 'axybc');
    assert.deepEqual(board.selected, ['x', 'y']);
    assert.equal(board.focus, 'x');
  });
  test('inserts at the end', () => {
    assert.equal(
      order(
        apply(boardWith(2), { do: 'insert', pages: [page('x')], before: null }),
      ),
      'abx',
    );
  });
  test('inserting a key already there changes nothing', () => {
    const board = boardWith(2);
    assert.equal(
      apply(board, { do: 'insert', pages: [page('a')], before: null }),
      board,
    );
  });
  test('inserting the same key twice changes nothing', () => {
    const board = boardWith(2);
    assert.equal(
      apply(board, {
        do: 'insert',
        pages: [page('x'), page('x')],
        before: null,
      }),
      board,
    );
  });
  test('inserting an empty key changes nothing', () => {
    const board = boardWith(2);
    assert.equal(
      apply(board, { do: 'insert', pages: [page('')], before: null }),
      board,
    );
  });
  test('inserting a page of no size or an odd turn changes nothing', () => {
    const board = boardWith(2);
    const bad: Partial<BoardPage>[] = [
      { size: [0, 842] },
      { size: [Number.NaN, 842] },
      { size: [595, Infinity] },
      { turn: 45 as 90 },
      { page: -1 },
      { page: 1.5 },
    ];
    for (const more of bad) {
      assert.equal(
        apply(board, {
          do: 'insert',
          pages: [page('x', 0, more)],
          before: null,
        }),
        board,
      );
    }
  });
  test('inserting nothing changes nothing', () => {
    const board = boardWith(2);
    assert.equal(
      apply(board, { do: 'insert', pages: [], before: null }),
      board,
    );
  });
  test('inserting before an unknown page changes nothing', () => {
    const board = boardWith(2);
    assert.equal(
      apply(board, { do: 'insert', pages: [page('x')], before: 'q' }),
      board,
    );
  });
  test('inserting keeps cuts', () => {
    const board = apply(boardWith(3, { cuts: ['c'] }), {
      do: 'insert',
      pages: [page('x')],
      before: 'c',
    });
    assert.deepEqual(board.cuts, ['c']);
  });
});

describe('board: cuts', () => {
  test('adds a cut', () => {
    assert.deepEqual(apply(boardWith(4), { do: 'cut', before: 'c' }).cuts, [
      'c',
    ]);
  });
  test('cuts are kept in the Board order', () => {
    let board = apply(boardWith(5), { do: 'cut', before: 'd' });
    board = apply(board, { do: 'cut', before: 'b' });
    assert.deepEqual(board.cuts, ['b', 'd']);
  });
  test('a cut before the first page changes nothing', () => {
    const board = boardWith(3);
    assert.equal(apply(board, { do: 'cut', before: 'a' }), board);
  });
  test('a cut twice changes nothing', () => {
    const board = apply(boardWith(3), { do: 'cut', before: 'b' });
    assert.equal(apply(board, { do: 'cut', before: 'b' }), board);
  });
  test('a cut before an unknown page changes nothing', () => {
    const board = boardWith(3);
    assert.equal(apply(board, { do: 'cut', before: 'x' }), board);
  });
  test('removes a cut', () => {
    const board = apply(boardWith(3, { cuts: ['b', 'c'] }), {
      do: 'uncut',
      before: 'b',
    });
    assert.deepEqual(board.cuts, ['c']);
  });
  test('removing a cut that is not there changes nothing', () => {
    const board = boardWith(3);
    assert.equal(apply(board, { do: 'uncut', before: 'b' }), board);
  });
});

describe('board: words', () => {
  const board = boardWith(5);
  const cases: [BoardCommand, string][] = [
    [{ do: 'move', keys: ['a'], before: null }, 'Move Page'],
    [{ do: 'move', keys: ['a', 'b', 'c'], before: null }, 'Move 3 Pages'],
    [{ do: 'move', keys: ['a', 'x'], before: null }, 'Move Page'],
    [{ do: 'turn', keys: ['a'], by: 90 }, 'Turn Page Right'],
    [{ do: 'turn', keys: ['a', 'b'], by: -90 }, 'Turn 2 Pages Left'],
    [{ do: 'turn', keys: ['a'], by: 180 }, 'Turn Page Upside Down'],
    [{ do: 'remove', keys: ['a', 'b', 'c'] }, 'Remove 3 Pages'],
    [{ do: 'duplicate', keys: ['a'] }, 'Duplicate Page'],
    [{ do: 'blank', before: null }, 'Insert Blank Page'],
    [
      { do: 'insert', pages: [page('x'), page('y')], before: null },
      'Insert 2 Pages',
    ],
    [{ do: 'cut', before: 'b' }, 'Add Cut'],
    [{ do: 'uncut', before: 'b' }, 'Remove Cut'],
  ];
  for (const [command, words] of cases) {
    test(words, () => assert.equal(wordsFor(command, board), words));
  }
});

describe('board: history', () => {
  const moveA: BoardCommand = { do: 'move', keys: ['a'], before: null };

  test('a step can be undone and redone', () => {
    const first = historyOf(boardWith(3));
    const moved = run(first, moveA);
    assert.equal(order(moved.now), 'bca');
    assert.equal(order(undo(moved).now), 'abc');
    assert.equal(order(redo(undo(moved)).now), 'bca');
  });
  test('a command that changes nothing is no step', () => {
    const first = historyOf(boardWith(3));
    assert.equal(run(first, { do: 'move', keys: ['c'], before: null }), first);
  });
  test('undo with nothing to undo gives the same history', () => {
    const first = historyOf(boardWith(3));
    assert.equal(undo(first), first);
  });
  test('redo with nothing to redo gives the same history', () => {
    const first = historyOf(boardWith(3));
    assert.equal(redo(first), first);
  });
  test('a new step after undo drops what could be redone', () => {
    const h = run(undo(run(historyOf(boardWith(3)), moveA)), {
      do: 'remove',
      keys: ['b'],
    });
    assert.equal(h.future.length, 0);
    assert.equal(redoTitle(h), 'Redo');
    assert.equal(undoTitle(h), 'Undo Remove Page');
  });
  test('titles name the step', () => {
    let h = historyOf(boardWith(4));
    assert.equal(undoTitle(h), 'Undo');
    h = run(h, { do: 'move', keys: ['a', 'b'], before: null });
    h = run(h, { do: 'turn', keys: ['c'], by: 90 });
    assert.equal(undoTitle(h), 'Undo Turn Page Right');
    h = undo(h);
    assert.equal(undoTitle(h), 'Undo Move 2 Pages');
    assert.equal(redoTitle(h), 'Redo Turn Page Right');
    h = undo(h);
    assert.equal(undoTitle(h), 'Undo');
    assert.equal(redoTitle(h), 'Redo Move 2 Pages');
  });
  test(`keeps ${UNDO_STEPS} steps`, () => {
    let h = historyOf(boardWith(3));
    for (let i = 0; i < UNDO_STEPS + 20; i++) {
      h = run(h, { do: 'turn', keys: ['a'], by: i % 2 ? 90 : -90 });
    }
    assert.equal(h.past.length, UNDO_STEPS);
    assert.equal(h.words.length, UNDO_STEPS);
    while (h.past.length > 0) h = undo(h);
    assert.equal(h.future.length, UNDO_STEPS);
    // The 21st turn is the oldest kept, and it turned left.
    assert.equal(redoTitle(h), 'Redo Turn Page Left');
  });
  test('words line up with steps after the oldest are dropped', () => {
    let h = historyOf(boardWith(3));
    for (let i = 0; i < UNDO_STEPS; i++)
      h = run(h, { do: 'turn', keys: ['a'], by: 90 });
    h = run(h, { do: 'remove', keys: ['c'] });
    assert.equal(undoTitle(h), 'Undo Remove Page');
    assert.equal(undoTitle(undo(h)), 'Undo Turn Page Right');
  });
  test('choosing pages is no step', () => {
    const h = run(historyOf(boardWith(3)), moveA);
    const chosen = withBoard(h, { ...h.now, selected: ['b'] });
    assert.equal(chosen.past.length, 1);
    assert.deepEqual(chosen.now.selected, ['b']);
    assert.equal(order(undo(chosen).now), 'abc');
  });
  test('withBoard with the same Board gives the same history', () => {
    const h = historyOf(boardWith(1));
    assert.equal(withBoard(h, h.now), h);
  });
  test('undoing everything gives the first state exactly', () => {
    const first = boardWith(8, {
      cuts: ['e'],
      selected: ['b'],
      anchor: 'b',
      focus: 'b',
    });
    const snapshot = structuredClone(first);
    let h: BoardHistory = historyOf(first);
    const commands: BoardCommand[] = [
      { do: 'move', keys: ['b', 'g'], before: 'a' },
      { do: 'turn', keys: ['c', 'd'], by: 90 },
      { do: 'duplicate', keys: ['e'] },
      { do: 'blank', before: 'c' },
      { do: 'remove', keys: ['e', 'f'] },
      { do: 'insert', pages: [page('x')], before: null },
      { do: 'cut', before: 'h' },
      { do: 'uncut', before: 'h' },
      { do: 'move', keys: ['x'], before: 'a' },
    ];
    for (const command of commands) h = run(h, command);
    assert.equal(h.past.length, commands.length);
    while (h.past.length > 0) h = undo(h);
    assert.equal(h.now, first);
    assert.deepEqual(h.now, snapshot);
    while (h.future.length > 0) h = redo(h);
    assert.equal(h.past.length, commands.length);
  });
});

describe('board: speed', () => {
  const big = boardWith(5000);
  const every = big.pages.map(({ key }) => key);
  const half = every.filter((_, i) => i % 2 === 0);
  const timed = (command: BoardCommand) => {
    // The best of several, as other tests run beside this one.
    let best = Infinity;
    for (let i = 0; i < 12; i++) {
      const start = performance.now();
      apply(big, command);
      best = Math.min(best, performance.now() - start);
    }
    return best;
  };
  const cases: [string, BoardCommand][] = [
    ['move half', { do: 'move', keys: half, before: null }],
    ['turn all', { do: 'turn', keys: every, by: 90 }],
    ['remove half', { do: 'remove', keys: half }],
    ['duplicate all', { do: 'duplicate', keys: every }],
    ['blank', { do: 'blank', before: every[2500] }],
    ['cut', { do: 'cut', before: every[4999] }],
  ];
  for (const [name, command] of cases) {
    test(`5,000 pages: ${name} in under 10 ms`, () => {
      assert.ok(timed(command) < 10);
    });
  }
  test('5,000 pages: a gap is found quickly', () => {
    const boxes = grid(every, 8);
    let best = Infinity;
    for (let i = 0; i < 12; i++) {
      const start = performance.now();
      gapAt({ x: 500, y: 90_000 }, boxes);
      best = Math.min(best, performance.now() - start);
    }
    assert.ok(best < 10);
  });
});

describe('board: shapes', () => {
  test('a turned page shows its other side across', () => {
    assert.deepEqual(shownSize(page('a', 0, { turn: 90 })), [842, 595]);
    assert.deepEqual(shownSize(page('a', 0, { turn: 180 })), [595, 842]);
    assert.deepEqual(shownSize(page('a', 0, { turn: 270 })), [842, 595]);
  });
  test('landscape is as seen', () => {
    assert.equal(isLandscape(page('a')), false);
    assert.equal(isLandscape(page('a', 0, { turn: 90 })), true);
    assert.equal(isLandscape(page('a', 0, { size: [842, 595] })), true);
    assert.equal(isLandscape(page('a', 0, { size: [500, 500] })), false);
  });
});

describe('board: rows and gaps', () => {
  const keys = letters(6);
  const boxes = grid(keys, 3);

  test('rows follow where boxes wrap', () => {
    assert.deepEqual(
      rowsOf(boxes).map((row) => row.map((box) => box.key).join('')),
      ['abc', 'def'],
    );
  });
  test('rows of pages of different widths', () => {
    const mixed: Box[] = [
      { key: 'a', x: 0, y: 0, w: 140, h: 100 },
      { key: 'b', x: 160, y: 0, w: 70, h: 100 },
      { key: 'c', x: 0, y: 120, w: 70, h: 100 },
    ];
    assert.equal(rowsOf(mixed).length, 2);
  });
  test('no boxes, no rows and no gap', () => {
    assert.deepEqual(rowsOf([]), []);
    assert.equal(gapAt({ x: 0, y: 0 }, []), null);
  });
  test('the left half of a page is the gap before it', () => {
    assert.equal(gapAt({ x: 150, y: 80 }, boxes)?.before, 'b');
  });
  test('the right half of a page is the gap after it', () => {
    assert.equal(gapAt({ x: 200, y: 80 }, boxes)?.before, 'c');
  });
  test('between two pages snaps to that gap, halfway', () => {
    const gap = gapAt({ x: 130, y: 80 }, boxes);
    assert.equal(gap?.before, 'b');
    assert.equal(gap?.x, 130);
  });
  test('the start of the Board', () => {
    const gap = gapAt({ x: 0, y: 0 }, boxes);
    assert.equal(gap?.before, 'a');
    assert.equal(gap?.x, 10);
  });
  test('the end of a row is the gap before the next row', () => {
    const gap = gapAt({ x: 900, y: 80 }, boxes);
    assert.equal(gap?.before, 'd');
    assert.equal(gap?.x, 370);
    assert.equal(gap?.y, 20);
    assert.equal(gap?.h, 140);
  });
  test('the end of the last row is the end of the Board', () => {
    assert.equal(gapAt({ x: 900, y: 250 }, boxes)?.before, null);
  });
  test('below every row is the last row', () => {
    assert.equal(gapAt({ x: 30, y: 9000 }, boxes)?.before, 'd');
  });
  test('above every row is the first row', () => {
    assert.equal(gapAt({ x: 260, y: -500 }, boxes)?.before, 'c');
  });
  test('between rows goes to the nearer one', () => {
    assert.equal(gapAt({ x: 30, y: 165 }, boxes)?.before, 'a');
    assert.equal(gapAt({ x: 30, y: 195 }, boxes)?.before, 'd');
  });
  test('a single page has a gap each side', () => {
    const one = grid(['a'], 3);
    assert.equal(gapAt({ x: 40, y: 50 }, one)?.before, 'a');
    assert.equal(gapAt({ x: 110, y: 50 }, one)?.before, null);
  });
});

describe('board: what a screen reader hears', () => {
  test('a page', () => {
    assert.equal(pageHeard(boardWith(12), 'c'), 'Page 3 of 12, portrait');
  });
  test('a landscape page turned right and selected', () => {
    let board = apply(boardWith(12), { do: 'turn', keys: ['c'], by: 90 });
    board = { ...board, selected: ['c'] };
    assert.equal(
      pageHeard(board, 'c'),
      'Page 3 of 12, landscape, turned right, selected',
    );
  });
  test('turned left and upside down', () => {
    const left = apply(boardWith(2), { do: 'turn', keys: ['a'], by: -90 });
    assert.match(pageHeard(left, 'a'), /turned left/);
    const down = apply(boardWith(2), { do: 'turn', keys: ['a'], by: 180 });
    assert.match(pageHeard(down, 'a'), /portrait, turned upside down/);
  });
  test("the document's own label", () => {
    assert.equal(
      pageHeard(boardWith(12), 'd', 'iv'),
      'Page iv, 4 of 12, portrait',
    );
    assert.equal(pageHeard(boardWith(12), 'd', '4'), 'Page 4 of 12, portrait');
  });
  test('a blank page', () => {
    const board = apply(boardWith(2), { do: 'blank', before: null });
    assert.equal(
      pageHeard(board, board.pages[2].key),
      'Page 3 of 3, blank, portrait, selected',
    );
  });
  test('a page that starts a part', () => {
    const board = boardWith(5, { cuts: ['c', 'e'] });
    assert.match(pageHeard(board, 'e'), /starts part 3/);
  });
  test('an unknown page says nothing', () => {
    assert.equal(pageHeard(boardWith(2), 'x'), '');
  });
  test('each new Board is heard as it is, after the one before', () => {
    const board = boardWith(5);
    assert.equal(pageHeard(board, 'e'), 'Page 5 of 5, portrait');
    const moved = apply(board, { do: 'move', keys: ['e'], before: 'a' });
    const chosen = { ...moved, selected: ['b', 'e'], cuts: ['c'] };
    assert.equal(pageHeard(chosen, 'e'), 'Page 1 of 5, portrait, selected');
    assert.equal(
      pageHeard(chosen, 'c'),
      'Page 4 of 5, portrait, starts part 2',
    );
    // The one before is still heard as it was.
    assert.equal(pageHeard(board, 'e'), 'Page 5 of 5, portrait');
  });

  const heard = (board: Board, command: BoardCommand) =>
    commandHeard(command, board, apply(board, command));
  test('pages moved to after a page', () => {
    assert.equal(
      heard(boardWith(10), { do: 'move', keys: ['a', 'b'], before: 'j' }),
      'Moved 2 pages to after page 7.',
    );
  });
  test('a page moved to the start', () => {
    assert.equal(
      heard(boardWith(10), { do: 'move', keys: ['e'], before: 'a' }),
      'Moved 1 page to the start.',
    );
  });
  test('turned, removed and duplicated', () => {
    const board = boardWith(5);
    assert.equal(
      heard(board, { do: 'turn', keys: ['a', 'b'], by: 90 }),
      'Turned 2 pages right.',
    );
    assert.equal(
      heard(board, { do: 'remove', keys: ['a', 'b', 'c'] }),
      'Removed 3 pages.',
    );
    assert.equal(
      heard(board, { do: 'duplicate', keys: ['a'] }),
      'Duplicated 1 page.',
    );
  });
  test('inserted pages', () => {
    const board = boardWith(5);
    assert.equal(
      heard(board, { do: 'blank', before: 'd' }),
      'Inserted a blank page as page 4.',
    );
    assert.equal(
      heard(board, {
        do: 'insert',
        pages: [page('x'), page('y')],
        before: 'c',
      }),
      'Inserted 2 pages after page 2.',
    );
    assert.equal(
      heard(board, { do: 'insert', pages: [page('x')], before: 'a' }),
      'Inserted 1 page at the start.',
    );
  });
  test('cuts', () => {
    const board = boardWith(5);
    assert.equal(
      heard(board, { do: 'cut', before: 'c' }),
      'Cut before page 3.',
    );
    assert.equal(
      heard({ ...board, cuts: ['c'] }, { do: 'uncut', before: 'c' }),
      'Removed the cut before page 3.',
    );
  });
  test('nothing changed, nothing heard', () => {
    assert.equal(
      heard(boardWith(3), { do: 'move', keys: ['c'], before: null }),
      '',
    );
  });
});
