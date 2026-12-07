// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { isDark, placeOf, sunNow } from '../../shared/launcher/sun';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Sunrise and sunset by an almanac, for the city each time zone is named
 *  after, as clocks at Greenwich read: the longest day, the shortest, and
 *  one where day and night are as long. */
const ALMANAC: [zone: string, rise: string, set: string][] = [
  ['Europe/London', '2026-06-21T03:43Z', '2026-06-21T20:21Z'],
  ['Europe/London', '2026-12-21T08:03Z', '2026-12-21T15:52Z'],
  ['Europe/London', '2027-03-20T06:04Z', '2027-03-20T18:12Z'],
  ['America/New_York', '2026-06-21T09:25Z', '2026-06-22T00:30Z'],
  ['America/New_York', '2026-12-21T12:16Z', '2026-12-21T21:31Z'],
  ['America/New_York', '2027-03-20T10:59Z', '2027-03-20T23:07Z'],
  ['Asia/Tokyo', '2026-06-21T19:26Z', '2026-06-22T10:00Z'],
  ['Asia/Tokyo', '2026-12-21T21:47Z', '2026-12-22T07:31Z'],
  ['Asia/Tokyo', '2027-03-20T20:44Z', '2027-03-21T08:52Z'],
  ['Australia/Sydney', '2026-06-21T21:00Z', '2026-06-22T06:53Z'],
  ['Australia/Sydney', '2026-12-21T18:41Z', '2026-12-22T09:05Z'],
  ['Australia/Sydney', '2027-03-20T19:58Z', '2027-03-21T08:07Z'],
  ['Asia/Kolkata', '2026-06-21T23:23Z', '2026-06-22T12:53Z'],
  ['Asia/Kolkata', '2026-12-21T00:41Z', '2026-12-21T11:26Z'],
  ['Asia/Kolkata', '2027-03-20T00:11Z', '2027-03-20T12:17Z'],
];

/** The sums are good to a minute or two, and the almanac drops seconds. */
const NEAR = 3 * MINUTE;

describe('sunrise and sunset', () => {
  test('five cities, at midsummer, midwinter and the equinox', () => {
    for (const [zone, rise, set] of ALMANAC) {
      const place = placeOf(zone);
      assert.ok(place, zone);
      const [sunrise, sunset] = [Date.parse(rise), Date.parse(set)];
      const said = `${zone} ${rise}`;
      // An hour before sunrise it is dark, and sunrise is what comes next.
      const before = sunNow(sunrise - HOUR, place);
      assert.equal(before.dark, true, said);
      assert.ok(Math.abs((before.next ?? 0) - sunrise) <= NEAR, said);
      // In the day it is light, and sunset comes next.
      const day = sunNow(sunrise + HOUR, place);
      assert.equal(day.dark, false, said);
      assert.ok(Math.abs((day.next ?? 0) - sunset) <= NEAR, said);
      // After sunset it is dark again, until the morning.
      const night = sunNow(sunset + HOUR, place);
      assert.equal(night.dark, true, said);
      assert.ok((night.next ?? 0) > sunset + 6 * HOUR, said);
      // The sun's height says the same.
      assert.equal(isDark(sunrise - HOUR, place), true, said);
      assert.equal(isDark(sunrise + HOUR, place), false, said);
      assert.equal(isDark(sunset + HOUR, place), true, said);
    }
  });

  test('asked at the very moment of a change, it has changed', () => {
    for (const zone of ['Europe/London', 'Australia/Sydney', 'Asia/Tokyo']) {
      const place = placeOf(zone);
      assert.ok(place);
      let at = Date.parse('2026-12-07T00:00Z');
      let { dark } = sunNow(at, place);
      // Ten changes on, each is the other of the one before, and later.
      for (let n = 0; n < 10; n += 1) {
        const { next } = sunNow(at, place);
        assert.ok(next !== null && next > at, zone);
        const then = sunNow(next, place);
        assert.equal(then.dark, !dark, zone);
        assert.ok(then.next !== null && then.next > next, zone);
        ({ dark } = then);
        at = next;
      }
    }
  });

  test('where the sun stays down, or up, there is no next change', () => {
    const north = placeOf('Arctic/Longyearbyen');
    assert.ok(north);
    assert.deepEqual(sunNow(Date.parse('2026-12-21T12:00Z'), north), {
      dark: true,
      next: null,
    });
    assert.deepEqual(sunNow(Date.parse('2026-06-21T00:00Z'), north), {
      dark: false,
      next: null,
    });
    // As the long night ends, the first sunrise is found.
    const spring = sunNow(Date.parse('2027-02-14T00:00Z'), north);
    assert.equal(spring.dark, true);
    assert.ok(spring.next !== null);
  });
});

describe('where a time zone is', () => {
  test('its city, by its name now and by an older one', () => {
    assert.deepEqual(placeOf('Europe/London'), { lat: 51.5, lon: -0.1 });
    assert.deepEqual(placeOf('Asia/Calcutta'), placeOf('Asia/Kolkata'));
    assert.deepEqual(placeOf('America/Buenos_Aires'), {
      lat: -34.6,
      lon: -58.5,
    });
  });

  test('one that names no place is nowhere', () => {
    for (const zone of ['UTC', 'Etc/GMT+5', 'GMT', '', 'Europe/Nowhere']) {
      assert.equal(placeOf(zone), null, zone);
    }
    assert.equal(placeOf('constructor'), null);
  });

  test('every zone this machine knows, that is a place, is found', () => {
    const missing = Intl.supportedValuesOf('timeZone').filter(
      (zone) =>
        zone.includes('/') && !zone.startsWith('Etc/') && !placeOf(zone),
    );
    assert.deepEqual(missing, []);
  });
});
