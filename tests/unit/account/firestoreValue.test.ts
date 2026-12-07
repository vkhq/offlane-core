// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  FirestoreValueError,
  fromFirestoreFields,
  fromFirestoreValue,
  MAX_DEPTH,
  toFirestoreFields,
  toFirestoreValue,
} from '../../../src/account/firestoreValue';

describe('plain values to Firestore’s typed form', () => {
  test('each kind of value gets its own type', () => {
    assert.deepEqual(toFirestoreValue(null), { nullValue: null });
    assert.deepEqual(toFirestoreValue(true), { booleanValue: true });
    assert.deepEqual(toFirestoreValue('free'), { stringValue: 'free' });
    assert.deepEqual(toFirestoreValue(''), { stringValue: '' });
    // Whole numbers go as text, as Firestore's integers are 64-bit.
    assert.deepEqual(toFirestoreValue(42), { integerValue: '42' });
    assert.deepEqual(toFirestoreValue(-7), { integerValue: '-7' });
    assert.deepEqual(toFirestoreValue(1.5), { doubleValue: 1.5 });
    assert.deepEqual(toFirestoreValue(2 ** 60), { doubleValue: 2 ** 60 });
    assert.deepEqual(toFirestoreValue(NaN), { doubleValue: 'NaN' });
    assert.deepEqual(toFirestoreValue(-Infinity), { doubleValue: '-Infinity' });
    assert.deepEqual(toFirestoreValue(new Date('2026-12-07T10:00:00.000Z')), {
      timestampValue: '2026-12-07T10:00:00.000Z',
    });
    assert.deepEqual(toFirestoreValue(['a', 1]), {
      arrayValue: { values: [{ stringValue: 'a' }, { integerValue: '1' }] },
    });
    assert.deepEqual(toFirestoreValue({ os: 'macOS', n: { ok: false } }), {
      mapValue: {
        fields: {
          os: { stringValue: 'macOS' },
          n: { mapValue: { fields: { ok: { booleanValue: false } } } },
        },
      },
    });
  });

  test('a document’s fields are typed one by one', () => {
    assert.deepEqual(toFirestoreFields({ arch: 'arm64', count: 3 }), {
      arch: { stringValue: 'arm64' },
      count: { integerValue: '3' },
    });
    assert.deepEqual(toFirestoreFields({}), {});
  });

  test('what Firestore can’t keep is refused, never dropped', () => {
    for (const bad of [
      undefined,
      () => 1,
      Symbol('s'),
      10n,
      new Map(),
      new Date(NaN),
      [['nested']],
      { a: undefined },
    ])
      assert.throws(() => toFirestoreValue(bad), FirestoreValueError);
    assert.throws(
      () => toFirestoreFields([] as unknown as Record<string, unknown>),
      FirestoreValueError,
    );
  });

  test('a value nested without end is refused', () => {
    let deep: unknown = 'end';
    for (let i = 0; i < MAX_DEPTH + 2; i += 1) deep = { deep };
    assert.throws(() => toFirestoreValue(deep), FirestoreValueError);
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    assert.throws(() => toFirestoreValue(loop), FirestoreValueError);
  });
});

describe('Firestore’s typed form to plain values', () => {
  test('each type comes back as its plain value', () => {
    assert.equal(fromFirestoreValue({ nullValue: null }), null);
    assert.equal(fromFirestoreValue({ booleanValue: false }), false);
    assert.equal(fromFirestoreValue({ stringValue: 'free' }), 'free');
    assert.equal(fromFirestoreValue({ integerValue: '42' }), 42);
    assert.equal(fromFirestoreValue({ integerValue: '-7' }), -7);
    assert.equal(fromFirestoreValue({ doubleValue: 1.5 }), 1.5);
    assert.equal(fromFirestoreValue({ doubleValue: 'Infinity' }), Infinity);
    assert.ok(Number.isNaN(fromFirestoreValue({ doubleValue: 'NaN' })));
    assert.deepEqual(
      fromFirestoreValue({ timestampValue: '2026-12-07T10:00:00.123456Z' }),
      new Date('2026-12-07T10:00:00.123Z'),
    );
    assert.equal(
      fromFirestoreValue({ referenceValue: 'projects/p/databases/d/x/y' }),
      'projects/p/databases/d/x/y',
    );
    assert.deepEqual(
      fromFirestoreValue({ bytesValue: 'AQID' }),
      new Uint8Array([1, 2, 3]),
    );
    assert.deepEqual(fromFirestoreValue({ geoPointValue: { latitude: 1 } }), {
      latitude: 1,
      longitude: 0,
    });
    assert.deepEqual(
      fromFirestoreValue({
        arrayValue: { values: [{ stringValue: 'a' }, { integerValue: '1' }] },
      }),
      ['a', 1],
    );
    // Empty lists and maps are sent without their contents.
    assert.deepEqual(fromFirestoreValue({ arrayValue: {} }), []);
    assert.deepEqual(fromFirestoreValue({ mapValue: {} }), {});
  });

  test('what was written reads back the same', () => {
    const fields = {
      email: 'person@example.com',
      name: null,
      plan: 'free',
      features: ['a', 'b'],
      seen: new Date('2026-12-07T10:00:00.000Z'),
      nested: { count: 2, ratio: 0.5, on: true, list: [] },
    };
    assert.deepEqual(fromFirestoreFields(toFirestoreFields(fields)), fields);
  });

  test('an answer that isn’t in the typed form is refused', () => {
    for (const bad of [
      null,
      'text',
      7,
      [],
      {},
      { stringValue: 'a', integerValue: '1' },
      { stringValue: 7 },
      { booleanValue: 'true' },
      { integerValue: '1e3' },
      { integerValue: '12345678901234567890123' },
      { doubleValue: 'lots' },
      { timestampValue: 'yesterday' },
      { bytesValue: '<script>' },
      { arrayValue: { values: 'a' } },
      { mapValue: { fields: [] } },
      { mapValue: 'a' },
      { colourValue: 'red' },
      { arrayValue: { values: [{ colourValue: 'red' }] } },
    ])
      assert.throws(
        () => fromFirestoreValue(bad),
        FirestoreValueError,
        JSON.stringify(bad),
      );
    assert.throws(() => fromFirestoreFields('fields'), FirestoreValueError);
    assert.throws(() => fromFirestoreFields(null), FirestoreValueError);
  });

  test('an answer nested without end is refused', () => {
    let deep: unknown = { stringValue: 'end' };
    for (let i = 0; i < MAX_DEPTH + 2; i += 1)
      deep = { mapValue: { fields: { deep } } };
    assert.throws(() => fromFirestoreValue(deep), FirestoreValueError);
  });

  test('a field named __proto__ stays a field', () => {
    const read = fromFirestoreFields(
      JSON.parse(
        '{"__proto__":{"mapValue":{"fields":{"x":{"stringValue":"y"}}}}}',
      ),
    );
    assert.equal(Object.getPrototypeOf(read), Object.prototype);
    assert.equal(({} as { x?: string }).x, undefined);
    assert.deepEqual(Object.keys(read), ['__proto__']);
  });

  test('an error never quotes the value it refused', () => {
    const secret = 'do-not-repeat-this-value';
    for (const bad of [{ stringValue: 7, [secret]: 1 }, { [secret]: secret }])
      assert.throws(
        () => fromFirestoreValue(bad),
        (error: Error) => !error.message.includes(secret),
      );
  });
});
