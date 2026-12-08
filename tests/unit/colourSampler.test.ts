// SPDX-License-Identifier: GPL-3.0-or-later
// Screen Colour Sampler: the formats a colour picked is written in, the
// last ten kept, newest first, and Pick Colour from Screen with a native
// part that only pretends: the panel goes first, a colour picked is kept,
// copied and said in an overlay, and Esc, a Mac without the magnifier, or a
// pick already under way change nothing.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parseColour } from '../../shared/launcher/calc/colour';
import {
  colourAnswer,
  colourItemId,
  keepColour,
  type KeptColour,
  MAX_RECENT_COLOURS,
  PICK_COLOUR_COMMAND,
  pickedColour,
  pickedCopies,
  pickedOverlay,
  readKeptColours,
  RECENT_COLOURS_COMMAND,
} from '../../shared/launcher/colourSampler';
import {
  APP_COMMANDS,
  checkItemId,
  describeActions,
} from '../../shared/launcher/commands';
import { overlayOf, type OverlayView } from '../../shared/launcher/overlay';
import type { LauncherView } from '../../shared/launcher/views';
import {
  ColourSampler,
  type ColourSamplerDeps,
} from '../../src/launcher/features/colourSampler';

const byte = (value: number) => value / 255;

describe('the formats a colour picked is copied in', () => {
  const table: [
    string,
    [number, number, number],
    { hex: string; rgb: string; hsl: string; swiftui: string },
  ][] = [
    [
      'red-orange',
      [229, 67, 42],
      {
        hex: '#e5432a',
        rgb: 'rgb(229, 67, 42)',
        hsl: 'hsl(8, 78.2%, 53.1%)',
        swiftui: 'Color(red: 0.898, green: 0.263, blue: 0.165)',
      },
    ],
    [
      'white',
      [255, 255, 255],
      {
        hex: '#ffffff',
        rgb: 'rgb(255, 255, 255)',
        hsl: 'hsl(0, 0%, 100%)',
        swiftui: 'Color(red: 1, green: 1, blue: 1)',
      },
    ],
    [
      'black',
      [0, 0, 0],
      {
        hex: '#000000',
        rgb: 'rgb(0, 0, 0)',
        hsl: 'hsl(0, 0%, 0%)',
        swiftui: 'Color(red: 0, green: 0, blue: 0)',
      },
    ],
    [
      'teal',
      [0, 128, 128],
      {
        hex: '#008080',
        rgb: 'rgb(0, 128, 128)',
        hsl: 'hsl(180, 100%, 25.1%)',
        swiftui: 'Color(red: 0, green: 0.502, blue: 0.502)',
      },
    ],
  ];
  for (const [name, [red, green, blue], formats] of table) {
    test(name, () => {
      const colour = pickedColour({
        red: byte(red),
        green: byte(green),
        blue: byte(blue),
      });
      assert.ok(colour);
      assert.deepEqual(pickedCopies(colour), formats);
      // Each reads back as the same colour, to within a step of 255.
      for (const written of Object.values(formats)) {
        const read = parseColour(written);
        assert.ok(read, written);
        for (const part of ['red', 'green', 'blue'] as const) {
          assert.ok(Math.abs(read.colour[part] - colour[part]) <= 1 / 255);
        }
      }
    });
  }

  test('a colour that strays a little past sRGB is taken at its edge', () => {
    assert.deepEqual(pickedColour({ red: 1.004, green: -0.003, blue: 0.5 }), {
      red: 1,
      green: 0,
      blue: 0.5,
      alpha: 1,
    });
  });

  const refused: [string, unknown][] = [
    ['nothing', null],
    ['a number', 0.5],
    ['a part missing', { red: 0.1, green: 0.2 }],
    ['a part not a number', { red: '1', green: 0, blue: 0 }],
    ['a part not finite', { red: Number.NaN, green: 0, blue: 0 }],
    ['a part far out', { red: 2, green: 0, blue: 0 }],
  ];
  for (const [what, value] of refused) {
    test(`isn’t one: ${what}`, () => {
      assert.equal(pickedColour(value), null);
    });
  }
});

describe('the colours kept', () => {
  test('are the newest first, with one picked again moved to the top', () => {
    let kept: KeptColour[] = [];
    kept = keepColour(kept, '#e5432a', 1000);
    kept = keepColour(kept, '#008080', 2000);
    kept = keepColour(kept, '#e5432a', 3000);
    assert.deepEqual(kept, [
      { hex: '#e5432a', at: 3000 },
      { hex: '#008080', at: 2000 },
    ]);
  });

  test('are ten at most: the oldest goes', () => {
    let kept: KeptColour[] = [];
    for (let at = 1; at <= MAX_RECENT_COLOURS + 3; at++) {
      kept = keepColour(kept, `#0000${at.toString(16).padStart(2, '0')}`, at);
    }
    assert.equal(kept.length, MAX_RECENT_COLOURS);
    assert.equal(kept[0]?.hex, '#00000d');
    assert.equal(kept.at(-1)?.hex, '#000004');
  });

  test('never share a time, even with the clock gone back', () => {
    let kept = keepColour([], '#111111', 5000);
    kept = keepColour(kept, '#222222', 4000);
    kept = keepColour(kept, '#333333', 5001);
    assert.deepEqual(
      kept.map(({ at }) => at),
      [5002, 5001, 5000],
    );
    assert.equal(new Set(kept.map(colourItemId)).size, 3);
  });

  test('take hex only as it is kept', () => {
    assert.deepEqual(keepColour([], '#E5432A', 1), []);
    assert.deepEqual(keepColour([], 'red', 1), []);
    assert.deepEqual(keepColour([], '#e5432a80', 1), []);
  });

  test('are read from the file as far as they can be trusted', () => {
    assert.deepEqual(readKeptColours('#e5432a'), []);
    assert.deepEqual(
      readKeptColours([
        { hex: '#008080', at: 10 },
        { hex: '#e5432a', at: 20 },
        { hex: '#e5432a', at: 30 },
        { hex: '#123456', at: 20 },
        { hex: 'javascript:', at: 40 },
        { hex: '#abcdef', at: -1 },
        { hex: '#abcdef', at: 1.5 },
        null,
        { hex: '#fedcba' },
      ]),
      [
        { hex: '#e5432a', at: 20 },
        { hex: '#008080', at: 10 },
      ],
    );
    const many = Array.from({ length: 30 }, (_, at) => ({
      hex: `#0000${at.toString(16).padStart(2, '0')}`,
      at: at + 1,
    }));
    assert.equal(readKeptColours(many).length, MAX_RECENT_COLOURS);
  });

  test('are each a calculator’s answer, offered in every format', () => {
    const kept = { hex: '#e5432a', at: 1234 };
    assert.deepEqual(colourAnswer(kept), {
      result: '#e5432a',
      copy: '#e5432a',
      expression: 'rgb(229, 67, 42)',
    });
    const id = colourItemId(kept);
    assert.equal(id, 'calc:colour-1234');
    // A row the service didn't list isn't run.
    assert.equal(checkItemId(id, new Set()), null);
    const item = checkItemId(id, new Set(), { has: (one) => one === id });
    assert.ok(item);
    const actions = describeActions(item, [], [], colourAnswer(kept)).map(
      ({ id: action }) => action,
    );
    for (const action of ['copy-hex', 'copy-rgb', 'copy-hsl', 'copy-swiftui']) {
      assert.ok(actions.includes(action as never), action);
    }
  });
});

describe('the commands and the note', () => {
  test('both commands are listed', () => {
    const ids = APP_COMMANDS.map(({ id }) => id);
    assert.ok(ids.includes(PICK_COLOUR_COMMAND.id));
    assert.ok(ids.includes(RECENT_COLOURS_COMMAND.id));
  });

  test('the note is an overlay a screen takes, that clicks go through', () => {
    const view = pickedOverlay('#e5432a');
    assert.deepEqual(overlayOf(view), view);
    assert.equal(view.clickThrough, true);
    assert.deepEqual(view.place, { at: 'pointer' });
    assert.equal(
      view.content.kind === 'hud' && view.content.title,
      'Copied #e5432a',
    );
  });
});

/** The sampler over a Mac that is all pretend: `sampleColour` hands its
 *  answer to `answer`, which the test calls when it likes. */
function setup(
  given: { native?: ColourSamplerDeps['native']; overlays?: boolean } = {},
) {
  const done: string[] = [];
  let kept: KeptColour[] = [];
  let now = 1000;
  let answer: ((value: unknown) => void) | null = null;
  const overlays: OverlayView[] = [];
  const pushed: LauncherView[] = [];
  const native: ReturnType<ColourSamplerDeps['native']> = {
    sampleColour: (done_) => {
      if (answer) return false;
      done.push('magnifier');
      answer = (value) => {
        answer = null;
        done_(value as Parameters<typeof done_>[0]);
      };
      return true;
    },
  };
  const sampler = new ColourSampler({
    native: given.native ?? (() => native),
    kept: () => kept,
    keep: (hex) => {
      done.push(`keep ${hex}`);
      kept = keepColour(kept, hex, (now += 1000));
    },
    hidePanel: async () => {
      done.push('hide');
    },
    copy: async (text) => {
      done.push(`copy ${text}`);
    },
    overlay: (view) => {
      overlays.push(view);
      return given.overlays ?? true;
    },
    push: (view) => {
      pushed.push(view);
      return { kind: 'push', viewId: 'v1', view };
    },
  });
  /** Waits until the magnifier shows, then picks `value` with it. */
  const pick = async (value: unknown) => {
    for (let tries = 0; tries < 50 && !answer; tries++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(answer, 'the magnifier never showed');
    answer(value);
  };
  return {
    sampler,
    done,
    overlays,
    pushed,
    pick,
    kept: () => kept,
  };
}

describe('Pick Colour from Screen', () => {
  test('hides the panel first, then keeps, copies and says the colour', async () => {
    const { sampler, done, overlays, pick, kept } = setup();
    const running = sampler.pick();
    await pick({ red: byte(229), green: byte(67), blue: byte(42) });
    assert.deepEqual(await running, { kind: 'done', hide: true });
    assert.deepEqual(done, [
      'hide',
      'magnifier',
      'keep #e5432a',
      'copy #e5432a',
    ]);
    assert.deepEqual(overlays, [pickedOverlay('#e5432a')]);
    assert.deepEqual(
      kept().map(({ hex }) => hex),
      ['#e5432a'],
    );
  });

  test('Esc copies and keeps nothing, and shows no note', async () => {
    const { sampler, done, overlays, pick, kept } = setup();
    const running = sampler.pick();
    await pick(null);
    assert.deepEqual(await running, { kind: 'done', hide: true });
    assert.deepEqual(done, ['hide', 'magnifier']);
    assert.deepEqual(overlays, []);
    assert.deepEqual(kept(), []);
  });

  test('what isn’t a colour is taken as nothing picked', async () => {
    const { sampler, done, pick } = setup();
    const running = sampler.pick();
    await pick({ red: 'all' });
    await running;
    assert.deepEqual(done, ['hide', 'magnifier']);
  });

  test('a screen without overlays still has the colour copied', async () => {
    const { sampler, done, pick } = setup({ overlays: false });
    const running = sampler.pick();
    await pick({ red: 0, green: 0, blue: 0 });
    await running;
    assert.ok(done.includes('copy #000000'));
  });

  test('is refused where the native part has no magnifier', async () => {
    for (const native of [() => null, () => ({})]) {
      const { sampler, done } = setup({ native });
      await assert.rejects(sampler.pick(), /can’t be picked on this Mac/);
      assert.deepEqual(done, []);
    }
  });

  test('is refused where the magnifier won’t show', async () => {
    const { sampler, done } = setup({
      native: () => ({ sampleColour: () => false }),
    });
    await assert.rejects(sampler.pick(), /couldn’t be shown/);
    assert.deepEqual(done, ['hide']);
    // And may be tried again.
    await assert.rejects(sampler.pick(), /couldn’t be shown/);
  });

  test('is refused while a colour is being picked, and not after', async () => {
    const { sampler, pick } = setup();
    const first = sampler.pick();
    await assert.rejects(sampler.pick(), /being picked already/);
    await pick(null);
    await first;
    const second = sampler.pick();
    await pick(null);
    assert.deepEqual(await second, { kind: 'done', hide: true });
  });
});

describe('Recent Colours', () => {
  test('lists the colours kept, newest first, as calculator rows', async () => {
    const { sampler, pick, pushed } = setup();
    for (const red of [10, 20]) {
      const running = sampler.pick();
      await pick({ red: byte(red), green: 0, blue: 0 });
      await running;
    }
    sampler.view();
    const view = pushed[0];
    assert.ok(view?.type === 'list');
    assert.equal(view.title, 'Recent Colours');
    const rows = view.sections[0]?.items ?? [];
    assert.deepEqual(
      rows.map(({ title, subtitle, source }) => ({ title, subtitle, source })),
      [
        { title: '#140000', subtitle: 'rgb(20, 0, 0)', source: 'calc' },
        { title: '#0a0000', subtitle: 'rgb(10, 0, 0)', source: 'calc' },
      ],
    );
    // Each drawn with its swatch, and copied in every format.
    assert.deepEqual(rows[0]?.calc?.swatch, ['#140000']);
    assert.ok(rows[0]?.actions?.includes('copy-swiftui'));
    const id = rows[0]?.id ?? '';
    assert.equal(sampler.has(id), true);
    assert.equal(sampler.entry(id)?.copy, '#140000');
    assert.equal(sampler.has('calc:colour-1'), false);
    assert.equal(sampler.entry('calc:1'), undefined);
  });

  test('says so with none kept', () => {
    const { sampler, pushed } = setup();
    sampler.view();
    const view = pushed[0];
    assert.ok(view?.type === 'list');
    assert.deepEqual(view.sections[0]?.items, []);
    assert.equal(view.searchPlaceholder, 'No colours picked yet');
  });
});
