// SPDX-License-Identifier: GPL-3.0-or-later
// Bluetooth off while the Mac sleeps, and back on as it wakes. The native
// part, the clock and macOS's answers are fakes: no real Bluetooth is
// touched.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type BluetoothAccess,
  bluetoothSleepStatus,
  CANT_SWITCH,
  offAtSleep,
  readBluetoothAccess,
  readBluetoothPower,
  stepAtWake,
  WAKE_RETRIES_MS,
} from '../../shared/launcher/bluetoothSleep';
import { BluetoothSleep } from '../../src/launcher/features/bluetoothSleep';
import { Permissions } from '../../src/launcher/permissions';
import type { LauncherNative } from '../../src/native/launcher';

describe('what to do as the Mac sleeps', () => {
  test('Bluetooth that is on is turned off, while this is on and allowed', () => {
    assert.equal(offAtSleep(true, 'granted', true), true);
  });

  test('nothing, when it is off, can’t be read, isn’t allowed, or this is off', () => {
    assert.equal(offAtSleep(true, 'granted', false), false);
    assert.equal(offAtSleep(true, 'granted', null), false);
    for (const access of ['denied', 'unasked', 'unknown'] as const) {
      assert.equal(offAtSleep(true, access, true), false, access);
    }
    assert.equal(offAtSleep(false, 'granted', true), false);
  });
});

describe('what to do as the Mac wakes', () => {
  test('turned back on, only if this turned it off', () => {
    assert.equal(stepAtWake(true, 'granted', false), 'turn-on');
    assert.equal(stepAtWake(false, 'granted', false), null);
    assert.equal(stepAtWake(false, 'granted', true), null);
  });

  test('one turned on meanwhile, or no longer allowed, is forgotten', () => {
    assert.equal(stepAtWake(true, 'granted', true), 'forget');
    assert.equal(stepAtWake(true, 'denied', false), 'forget');
  });

  test('one that can’t be read yet is tried again', () => {
    assert.equal(stepAtWake(true, 'granted', null), 'wait');
  });
});

describe('how it stands, for Settings', () => {
  test('off needs nothing', () => {
    assert.deepEqual(bluetoothSleepStatus(false, 'denied', false), {
      missing: [],
    });
  });

  test('on, Bluetooth is missing until macOS allows it', () => {
    assert.deepEqual(bluetoothSleepStatus(true, 'granted', true), {
      missing: [],
    });
    assert.deepEqual(bluetoothSleepStatus(true, 'denied', true), {
      missing: ['bluetooth'],
    });
    assert.deepEqual(bluetoothSleepStatus(true, 'unasked', true), {
      missing: ['bluetooth'],
    });
  });

  test('on a Mac that can’t switch Bluetooth, it says so', () => {
    for (const [access, canSwitch] of [
      ['granted', false],
      ['unknown', true],
    ] as const) {
      assert.deepEqual(bluetoothSleepStatus(true, access, canSwitch), {
        missing: [],
        problem: CANT_SWITCH,
      });
    }
  });

  test('what the native part says is read safely', () => {
    assert.equal(readBluetoothAccess('granted'), 'granted');
    for (const bad of ['yes', 1, null, undefined, {}]) {
      assert.equal(readBluetoothAccess(bad), 'unknown');
    }
    assert.equal(readBluetoothPower(true), true);
    assert.equal(readBluetoothPower(false), false);
    for (const bad of [1, 'on', null, undefined]) {
      assert.equal(readBluetoothPower(bad), null);
    }
  });
});

type BluetoothNative = Pick<
  LauncherNative,
  | 'bluetoothSwitchable'
  | 'bluetoothAccess'
  | 'askBluetoothAccess'
  | 'bluetoothPower'
  | 'setBluetoothPower'
>;

/** A Mac's Bluetooth, as the native part would switch it. */
function fakeMac(power: boolean | null = true) {
  const mac = {
    power,
    access: 'granted' as BluetoothAccess,
    switchable: true,
    /** Whether switching it fails, as a controller just woken can. */
    refuses: false,
    asked: 0,
    sets: [] as boolean[],
  };
  const native: BluetoothNative = {
    bluetoothSwitchable: () => mac.switchable,
    bluetoothAccess: () => mac.access,
    askBluetoothAccess: () => {
      mac.asked += 1;
      return mac.access === 'unasked';
    },
    bluetoothPower: () => (mac.access === 'granted' ? mac.power : null),
    setBluetoothPower: (on) => {
      mac.sets.push(on);
      if (mac.refuses || mac.access !== 'granted') return false;
      mac.power = on;
      return true;
    },
  };
  return { mac, native };
}

/** A clock whose waits run only when the test says. */
function fakeWaits() {
  const waiting: { run: () => void; ms: number; cancelled: boolean }[] = [];
  return {
    waiting,
    wait: (run: () => void, ms: number) => {
      const one = { run, ms, cancelled: false };
      waiting.push(one);
      return () => {
        one.cancelled = true;
      };
    },
    /** Runs the next wait not cancelled; its delay. */
    next(): number | null {
      for (;;) {
        const one = waiting.shift();
        if (!one) return null;
        if (one.cancelled) continue;
        one.run();
        return one.ms;
      }
    },
  };
}

function feature(
  native: BluetoothNative | null,
  { on = true, hidden = false } = {},
) {
  const settings = { on };
  const waits = fakeWaits();
  const sleep = new BluetoothSleep({
    native: () => native,
    on: () => settings.on,
    wait: waits.wait,
    hidden,
  });
  return { sleep, settings, waits };
}

describe('Bluetooth off during sleep', () => {
  test('off as the Mac sleeps, and on again as it wakes', () => {
    const { mac, native } = fakeMac(true);
    const { sleep } = feature(native);
    sleep.sleeping();
    assert.equal(mac.power, false);
    sleep.woke();
    assert.equal(mac.power, true);
    assert.deepEqual(mac.sets, [false, true]);
  });

  test('never turned on at wake if it was off before sleep', () => {
    const { mac, native } = fakeMac(false);
    const { sleep, waits } = feature(native);
    sleep.sleeping();
    sleep.woke();
    assert.equal(mac.power, false);
    assert.deepEqual(mac.sets, []);
    assert.equal(waits.waiting.length, 0);
  });

  test('remembered across a second sleep before the wake', () => {
    const { mac, native } = fakeMac(true);
    const { sleep } = feature(native);
    sleep.sleeping();
    // It reads off now, because this turned it off; that is not the
    // person's choice, and it still goes back on.
    sleep.sleeping();
    sleep.woke();
    assert.equal(mac.power, true);
    // Turned on by the person between, it is turned off again.
    sleep.sleeping();
    mac.power = true;
    sleep.sleeping();
    assert.equal(mac.power, false);
    sleep.woke();
    assert.equal(mac.power, true);
  });

  test('forgotten once woken: a later wake turns nothing on', () => {
    const { mac, native } = fakeMac(true);
    const { sleep } = feature(native);
    sleep.sleeping();
    sleep.woke();
    mac.power = false;
    sleep.woke();
    assert.equal(mac.power, false);
  });

  test('one the person turned on while it slept is theirs', () => {
    const { mac, native } = fakeMac(true);
    const { sleep } = feature(native);
    sleep.sleeping();
    mac.power = true;
    sleep.woke();
    mac.power = false;
    sleep.woke();
    assert.equal(mac.power, false);
    assert.deepEqual(mac.sets, [false]);
  });

  test('one that couldn’t be turned off is never turned on at wake', () => {
    const { mac, native } = fakeMac(true);
    mac.refuses = true;
    const { sleep } = feature(native);
    sleep.sleeping();
    mac.refuses = false;
    mac.power = false;
    sleep.woke();
    assert.equal(mac.power, false);
  });

  test('tried again a moment after waking, while the controller isn’t back', () => {
    const { mac, native } = fakeMac(true);
    const { sleep, waits } = feature(native);
    sleep.sleeping();
    mac.refuses = true;
    sleep.woke();
    assert.equal(mac.power, false);
    assert.equal(waits.next(), WAKE_RETRIES_MS[0]);
    mac.refuses = false;
    assert.equal(waits.next(), WAKE_RETRIES_MS[1]);
    assert.equal(mac.power, true);
    assert.equal(waits.next(), null);
  });

  test('given up on after the last try, and not tried at the next wake', () => {
    const { mac, native } = fakeMac(true);
    const { sleep, waits } = feature(native);
    sleep.sleeping();
    mac.refuses = true;
    sleep.woke();
    const delays: number[] = [];
    for (let ms = waits.next(); ms !== null; ms = waits.next()) delays.push(ms);
    assert.deepEqual(delays, [...WAKE_RETRIES_MS]);
    mac.refuses = false;
    sleep.woke();
    assert.equal(mac.power, false);
  });

  test('a sleep cancels the tries left from the wake before', () => {
    const { mac, native } = fakeMac(true);
    const { sleep, waits } = feature(native);
    sleep.sleeping();
    mac.refuses = true;
    sleep.woke();
    sleep.sleeping();
    mac.refuses = false;
    // The wait cancelled runs nothing; the sleep left it to be turned on.
    assert.equal(waits.next(), null);
    assert.equal(mac.power, false);
    sleep.woke();
    assert.equal(mac.power, true);
  });

  test('nothing is switched while it is turned off in Settings', () => {
    const { mac, native } = fakeMac(true);
    const { sleep } = feature(native, { on: false });
    sleep.sleeping();
    sleep.woke();
    assert.equal(mac.power, true);
    assert.deepEqual(mac.sets, []);
  });

  test('nothing is switched where macOS doesn’t allow it', () => {
    for (const access of ['denied', 'unasked', 'unknown'] as const) {
      const { mac, native } = fakeMac(true);
      mac.access = access;
      const { sleep } = feature(native);
      sleep.sleeping();
      sleep.woke();
      assert.deepEqual(mac.sets, [], access);
    }
  });

  test('nothing is switched in the tests’ hidden mode', () => {
    const { mac, native } = fakeMac(true);
    const { sleep } = feature(native, { hidden: true });
    sleep.sleeping();
    assert.deepEqual(mac.sets, []);
  });

  test('turned off in Settings while Bluetooth is off from sleep, it goes back on', () => {
    const { mac, native } = fakeMac(true);
    const { sleep, settings } = feature(native);
    sleep.sleeping();
    settings.on = false;
    sleep.turnedOffInSettings();
    assert.equal(mac.power, true);
  });

  test('the core ending puts it back at once, with nothing left waiting', () => {
    const { mac, native } = fakeMac(true);
    const { sleep, waits } = feature(native);
    sleep.sleeping();
    sleep.stop();
    assert.equal(mac.power, true);
    // Refused at the end: not tried again by a core that is gone.
    sleep.sleeping();
    mac.refuses = true;
    sleep.stop();
    assert.equal(waits.waiting.length, 0);
  });

  test('a native part that throws leaves it as it was', () => {
    const { mac, native } = fakeMac(true);
    const { sleep } = feature({
      ...native,
      setBluetoothPower: () => {
        throw new Error('no controller');
      },
    });
    sleep.sleeping();
    sleep.woke();
    assert.equal(mac.power, true);
  });
});

describe('turning it on', () => {
  test('macOS is asked the first time, and only then', () => {
    const { mac, native } = fakeMac(true);
    mac.access = 'unasked';
    const { sleep } = feature(native);
    sleep.turningOn();
    assert.equal(mac.asked, 1);
    assert.deepEqual(sleep.status(), { missing: ['bluetooth'] });
    mac.access = 'granted';
    sleep.turningOn();
    assert.equal(mac.asked, 1);
    assert.deepEqual(sleep.status(), { missing: [] });
  });

  test('refused once refused: shown as missing, not asked again', () => {
    const { mac, native } = fakeMac(true);
    mac.access = 'denied';
    const { sleep } = feature(native);
    sleep.turningOn();
    assert.equal(mac.asked, 0);
    assert.deepEqual(sleep.status(), { missing: ['bluetooth'] });
  });

  test('refused where this Mac can’t switch Bluetooth', () => {
    const missingCall = fakeMac(true);
    missingCall.mac.switchable = false;
    const cantAsk = fakeMac(true);
    cantAsk.mac.access = 'unknown';
    const { setBluetoothPower: _set, ...older } = fakeMac(true).native;
    for (const native of [null, missingCall.native, cantAsk.native, older]) {
      const { sleep } = feature(native);
      assert.throws(() => sleep.turningOn(), { message: CANT_SWITCH });
      assert.deepEqual(sleep.status(), { missing: [], problem: CANT_SWITCH });
    }
    assert.equal(cantAsk.mac.asked, 0);
  });
});

describe('the Bluetooth permission', () => {
  const permissions = (native: BluetoothNative | null) => {
    const opened: string[] = [];
    const rows = new Permissions({
      native: () =>
        native && ({ ...native, automation: () => 'unknown' } as never),
      trusted: () => true,
      askFinder: async () => {},
      openUrl: async (url) => {
        opened.push(url);
      },
    });
    return { rows, opened };
  };

  test('listed as macOS has it, never asking', () => {
    const { mac, native } = fakeMac(true);
    mac.access = 'unasked';
    const { rows } = permissions(native);
    const row = rows.list().find(({ name }) => name === 'bluetooth');
    assert.deepEqual(row, { name: 'bluetooth', state: 'unasked' });
    assert.equal(mac.asked, 0);
    assert.equal(
      permissions(null)
        .rows.list()
        .find(({ name }) => name === 'bluetooth')?.state,
      'unknown',
    );
  });

  test('asked the first time; after that, System Settings is shown', async () => {
    const { mac, native } = fakeMac(true);
    mac.access = 'unasked';
    const { rows, opened } = permissions(native);
    await rows.request('bluetooth');
    assert.equal(mac.asked, 1);
    assert.deepEqual(opened, []);
    mac.access = 'denied';
    await rows.request('bluetooth');
    assert.equal(mac.asked, 1);
    assert.equal(opened.length, 1);
    assert.match(opened[0], /Privacy_Bluetooth$/);
  });
});
