// SPDX-License-Identifier: GPL-3.0-or-later
// External Display Brightness: the DDC/CI messages and their checksums, the
// steps the brightness keys take, the display under the pointer, and the
// feature on a fake native part that answers as a display would. No real
// display is read or set.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  BRIGHTNESS_OFF,
  BRIGHTNESS_STEPS,
  brightnessStatus,
  CANT_REACH_DISPLAYS,
  displayAt,
  fromPercent,
  getVcpPacket,
  isDisplayId,
  isPercent,
  readExternalDisplays,
  readPoint,
  readVcpReply,
  setVcpPacket,
  stepPercent,
  stepValue,
  toPercent,
  VCP_BRIGHTNESS,
  VCP_CONTRAST,
  VCP_READ_LENGTH,
  type VcpCode,
} from '../../shared/launcher/brightness';
import {
  BRIGHTNESS_TRIES,
  DDC_GAP_MS,
  DisplayBrightness,
  READ_FRESH_MS,
} from '../../src/launcher/features/brightness';
import type { LauncherNative } from '../../src/native/launcher';

const LEFT = '11111111-2222-3333-4444-555555555555';
const RIGHT = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
const TV = '99999999-8888-7777-6666-555555555555';
const MUTE = '12345678-1234-1234-1234-123456789ABC';

const xorAll = (bytes: number[]) => bytes.reduce((sum, one) => sum ^ one, 0);

/** A reply as a display gives it, with a sound checksum unless told. */
function reply(
  code: number,
  current: number,
  max: number,
  { result = 0, checksum }: { result?: number; checksum?: number } = {},
): number[] {
  const body = [
    0x6e,
    0x88,
    0x02,
    result,
    code,
    0x00,
    max >> 8,
    max & 0xff,
    current >> 8,
    current & 0xff,
  ];
  return [...body, checksum ?? 0x50 ^ xorAll(body)];
}

describe('the messages sent to a display', () => {
  test('Get VCP Feature for brightness is the standard’s own example', () => {
    // 6E 51 82 01 10 AC, less the two addresses the native part sends.
    assert.deepEqual(getVcpPacket(VCP_BRIGHTNESS), [0x82, 0x01, 0x10, 0xac]);
    assert.deepEqual(getVcpPacket(VCP_CONTRAST), [0x82, 0x01, 0x12, 0xae]);
  });

  test('Set VCP Feature carries the value high byte first, and its checksum covers both addresses', () => {
    assert.deepEqual(
      setVcpPacket(VCP_BRIGHTNESS, 50),
      [0x84, 0x03, 0x10, 0x00, 0x32, 0x9a],
    );
    const big = setVcpPacket(VCP_CONTRAST, 0x1234);
    assert.deepEqual(big.slice(0, 5), [0x84, 0x03, 0x12, 0x12, 0x34]);
    // Every message's bytes, with both addresses, come to nought.
    for (const packet of [
      big,
      setVcpPacket(VCP_BRIGHTNESS, 0),
      setVcpPacket(VCP_BRIGHTNESS, 0xffff),
      getVcpPacket(VCP_CONTRAST),
    ]) {
      assert.equal(xorAll([0x6e, 0x51, ...packet]), 0);
    }
  });

  test('a value no display takes is refused', () => {
    for (const bad of [-1, 0x10000, 1.5, Number.NaN]) {
      assert.throws(() => setVcpPacket(VCP_BRIGHTNESS, bad), /Not a value/);
    }
  });
});

describe('a display’s reply', () => {
  test('a sound one gives the value and the maximum', () => {
    const read = reply(0x10, 50, 100);
    assert.equal(read.at(-1), 0xf2);
    assert.deepEqual(readVcpReply(read, VCP_BRIGHTNESS), {
      current: 50,
      max: 100,
    });
    assert.deepEqual(readVcpReply(reply(0x12, 300, 1000), VCP_CONTRAST), {
      current: 300,
      max: 1000,
    });
  });

  test('one with a byte before it, as some adapters give, is found', () => {
    assert.deepEqual(readVcpReply([0x6f, ...reply(0x10, 7, 100)], 0x10), {
      current: 7,
      max: 100,
    });
  });

  test('a value over the maximum is taken as the maximum', () => {
    assert.deepEqual(readVcpReply(reply(0x10, 120, 100), 0x10), {
      current: 100,
      max: 100,
    });
  });

  test('anything unsound is no reply', () => {
    const bad: [string, unknown][] = [
      ['a wrong checksum', reply(0x10, 50, 100, { checksum: 0 })],
      ['a code it doesn’t have', reply(0x10, 50, 100, { result: 1 })],
      ['another code', reply(0x12, 50, 100)],
      ['no maximum', reply(0x10, 0, 0)],
      ['too short', reply(0x10, 50, 100).slice(0, 10)],
      ['nothing', []],
      ['not a list', 'reply'],
      ['null', null],
      ['not bytes', reply(0x10, 50, 100).map(String)],
      ['past a byte', [...reply(0x10, 50, 100).slice(0, 10), 0x1f2]],
      ['fractions', reply(0x10, 50, 100).map((one) => one + 0.5)],
      ['far too long', Array.from({ length: 65 }, () => 0)],
    ];
    for (const [what, read] of bad) {
      assert.equal(readVcpReply(read, VCP_BRIGHTNESS), null, what);
    }
  });
});

describe('percent and steps', () => {
  test('a value is a percent of its maximum, and back', () => {
    assert.equal(toPercent({ current: 50, max: 100 }), 50);
    assert.equal(toPercent({ current: 128, max: 255 }), 50);
    assert.equal(fromPercent(50, 255), 128);
    assert.equal(fromPercent(150, 100), 100);
    assert.equal(fromPercent(-5, 100), 0);
    for (let percent = 0; percent <= 100; percent++) {
      assert.equal(
        toPercent({ current: fromPercent(percent, 100), max: 100 }),
        percent,
      );
    }
  });

  test('only whole percents from 0 to 100 are one', () => {
    assert.equal(isPercent(0), true);
    assert.equal(isPercent(100), true);
    for (const bad of [-1, 101, 2.5, '50', null, Number.NaN]) {
      assert.equal(isPercent(bad), false, String(bad));
    }
  });

  test('a press moves to the next of sixteen steps, and no further than either end', () => {
    assert.equal(stepPercent(50, 1), 56);
    assert.equal(stepPercent(50, -1), 44);
    assert.equal(stepPercent(0, -1), 0);
    assert.equal(stepPercent(100, 1), 100);
    // Between two steps: the nearer in the direction pressed.
    assert.equal(stepPercent(53, 1), 56);
    assert.equal(stepPercent(53, -1), 50);
    let percent = 0;
    for (let press = 0; press < BRIGHTNESS_STEPS; press++) {
      percent = stepPercent(percent, 1);
    }
    assert.equal(percent, 100);
  });

  test('a display with few levels moves one of its own, never stuck', () => {
    for (const max of [1, 3, 10, 100, 255, 1000]) {
      let current = 0;
      let presses = 0;
      while (current < max) {
        const next = stepValue({ current, max }, 1);
        assert.ok(next > current, `up from ${current} of ${max}`);
        current = next;
        presses++;
      }
      assert.ok(presses <= Math.max(BRIGHTNESS_STEPS, max), String(max));
      while (current > 0) {
        const next = stepValue({ current, max }, -1);
        assert.ok(next < current, `down from ${current} of ${max}`);
        current = next;
      }
      assert.equal(stepValue({ current: 0, max }, -1), 0);
      assert.equal(stepValue({ current: max, max }, 1), max);
    }
  });
});

describe('the displays and the pointer', () => {
  test('displays listed are kept only where sound, once each', () => {
    const listed = readExternalDisplays([
      {
        id: LEFT.toLowerCase(),
        name: 'Studio',
        x: -1920,
        y: 0,
        width: 1920,
        height: 1080,
        ddc: true,
      },
      { id: LEFT, name: 'Again', x: 0, y: 0, width: 10, height: 10, ddc: true },
      {
        id: 'not-a-uuid',
        name: 'Odd',
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        ddc: true,
      },
      {
        id: RIGHT,
        name: '',
        x: 1512,
        y: 0,
        width: 2560,
        height: 1440,
        ddc: 'yes',
      },
      {
        id: TV,
        name: 'TV\u0007\nRoom',
        x: 0,
        y: 0,
        width: 0,
        height: 1080,
        ddc: true,
      },
      {
        id: MUTE,
        name: 'x'.repeat(200),
        x: 0.5,
        y: 0,
        width: 10,
        height: 10,
        ddc: true,
      },
      null,
      'display',
    ]);
    assert.deepEqual(listed, [
      {
        id: LEFT,
        name: 'Studio',
        x: -1920,
        y: 0,
        width: 1920,
        height: 1080,
        ddc: true,
      },
      {
        id: RIGHT,
        name: 'Display',
        x: 1512,
        y: 0,
        width: 2560,
        height: 1440,
        ddc: false,
      },
    ]);
    assert.deepEqual(readExternalDisplays('displays'), []);
    assert.equal(
      readExternalDisplays([
        {
          id: TV,
          name: 'Living​Room\n'.repeat(20),
          x: 0,
          y: 0,
          width: 1,
          height: 1,
        },
      ])[0]!.name.length,
      64,
    );
  });

  test('a display’s id is a UUID in capitals', () => {
    assert.equal(isDisplayId(LEFT), true);
    assert.equal(isDisplayId(RIGHT.toLowerCase()), false);
    assert.equal(isDisplayId(`${LEFT} `), false);
    assert.equal(isDisplayId(5), false);
  });

  test('the display under the pointer, to the left of the main one too', () => {
    const displays = readExternalDisplays([
      {
        id: LEFT,
        name: 'Left',
        x: -1920,
        y: -200,
        width: 1920,
        height: 1080,
        ddc: true,
      },
      {
        id: RIGHT,
        name: 'Right',
        x: 1512,
        y: 0,
        width: 2560,
        height: 1440,
        ddc: true,
      },
    ]);
    assert.equal(displayAt({ x: -1, y: 0 }, displays)?.id, LEFT);
    assert.equal(displayAt({ x: -1920, y: -200 }, displays)?.id, LEFT);
    assert.equal(displayAt({ x: 1512, y: 1439.5 }, displays)?.id, RIGHT);
    // The Mac's own display is none of them; an edge belongs to the next.
    assert.equal(displayAt({ x: 700, y: 400 }, displays), null);
    assert.equal(displayAt({ x: 0, y: 0 }, displays), null);
    assert.equal(displayAt({ x: 4072, y: 10 }, displays), null);
  });

  test('the pointer is read only as two numbers', () => {
    assert.deepEqual(readPoint({ x: 1.5, y: -3 }), { x: 1.5, y: -3 });
    for (const bad of [
      null,
      { x: 1 },
      { x: '1', y: 2 },
      { x: Infinity, y: 0 },
      5,
    ]) {
      assert.equal(readPoint(bad), null);
    }
  });

  test('Settings hears of a problem only once it is on', () => {
    assert.deepEqual(brightnessStatus(false, false), {});
    assert.deepEqual(brightnessStatus(true, true), {});
    assert.deepEqual(brightnessStatus(true, false), {
      problem: CANT_REACH_DISPLAYS,
    });
  });
});

/** A display as the fake native part has it. */
interface FakeDisplay {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  ddc: boolean;
  /** Whether it answers at all. */
  answers: boolean;
  brightness: { current: number; max: number };
  contrast: { current: number; max: number } | null;
}

type Native = Pick<
  LauncherNative,
  'ddcReady' | 'externalDisplays' | 'ddcRead' | 'ddcWrite' | 'pointerLocation'
>;

const CODES: Record<number, 'brightness' | 'contrast'> = {
  [VCP_BRIGHTNESS]: 'brightness',
  [VCP_CONTRAST]: 'contrast',
};

/** A native part with displays that answer as DDC/CI says, and a log of
 *  every message. */
function fakeMac(displays: Record<string, FakeDisplay>) {
  const reads: string[] = [];
  const writes: { id: string; code: number; value: number }[] = [];
  const log: string[] = [];
  let pointer = { x: 0, y: 0 };
  let holdWrites: (() => void)[] | null = null;
  let failWrites = false;
  const native: Native = {
    ddcReady: () => true,
    externalDisplays: () =>
      Object.entries(displays).map(
        ([id, { name, x, y, width, height, ddc }]) => ({
          id,
          name,
          x,
          y,
          width,
          height,
          ddc,
        }),
      ),
    ddcRead: async (id, bytes, length) => {
      assert.equal(length, VCP_READ_LENGTH);
      assert.equal(xorAll([0x6e, 0x51, ...bytes]), 0, 'checksum');
      assert.deepEqual(bytes.slice(0, 2), [0x82, 0x01]);
      const code = bytes[2]!;
      reads.push(`${id}:${CODES[code]}`);
      log.push('read');
      const display = displays[id];
      if (!display?.answers) return null;
      const value = display[CODES[code]!];
      // One without the setting says so, as the standard has it.
      if (!value) return [...reply(code, 0, 1, { result: 1 }), 0];
      return [...reply(code, value.current, value.max), 0];
    },
    ddcWrite: async (id, bytes) => {
      assert.equal(xorAll([0x6e, 0x51, ...bytes]), 0, 'checksum');
      assert.deepEqual(bytes.slice(0, 2), [0x84, 0x03]);
      const code = bytes[2]! as VcpCode;
      const value = (bytes[3]! << 8) | bytes[4]!;
      log.push('write');
      if (holdWrites) await new Promise<void>((go) => holdWrites!.push(go));
      if (failWrites) return false;
      writes.push({ id, code, value });
      const setting = displays[id]?.[CODES[code]!];
      if (setting) setting.current = value;
      return true;
    },
    pointerLocation: () => pointer,
  };
  return {
    native,
    reads,
    writes,
    log,
    point: (x: number, y: number) => {
      pointer = { x, y };
    },
    hold: () => {
      holdWrites = [];
    },
    release: () => {
      const held = holdWrites ?? [];
      holdWrites = null;
      for (const go of held) go();
    },
    failWrites: (fail: boolean) => {
      failWrites = fail;
    },
  };
}

const display = (over: Partial<FakeDisplay>): FakeDisplay => ({
  name: 'Display',
  x: 0,
  y: 0,
  width: 1920,
  height: 1080,
  ddc: true,
  answers: true,
  brightness: { current: 50, max: 100 },
  contrast: { current: 70, max: 100 },
  ...over,
});

/** Four displays: one with both settings, one with only brightness, one
 *  over a cable DDC/CI can't go down, and one that never answers. */
const fourDisplays = () => ({
  [LEFT]: display({ name: 'Studio', x: -1920 }),
  [RIGHT]: display({
    name: 'Office',
    x: 1512,
    brightness: { current: 200, max: 255 },
    contrast: null,
  }),
  [TV]: display({ name: 'Television', x: 4000, ddc: false }),
  [MUTE]: display({ name: 'Old Monitor', x: 6000, answers: false }),
});

/** Lets every promise waiting settle. */
const settle = async () => {
  for (let at = 0; at < 20; at++) await new Promise((go) => setImmediate(go));
};

function setUp(
  displays: Record<string, FakeDisplay> = fourDisplays(),
  options: { on?: boolean; hidden?: boolean; native?: Native | null } = {},
) {
  const mac = fakeMac(displays);
  let on = options.on ?? true;
  let now = 1_000_000;
  const pauses: number[] = [];
  const brightness = new DisplayBrightness({
    native: () => (options.native === undefined ? mac.native : options.native),
    on: () => on,
    hidden: options.hidden ?? false,
    now: () => now,
    pause: async (ms) => {
      pauses.push(ms);
      mac.log.push(`pause ${ms}`);
    },
  });
  return {
    mac,
    brightness,
    pauses,
    turn: (to: boolean) => {
      on = to;
    },
    later: (ms: number) => {
      now += ms;
    },
  };
}

describe('External Display Brightness', () => {
  test('lists each display: those that answer with their sliders, the rest as not supported', async () => {
    const { brightness, mac } = setUp();
    assert.deepEqual(await brightness.lines(), [
      {
        id: LEFT,
        name: 'Studio',
        supported: true,
        brightness: 50,
        contrast: 70,
      },
      {
        id: RIGHT,
        name: 'Office',
        supported: true,
        brightness: 78,
        contrast: null,
      },
      {
        id: TV,
        name: 'Television',
        supported: false,
        brightness: null,
        contrast: null,
      },
      {
        id: MUTE,
        name: 'Old Monitor',
        supported: false,
        brightness: null,
        contrast: null,
      },
    ]);
    // The one DDC/CI can't reach is never asked; the silent one is asked
    // for its brightness a few times, and never for its contrast.
    assert.equal(mac.reads.filter((one) => one.startsWith(TV)).length, 0);
    assert.deepEqual(
      mac.reads.filter((one) => one.startsWith(MUTE)),
      Array.from({ length: BRIGHTNESS_TRIES }, () => `${MUTE}:brightness`),
    );
  });

  test('every message waits a moment after the one before', async () => {
    const { brightness, mac } = setUp();
    await brightness.lines();
    await brightness.set(LEFT, { brightness: 20 });
    await settle();
    const gap = `pause ${DDC_GAP_MS}`;
    let last = -1;
    mac.log.forEach((one, at) => {
      if (one === gap) return;
      if (last >= 0) {
        assert.ok(mac.log.slice(last + 1, at).includes(gap), `message ${at}`);
      }
      last = at;
    });
    assert.ok(mac.log.includes('write'));
  });

  test('what was read is kept a while, then read again', async () => {
    const { brightness, mac, later } = setUp();
    await brightness.lines();
    const first = mac.reads.length;
    later(READ_FRESH_MS - 1);
    await brightness.lines();
    assert.equal(mac.reads.length, first);
    later(1);
    await brightness.lines();
    assert.ok(mac.reads.length > first);
  });

  test('two menus opening at once read each display once', async () => {
    const { brightness, mac } = setUp({ [LEFT]: display({}) });
    await Promise.all([brightness.lines(), brightness.lines()]);
    assert.deepEqual(mac.reads, [`${LEFT}:brightness`, `${LEFT}:contrast`]);
  });

  test('a slider sets the display, in its own units', async () => {
    const { brightness, mac } = setUp();
    await brightness.set(RIGHT, { brightness: 100 });
    await brightness.set(LEFT, { contrast: 25 });
    await settle();
    assert.deepEqual(mac.writes, [
      { id: RIGHT, code: VCP_BRIGHTNESS, value: 255 },
      { id: LEFT, code: VCP_CONTRAST, value: 25 },
    ]);
    const lines = await brightness.lines();
    assert.equal(lines[0]!.contrast, 25);
    assert.equal(lines[1]!.brightness, 100);
  });

  test('a slider dragged sends only where it ended up, once the display is ready', async () => {
    const { brightness, mac } = setUp();
    await brightness.lines();
    mac.hold();
    await brightness.set(LEFT, { brightness: 10 });
    await settle();
    for (const percent of [20, 30, 40, 55]) {
      await brightness.set(LEFT, { brightness: percent });
    }
    // Shown at once as asked, before it is sent.
    assert.equal((await brightness.lines())[0]!.brightness, 55);
    mac.release();
    await settle();
    mac.release();
    await settle();
    assert.deepEqual(
      mac.writes.map(({ value }) => value),
      [10, 55],
    );
  });

  test('refusals: a display not connected, one that doesn’t answer, a contrast it hasn’t', async () => {
    const { brightness, mac } = setUp();
    await assert.rejects(
      brightness.set('00000000-0000-0000-0000-000000000000', { brightness: 5 }),
      /isn’t connected/,
    );
    await assert.rejects(
      brightness.set(TV, { brightness: 5 }),
      /doesn’t answer/,
    );
    await assert.rejects(
      brightness.set(MUTE, { brightness: 5 }),
      /doesn’t answer/,
    );
    await assert.rejects(brightness.set(RIGHT, { contrast: 5 }), /no contrast/);
    await settle();
    assert.deepEqual(mac.writes, []);
  });

  test('Brighten Display and Dim Display step the display under the pointer', async () => {
    const { brightness, mac } = setUp();
    mac.point(-100, 500);
    assert.deepEqual(await brightness.step(1), {
      kind: 'done',
      hide: false,
      toast: 'Studio: 56%',
    });
    assert.deepEqual((await brightness.step(1)).toast, 'Studio: 63%');
    mac.point(1600, 10);
    assert.deepEqual((await brightness.step(-1)).toast, 'Office: 75%');
    await settle();
    assert.deepEqual(mac.writes, [
      { id: LEFT, code: VCP_BRIGHTNESS, value: 56 },
      { id: LEFT, code: VCP_BRIGHTNESS, value: 63 },
      { id: RIGHT, code: VCP_BRIGHTNESS, value: fromPercent(75, 255) },
    ]);
  });

  test('a step is refused off an external display, and on one that doesn’t answer', async () => {
    const { brightness, mac } = setUp();
    mac.point(700, 400);
    assert.equal(
      (await brightness.step(1)).toast,
      'The pointer isn’t on an external display',
    );
    mac.point(4100, 10);
    assert.equal((await brightness.step(1)).toast, 'Television doesn’t answer');
    mac.point(6100, 10);
    assert.equal(
      (await brightness.step(-1)).toast,
      'Old Monitor doesn’t answer',
    );
    await settle();
    assert.deepEqual(mac.writes, []);
  });

  test('off, nothing is read or set, and the menu has no displays', async () => {
    const { brightness, mac } = setUp(undefined, { on: false });
    assert.deepEqual(await brightness.lines(), []);
    assert.equal(brightness.shown(), false);
    assert.equal((await brightness.step(1)).toast, BRIGHTNESS_OFF);
    await assert.rejects(brightness.set(LEFT, { brightness: 5 }), /Turn on/);
    assert.deepEqual(brightness.status(), {});
    assert.deepEqual(mac.log, []);
  });

  test('in the tests’ hidden mode no display is touched', async () => {
    const { brightness, mac } = setUp(undefined, { hidden: true });
    assert.deepEqual(await brightness.lines(), []);
    assert.equal((await brightness.step(1)).toast, CANT_REACH_DISPLAYS);
    assert.deepEqual(mac.log, []);
  });

  test('where this Mac can’t reach displays it can’t be turned on, and says why', async () => {
    const mac = fakeMac(fourDisplays());
    for (const native of [
      null,
      { ...mac.native, ddcReady: () => false },
      { ...mac.native, ddcRead: undefined },
      {
        ...mac.native,
        ddcReady: () => {
          throw new Error('gone');
        },
      },
    ]) {
      const { brightness } = setUp(undefined, { native });
      assert.throws(() => brightness.turningOn(), /can’t be dimmed/);
      assert.deepEqual(brightness.status(), { problem: CANT_REACH_DISPLAYS });
      assert.equal(brightness.shown(), false);
      assert.deepEqual(await brightness.lines(), []);
      await assert.rejects(
        brightness.set(LEFT, { brightness: 5 }),
        /can’t be dimmed/,
      );
    }
    const { brightness } = setUp();
    assert.doesNotThrow(() => brightness.turningOn());
    assert.equal(brightness.shown(), true);
  });

  test('turned off, nothing waiting is sent and nothing read is kept', async () => {
    const { brightness, mac, turn } = setUp();
    await brightness.lines();
    mac.hold();
    await brightness.set(LEFT, { brightness: 10 });
    await settle();
    await brightness.set(LEFT, { brightness: 90 });
    turn(false);
    brightness.forget();
    mac.release();
    await settle();
    mac.release();
    await settle();
    assert.deepEqual(
      mac.writes.map(({ value }) => value),
      [10],
    );
    // On again, every display is read afresh.
    turn(true);
    const before = mac.reads.length;
    await brightness.lines();
    assert.ok(mac.reads.length > before);
  });

  test('a write the display didn’t take is read again next time', async () => {
    const { brightness, mac } = setUp({ [LEFT]: display({}) });
    await brightness.lines();
    mac.failWrites(true);
    await brightness.set(LEFT, { brightness: 10 });
    await settle();
    const before = mac.reads.length;
    assert.equal((await brightness.lines())[0]!.brightness, 50);
    assert.ok(mac.reads.length > before);
  });

  test('a native part that throws is a display that doesn’t answer, or none', async () => {
    const mac = fakeMac(fourDisplays());
    const { brightness } = setUp(undefined, {
      native: {
        ...mac.native,
        ddcRead: async () => {
          throw new Error('bus');
        },
      },
    });
    const lines = await brightness.lines();
    assert.equal(lines.length, 4);
    assert.ok(lines.every(({ supported }) => !supported));
    const { brightness: none } = setUp(undefined, {
      native: {
        ...mac.native,
        externalDisplays: () => {
          throw new Error('gone');
        },
      },
    });
    assert.deepEqual(await none.lines(), []);
  });

  test('a display unplugged is forgotten, and read afresh when it is back', async () => {
    const displays: Record<string, FakeDisplay> = { [LEFT]: display({}) };
    const { brightness, mac } = setUp(displays);
    await brightness.lines();
    const kept = displays[LEFT]!;
    delete displays[LEFT];
    assert.deepEqual(await brightness.lines(), []);
    displays[LEFT] = { ...kept, brightness: { current: 10, max: 100 } };
    const reads = mac.reads.length;
    assert.equal((await brightness.lines())[0]!.brightness, 10);
    assert.ok(mac.reads.length > reads);
  });
});
