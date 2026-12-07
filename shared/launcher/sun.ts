// SPDX-License-Identifier: GPL-3.0-or-later
// When the sun rises and sets, for dark mode that follows it. The Mac says
// which time zone it is in, and a time zone is named after a city, so that
// city stands for where the Mac is: near enough for this, and nothing is
// asked of Location Services. The sums are the usual ones for the sun's
// place in the sky, good to a minute or two. No imports but the table, so
// the unit tests and any page can load it.
import { ZONE_PLACES } from './zonePlaces';

/** Somewhere on Earth, in degrees: north and east are positive. */
export interface Place {
  lat: number;
  lon: number;
}

const MINUTE = 60_000;
const DAY = 86_400_000;
const RAD = Math.PI / 180;

/** How far below level the sun's middle is as its top edge shows, with the
 *  air bending its light: the zenith angle of sunrise and of sunset. */
const RISE_ZENITH = 90.833;

let places: Map<string, Place> | null = null;

/** Where a time zone's city is; null for one that names no place ("UTC"). */
export function placeOf(timeZone: string): Place | null {
  if (!places) {
    places = new Map();
    for (const entry of ZONE_PLACES.trim().split(/\s+/)) {
      const [name, lat, lon] = entry.split(',');
      places.set(name, { lat: Number(lat), lon: Number(lon) });
    }
  }
  return places.get(timeZone) ?? null;
}

/** The sun at a moment: how far north of the equator it stands (radians),
 *  and how many minutes a sundial is ahead of a clock. */
function sunAt(at: number): { declination: number; ahead: number } {
  // Centuries since noon on 1 January 2000.
  const t = (at / DAY + 2440587.5 - 2451545) / 36525;
  const meanLongitude = (280.46646 + t * (36000.76983 + t * 0.0003032)) % 360;
  const anomaly = (357.52911 + t * (35999.05029 - 0.0001537 * t)) * RAD;
  const eccentricity = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);
  const centre =
    Math.sin(anomaly) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
    Math.sin(2 * anomaly) * (0.019993 - 0.000101 * t) +
    Math.sin(3 * anomaly) * 0.000289;
  const node = (125.04 - 1934.136 * t) * RAD;
  const longitude =
    (meanLongitude + centre - 0.00569 - 0.00478 * Math.sin(node)) * RAD;
  const tilt =
    (23 +
      (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60 +
      0.00256 * Math.cos(node)) *
    RAD;
  const declination = Math.asin(Math.sin(tilt) * Math.sin(longitude));
  const y = Math.tan(tilt / 2) ** 2;
  const mean = meanLongitude * RAD;
  const ahead =
    (4 *
      (y * Math.sin(2 * mean) -
        2 * eccentricity * Math.sin(anomaly) +
        4 * eccentricity * y * Math.sin(anomaly) * Math.cos(2 * mean) -
        0.5 * y * y * Math.sin(4 * mean) -
        1.25 * eccentricity * eccentricity * Math.sin(2 * anomaly))) /
    RAD;
  return { declination, ahead };
}

/** Whether the sun is down at a moment, somewhere. */
export function isDark(at: number, { lat, lon }: Place): boolean {
  const { declination, ahead } = sunAt(at);
  const minutes = (((at % DAY) / MINUTE + ahead + 4 * lon) % 1440) + 1440;
  const hourAngle = ((minutes % 1440) / 4 - 180) * RAD;
  const cosZenith =
    Math.sin(lat * RAD) * Math.sin(declination) +
    Math.cos(lat * RAD) * Math.cos(declination) * Math.cos(hourAngle);
  return cosZenith < Math.cos(RISE_ZENITH * RAD);
}

/**
 * Sunrise and sunset for the day whose noon by the sun is nearest `noon`;
 * null where the sun stays up or down all that day, as near the poles.
 */
function riseAndSet(
  noon: number,
  { lat, lon }: Place,
): { rise: number; set: number } | null {
  const half = (at: number): number | null => {
    const { declination } = sunAt(at);
    const cos =
      Math.cos(RISE_ZENITH * RAD) /
        (Math.cos(lat * RAD) * Math.cos(declination)) -
      Math.tan(lat * RAD) * Math.tan(declination);
    return cos < -1 || cos > 1 ? null : Math.acos(cos) / RAD;
  };
  /** The moment the sun is highest, by the sun's place at `at`. */
  const highest = (at: number) => {
    const day = Math.floor((noon + lon * 4 * MINUTE) / DAY) * DAY;
    return day + (720 - 4 * lon - sunAt(at).ahead) * MINUTE;
  };
  const top = highest(highest(noon));
  // Each worked out again with the sun where it will be by then.
  const edge = (sign: 1 | -1): number | null => {
    let at = top;
    for (let pass = 0; pass < 2; pass += 1) {
      const angle = half(at);
      if (angle === null) return null;
      at = highest(at) + sign * angle * 4 * MINUTE;
    }
    return Math.round(at);
  };
  const rise = edge(-1);
  const set = edge(1);
  return rise === null || set === null ? null : { rise, set };
}

/** How many days on the next sunrise or sunset is looked for. */
const LOOK_AHEAD_DAYS = 3;

/**
 * Whether it is dark now, and when that next changes: the next sunrise or
 * sunset. With `next` null there is none in the days to come (the sun
 * stays up or down), so it is to be asked again in a day.
 */
export function sunNow(
  now: number,
  place: Place,
): { dark: boolean; next: number | null } {
  // Noon by the sun, yesterday, as a clock at Greenwich has it.
  const start =
    Math.floor(now / DAY) * DAY - DAY + (720 - place.lon * 4) * MINUTE;
  const changes: { at: number; dark: boolean }[] = [];
  for (let day = 0; day <= LOOK_AHEAD_DAYS + 1; day += 1) {
    const times = riseAndSet(start + day * DAY, place);
    if (times) {
      changes.push(
        { at: times.rise, dark: false },
        { at: times.set, dark: true },
      );
    }
  }
  changes.sort((a, b) => a.at - b.at);
  const next = changes.find(({ at }) => at > now);
  const last = changes.findLast(({ at }) => at <= now);
  // By the change before, where there is one: asked at the very moment of
  // a sunset, the sun's height alone could still say it is light.
  const dark = last?.dark ?? (next ? !next.dark : isDark(now, place));
  return { dark, next: next?.at ?? null };
}
