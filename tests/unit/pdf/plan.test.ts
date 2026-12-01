import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  MAX_PLAN_PAGES,
  MAX_PLAN_PARTS,
  type PlanSource,
  type PlanSourcePage,
  boardParts,
  parsePlan,
  planOf,
} from '../../../shared/pdf/plan';

const good = {
  v: 1,
  parts: [
    {
      name: 'Lease',
      pages: [
        ['p', 0, 0, 0],
        ['p', 1, 4, 90],
        ['b', 595, 842],
      ],
    },
  ],
};

describe('checking a plan', () => {
  test('a good plan comes back equal', () => {
    assert.deepEqual(parsePlan(good, 2), good);
  });

  test('it comes back as a new object, with nothing extra', () => {
    const extra = {
      ...good,
      evil: true,
      parts: [{ ...good.parts[0], also: 1 }],
    };
    const plan = parsePlan(extra, 2)!;
    assert.notEqual(plan, extra);
    assert.deepEqual(plan, good);
    assert.equal('evil' in plan, false);
    assert.equal('also' in plan.parts[0], false);
  });

  test('a JSON round trip, as it travels', () => {
    assert.deepEqual(parsePlan(JSON.parse(JSON.stringify(good)), 2), good);
  });

  test('__proto__ in JSON goes no further', () => {
    const raw = JSON.parse(
      '{"v":1,"__proto__":{"x":1},"parts":[{"name":"a","__proto__":{"y":1},"pages":[["p",0,0,0]]}]}',
    );
    const plan = parsePlan(raw, 1)!;
    assert.equal(Object.getPrototypeOf(plan), Object.prototype);
    assert.equal((plan as unknown as { x?: number }).x, undefined);
  });

  test('every turn there is, and no other', () => {
    for (const turn of [0, 90, 180, 270]) {
      assert.ok(
        parsePlan(
          { v: 1, parts: [{ name: '', pages: [['p', 0, 0, turn]] }] },
          1,
        ),
      );
    }
    for (const turn of [-90, 45, 360, '90', null]) {
      assert.equal(
        parsePlan(
          { v: 1, parts: [{ name: '', pages: [['p', 0, 0, turn]] }] },
          1,
        ),
        null,
        String(turn),
      );
    }
  });

  test('a file that isn’t one of the inputs', () => {
    const plan = { v: 1, parts: [{ name: 'a', pages: [['p', 2, 0, 0]] }] };
    assert.equal(parsePlan(plan, 2), null);
    assert.ok(parsePlan(plan, 3));
    assert.equal(parsePlan(plan, 0), null);
    assert.equal(parsePlan(plan, Number.NaN), null);
  });

  test('pages and files must be whole numbers from 0', () => {
    for (const page of [
      ['p', -1, 0, 0],
      ['p', 0, -1, 0],
      ['p', 0.5, 0, 0],
      ['p', 0, 1.5, 0],
      ['p', '0', 0, 0],
      ['p', 0, MAX_PLAN_PAGES, 0],
      ['p', 0, Infinity, 0],
    ]) {
      assert.equal(
        parsePlan({ v: 1, parts: [{ name: '', pages: [page] }] }, 3),
        null,
      );
    }
  });

  test('blank pages must be a size a PDF allows', () => {
    const blank = (width: unknown, height: unknown) =>
      parsePlan(
        { v: 1, parts: [{ name: '', pages: [['b', width, height]] }] },
        0,
      );
    assert.ok(blank(3, 14_400));
    assert.ok(blank(612.5, 792));
    assert.equal(blank(2, 100), null);
    assert.equal(blank(100, 14_401), null);
    assert.equal(blank(Number.NaN, 100), null);
    assert.equal(blank(Infinity, 100), null);
    assert.equal(blank('100', 100), null);
  });

  test('a page of the wrong shape', () => {
    for (const page of [
      ['p', 0, 0],
      ['p', 0, 0, 0, 0],
      ['b', 100],
      ['b', 100, 100, 100],
      ['x', 0, 0, 0],
      { 0: 'p', 1: 0, 2: 0, 3: 0, length: 4 },
      'p',
      null,
    ]) {
      assert.equal(
        parsePlan({ v: 1, parts: [{ name: '', pages: [page] }] }, 1),
        null,
        JSON.stringify(page),
      );
    }
  });

  test('a part with no pages, or no parts', () => {
    assert.equal(
      parsePlan({ v: 1, parts: [{ name: 'a', pages: [] }] }, 1),
      null,
    );
    assert.equal(parsePlan({ v: 1, parts: [] }, 1), null);
  });

  test('a part’s name must be text, and not endless', () => {
    const named = (name: unknown) =>
      parsePlan({ v: 1, parts: [{ name, pages: [['p', 0, 0, 0]] }] }, 1);
    assert.ok(named(''));
    assert.ok(named('x'.repeat(1000)));
    assert.equal(named('x'.repeat(1001)), null);
    assert.equal(named(5), null);
    assert.equal(named(undefined), null);
  });

  test('the wrong version or shape', () => {
    for (const raw of [
      null,
      undefined,
      5,
      'plan',
      [],
      {},
      { v: 2, parts: good.parts },
      { v: '1', parts: good.parts },
      { v: 1, parts: {} },
      { v: 1, parts: [null] },
      { v: 1, parts: ['a'] },
    ]) {
      assert.equal(parsePlan(raw, 2), null, JSON.stringify(raw));
    }
  });

  test('at most 20,000 pages in all', () => {
    const page = ['p', 0, 0, 0];
    const half = Array.from({ length: MAX_PLAN_PAGES / 2 }, () => page);
    assert.ok(
      parsePlan(
        {
          v: 1,
          parts: [
            { name: 'a', pages: half },
            { name: 'b', pages: half },
          ],
        },
        1,
      ),
    );
    assert.equal(
      parsePlan(
        {
          v: 1,
          parts: [
            { name: 'a', pages: half },
            { name: 'b', pages: [...half, page] },
          ],
        },
        1,
      ),
      null,
    );
  });

  test('at most 2,000 parts', () => {
    const part = { name: 'a', pages: [['p', 0, 0, 0]] };
    assert.ok(
      parsePlan(
        { v: 1, parts: Array.from({ length: MAX_PLAN_PARTS }, () => part) },
        1,
      ),
    );
    assert.equal(
      parsePlan(
        { v: 1, parts: Array.from({ length: MAX_PLAN_PARTS + 1 }, () => part) },
        1,
      ),
      null,
    );
  });

  test('a getter that throws is a bad plan, not a crash', () => {
    const raw = {
      v: 1,
      get parts(): unknown {
        throw new Error('no');
      },
    };
    assert.equal(parsePlan(raw, 1), null);
    const proxy = new Proxy(
      {},
      {
        get() {
          throw new Error('no');
        },
      },
    );
    assert.equal(parsePlan(proxy, 1), null);
  });

  test('10,000 random values never throw', () => {
    let seed = 3;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const atoms = [
      0,
      1,
      90,
      -1,
      2.5,
      'p',
      'b',
      '',
      null,
      true,
      600,
      Number.NaN,
    ];
    const value = (depth: number): unknown => {
      const roll = random();
      if (depth > 3 || roll < 0.4)
        return atoms[Math.floor(random() * atoms.length)];
      if (roll < 0.7)
        return Array.from({ length: Math.floor(random() * 5) }, () =>
          value(depth + 1),
        );
      return {
        v: random() < 0.8 ? 1 : 2,
        parts: value(depth + 1),
        name: value(depth + 1),
        pages: value(depth + 1),
      };
    };
    for (let round = 0; round < 10_000; round++) {
      const plan = parsePlan(value(0), 2);
      if (plan) assert.equal(plan.v, 1);
    }
  });
});

const page = (
  key: string,
  doc: string | null,
  n = 0,
  turn: 0 | 90 | 180 | 270 = 0,
): PlanSourcePage => ({
  key,
  doc,
  page: n,
  turn,
  size: [612, 792],
});

describe('the plan that saves a Board', () => {
  test('pages in Board order, by input, with their turns', () => {
    const board: PlanSource = {
      pages: [
        page('a', 'docB', 2),
        page('b', 'docA', 0, 90),
        page('c', 'docB', 0, 270),
      ],
      cuts: [],
    };
    assert.deepEqual(planOf(board, ['docA', 'docB'], ['Lease']), {
      v: 1,
      parts: [
        {
          name: 'Lease',
          pages: [
            ['p', 1, 2, 0],
            ['p', 0, 0, 90],
            ['p', 1, 0, 270],
          ],
        },
      ],
    });
  });

  test('blank pages keep their size, sides swapped when turned', () => {
    const blank = (turn: 0 | 90 | 180 | 270) =>
      planOf(
        {
          pages: [{ ...page('a', null, 0, turn), size: [595, 842] }],
          cuts: [],
        },
        [],
        ['x'],
      )!.parts[0].pages[0];
    assert.deepEqual(blank(0), ['b', 595, 842]);
    assert.deepEqual(blank(90), ['b', 842, 595]);
    assert.deepEqual(blank(180), ['b', 595, 842]);
    assert.deepEqual(blank(270), ['b', 842, 595]);
  });

  test('cuts make parts, named in turn', () => {
    const board: PlanSource = {
      pages: ['a', 'b', 'c', 'd', 'e'].map((key, n) => page(key, 'doc', n)),
      cuts: ['c', 'e'],
    };
    const plan = planOf(board, ['doc'], ['one', 'two', 'three'])!;
    assert.deepEqual(
      plan.parts.map((part) => [part.name, part.pages.map((p) => p[2])]),
      [
        ['one', [0, 1]],
        ['two', [2, 3]],
        ['three', [4]],
      ],
    );
  });

  test('a cut at the first page, or at a page now gone, makes no empty part', () => {
    const board: PlanSource = {
      pages: [page('a', 'doc', 0), page('b', 'doc', 1)],
      cuts: ['a', 'gone', 'b', 'b'],
    };
    assert.deepEqual(
      boardParts(board).map((part) => part.map((p) => p.key)),
      [['a'], ['b']],
    );
  });

  test('a part with no name given is named nothing, for the handler to name', () => {
    const board = { pages: [page('a', 'doc')], cuts: [] };
    assert.equal(planOf(board, ['doc'], [])!.parts[0].name, '');
  });

  test('a page from a PDF that isn’t an input', () => {
    assert.equal(
      planOf({ pages: [page('a', 'other')], cuts: [] }, ['doc'], ['x']),
      null,
    );
  });

  test('an empty Board can’t be saved', () => {
    assert.equal(planOf({ pages: [], cuts: [] }, ['doc'], []), null);
  });

  test('the same file given twice is named by its first place', () => {
    const plan = planOf(
      { pages: [page('a', 'doc')], cuts: [] },
      ['doc', 'doc'],
      ['x'],
    )!;
    assert.deepEqual(plan.parts[0].pages[0], ['p', 0, 0, 0]);
  });

  test('a Board past the limits gives no plan', () => {
    const pages = Array.from({ length: MAX_PLAN_PARTS + 1 }, (_, n) =>
      page(`k${n}`, 'doc', n),
    );
    const cuts = pages.map((p) => p.key);
    assert.equal(planOf({ pages, cuts }, ['doc'], []), null);
    assert.ok(planOf({ pages, cuts: [] }, ['doc'], []));
  });

  test('what planOf makes, parsePlan keeps', () => {
    const board: PlanSource = {
      pages: [page('a', 'x', 3, 180), page('b', null), page('c', 'y', 1)],
      cuts: ['b'],
    };
    const plan = planOf(board, ['x', 'y'], ['p1', 'p2'])!;
    assert.deepEqual(parsePlan(JSON.parse(JSON.stringify(plan)), 2), plan);
  });

  test('5,000 pages are planned quickly', () => {
    const pages = Array.from({ length: 5000 }, (_, n) =>
      page(`k${n}`, 'doc', n),
    );
    const started = performance.now();
    assert.equal(
      planOf({ pages, cuts: ['k2500'] }, ['doc'], ['a', 'b'])!.parts.length,
      2,
    );
    assert.ok(performance.now() - started < 100);
  });
});
