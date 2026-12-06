// SPDX-License-Identifier: GPL-3.0-or-later
// The one gate every usage event passes before it is kept or sent. It
// trusts nothing it is given, the app's and the core's own events included:
// what comes out is built here, from the catalogue's own names and values,
// and anything the catalogue doesn't list is dropped. No Electron, Node or
// React imports, so the app's pages and the unit tests load it.
import {
  EVENTS,
  ITEM_IDS,
  PAGES,
  TRACKED_SETTINGS,
  USER_PROPERTIES,
  type EventSpec,
  type ParamSpec,
  type PropertySpec,
  type TrackedSetting,
  type UsageEventName,
  type UserProperty,
} from './catalogue';

/** An event that passed: its name, and values that are each from a list. */
export type UsageEvent = {
  name: UsageEventName;
  params: Record<string, string>;
};

const events: Readonly<Record<string, EventSpec>> = EVENTS;
const properties: Readonly<Record<string, PropertySpec>> = USER_PROPERTIES;
const settings: Readonly<Record<string, readonly string[]>> = TRACKED_SETTINGS;

/** An object written as `{…}`, and not a list, a date or anything with
 *  behaviour of its own. */
const isPlain = (raw: unknown): raw is Record<string, unknown> => {
  if (typeof raw !== 'object' || raw === null) return false;
  const proto: unknown = Object.getPrototypeOf(raw);
  return proto === Object.prototype || proto === null;
};

/** A value as the catalogue lists it, or null. True and false are sent as
 *  words, as every value is. */
function listedValue(spec: ParamSpec, raw: unknown): string | null {
  const value = typeof raw === 'boolean' ? String(raw) : raw;
  if (typeof value === 'string' && spec.values.includes(value)) return value;
  return spec.otherwise ?? null;
}

/**
 * The event as it may be sent, or null. It is dropped whole if its name
 * isn't in the catalogue, if it carries anything the catalogue doesn't give
 * it, if a value it must have is missing, or if a value isn't on its list:
 * an event with a part missing would be counted wrongly, and one that is
 * wrong in one place isn't trusted in another. A setting's value is the one
 * exception, as the catalogue says: off its list, it becomes `changed`.
 */
export function check(raw: unknown): UsageEvent | null {
  if (!isPlain(raw)) return null;
  const { name, params: given = {}, ...rest } = raw;
  if (Object.keys(rest).length > 0) return null;
  if (typeof name !== 'string' || !Object.hasOwn(events, name)) return null;
  if (!isPlain(given)) return null;

  const spec = events[name].params;
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(spec, key)) return null;
  }

  const params: Record<string, string> = {};
  for (const [key, param] of Object.entries(spec)) {
    if (!Object.hasOwn(given, key) || given[key] === undefined) {
      if (param.optional) continue;
      return null;
    }
    const value = listedValue(param, given[key]);
    if (value === null) return null;
    params[key] = value;
  }

  // What one value may be can depend on another: a screen's name goes with
  // its address, a row's id with its kind, and a setting's value with the
  // setting.
  if (name === 'page_view') {
    if (PAGES.get(params.page_location) !== params.page_title) return null;
  }
  if (name === 'launcher_item_run' && params.item_id !== undefined) {
    if (ITEM_IDS.get(params.item_id) !== params.item_kind) return null;
  }
  if (name === 'setting_changed') {
    const choices = settings[params.setting as TrackedSetting];
    const otherwise = spec.value.otherwise;
    if (otherwise !== undefined && !choices.includes(params.value)) {
      params.value = otherwise;
    }
  }

  return { name: name as UsageEventName, params };
}

/**
 * What may be said of the install, from what the core found out about it.
 * Each is checked on its own, and one that isn't as the catalogue has it is
 * left out: the rest still say something true.
 */
export function checkUserProperties(
  raw: unknown,
): Partial<Record<UserProperty, string>> {
  const kept: Partial<Record<UserProperty, string>> = {};
  if (!isPlain(raw)) return kept;
  for (const [key, spec] of Object.entries(properties)) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    if (typeof value !== 'string') continue;
    const fits =
      'values' in spec ? spec.values.includes(value) : spec.shape.test(value);
    if (fits) kept[key as UserProperty] = value;
  }
  return kept;
}
