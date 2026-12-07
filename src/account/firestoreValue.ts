// SPDX-License-Identifier: GPL-3.0-or-later
// Firestore's REST API wraps every value in an object that names its type
// (`{ stringValue: 'a' }`, `{ integerValue: '3' }`). These turn plain values
// into that form and back, so the rest of the account code reads and writes
// ordinary objects.
//
// What comes back from the server is treated as untrusted: a value of a
// kind that isn't known, or nested deeper than Firestore allows, is refused
// with an error that says so and quotes nothing of the value.

/** A value in Firestore's typed JSON. */
export type FirestoreValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number | string }
  | { timestampValue: string }
  | { stringValue: string }
  | { bytesValue: string }
  | { referenceValue: string }
  | { geoPointValue: { latitude?: number; longitude?: number } }
  | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields?: FirestoreFields } };

/** A document's fields, or a map's, in Firestore's typed JSON. */
export type FirestoreFields = Record<string, FirestoreValue>;

/** Firestore nests maps and arrays this deep at most, so nothing deeper is
 *  walked: an answer made to be endless can't use up the stack. */
export const MAX_DEPTH = 20;

/** A value that can't be written to Firestore, or one read from it that
 *  isn't in its typed form. The message names the trouble, never the value. */
export class FirestoreValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FirestoreValueError';
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** The typed form of a plain value. Whole numbers that are safe become
 *  integers, other numbers doubles, a `Date` a timestamp. A value Firestore
 *  has no form for (`undefined`, a function, an array inside an array) is
 *  refused rather than dropped, so a field is never lost without notice. */
export function toFirestoreValue(value: unknown, depth = 0): FirestoreValue {
  if (depth > MAX_DEPTH)
    throw new FirestoreValueError('The value is nested too deeply.');
  if (value === null) return { nullValue: null };
  switch (typeof value) {
    case 'boolean':
      return { booleanValue: value };
    case 'string':
      return { stringValue: value };
    case 'number':
      if (Number.isSafeInteger(value) && !Object.is(value, -0))
        return { integerValue: String(value) };
      // The JSON form has no number for these three, so they go as text.
      if (Number.isNaN(value)) return { doubleValue: 'NaN' };
      if (value === Infinity) return { doubleValue: 'Infinity' };
      if (value === -Infinity) return { doubleValue: '-Infinity' };
      return { doubleValue: value };
    case 'object':
      break;
    default:
      throw new FirestoreValueError('The value has a type that is not kept.');
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime()))
      throw new FirestoreValueError('The date is not a real date.');
    return { timestampValue: value.toISOString() };
  }
  if (Array.isArray(value)) {
    return {
      arrayValue: {
        values: value.map((item: unknown) => {
          if (Array.isArray(item))
            throw new FirestoreValueError(
              'A list cannot hold another list directly.',
            );
          return toFirestoreValue(item, depth + 1);
        }),
      },
    };
  }
  if (isPlainObject(value))
    return { mapValue: { fields: toFirestoreFields(value, depth + 1) } };
  throw new FirestoreValueError('The value has a type that is not kept.');
}

/** The typed form of an object's own fields. */
export function toFirestoreFields(
  fields: Record<string, unknown>,
  depth = 0,
): FirestoreFields {
  if (!isPlainObject(fields))
    throw new FirestoreValueError('The fields are not a plain object.');
  // fromEntries defines each key as the object's own, so a field named
  // `__proto__` stays a field.
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      toFirestoreValue(value, depth),
    ]),
  );
}

const DOUBLE_WORDS: Record<string, number> = {
  NaN: NaN,
  Infinity: Infinity,
  '-Infinity': -Infinity,
};

/** The plain value of a typed one. A timestamp comes back as a `Date`,
 *  bytes as a `Uint8Array`, a reference as its path's text. An integer too
 *  large for a number loses its last digits, as any JSON number would. */
export function fromFirestoreValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH)
    throw new FirestoreValueError('The value is nested too deeply.');
  if (!isPlainObject(value))
    throw new FirestoreValueError('The value is not in its typed form.');
  const kinds = Object.keys(value);
  if (kinds.length !== 1)
    throw new FirestoreValueError('The value is not in its typed form.');
  const kind = kinds[0];
  const inner = value[kind];
  switch (kind) {
    case 'nullValue':
      return null;
    case 'booleanValue':
      if (typeof inner === 'boolean') return inner;
      break;
    case 'stringValue':
    case 'referenceValue':
      if (typeof inner === 'string') return inner;
      break;
    case 'integerValue':
      // The server sends integers as text, as they can pass what a JSON
      // number holds.
      if (typeof inner === 'string' && /^-?\d{1,19}$/.test(inner))
        return Number(inner);
      if (typeof inner === 'number' && Number.isInteger(inner)) return inner;
      break;
    case 'doubleValue':
      if (typeof inner === 'number') return inner;
      if (typeof inner === 'string' && Object.hasOwn(DOUBLE_WORDS, inner))
        return DOUBLE_WORDS[inner];
      break;
    case 'timestampValue':
      if (typeof inner === 'string') {
        const date = new Date(inner);
        if (!Number.isNaN(date.getTime())) return date;
      }
      break;
    case 'bytesValue':
      if (typeof inner === 'string' && /^[A-Za-z0-9+/_-]*={0,2}$/.test(inner))
        return new Uint8Array(Buffer.from(inner, 'base64'));
      break;
    case 'geoPointValue':
      if (isPlainObject(inner)) {
        // A coordinate of zero is left out of the JSON form.
        const { latitude = 0, longitude = 0 } = inner;
        if (typeof latitude === 'number' && typeof longitude === 'number')
          return { latitude, longitude };
      }
      break;
    case 'arrayValue':
      if (isPlainObject(inner)) {
        // An empty list is sent with no `values` at all.
        const values = inner.values ?? [];
        if (Array.isArray(values))
          return values.map((item: unknown) =>
            fromFirestoreValue(item, depth + 1),
          );
      }
      break;
    case 'mapValue':
      if (isPlainObject(inner))
        return fromFirestoreFields(inner.fields ?? {}, depth + 1);
      break;
    default:
      throw new FirestoreValueError('The value is of a kind that is unknown.');
  }
  throw new FirestoreValueError('The value does not match its type.');
}

/** The plain object of a document's typed fields. */
export function fromFirestoreFields(
  fields: unknown,
  depth = 0,
): Record<string, unknown> {
  if (!isPlainObject(fields))
    throw new FirestoreValueError('The fields are not in their typed form.');
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      fromFirestoreValue(value, depth),
    ]),
  );
}
