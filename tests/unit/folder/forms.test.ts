// SPDX-License-Identifier: GPL-3.0-or-later
// How one item's form grows without breaking, with made-up second, third
// and fourth forms of a quicklink: a newer Offlane opens an older file, an
// older Offlane opens a newer one, and a newer one then finds everything it
// saved after an older one changed the file.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { type Fields } from '../../../shared/folder/envelope';
import {
  CHAINS,
  chainProblem,
  type FormChain,
  itemToWrite,
  mergeValue,
  readChoice,
  readItem,
  type ReadItem,
  sameValue,
  upgrade,
} from '../../../shared/folder/forms';
import { type Kind, KINDS } from '../../../shared/folder/kinds';

/** Form 1: a name and an address. */
const V1: FormChain = { kind: 'quicklink', current: 1, needs: 1, steps: {} };

/** Form 2 adds an optional colour, which form 1 can pass by. */
const V2: FormChain = {
  kind: 'quicklink',
  current: 2,
  needs: 1,
  steps: { 1: () => ({ colour: 'grey' }) },
};

/** Form 3 adds tags, worked out from the name where there were none. */
const V3: FormChain = {
  kind: 'quicklink',
  current: 3,
  needs: 1,
  steps: {
    ...V2.steps,
    2: (value) => ({
      tags: typeof value.name === 'string' ? [value.name.toLowerCase()] : [],
    }),
  },
};

/** Form 4 adds a field that an older Offlane would be misled by passing
 *  over, so it needs 4. */
const V4: FormChain = {
  kind: 'quicklink',
  current: 4,
  needs: 4,
  steps: { ...V3.steps, 3: () => ({ template: false }) },
};

const COLOURS = ['grey', 'red', 'blue'] as const;
const ID = { kind: 'quicklink' as const, id: 'github' };
const T1 = 1_700_000_000_000;
const T2 = T1 + 60_000;

/** What each version's owner of quicklinks makes of a value, checking it
 *  field by field: what it doesn't know is left out, and a choice it doesn't
 *  know is shown as its default. */
function understood(value: Fields, chain: FormChain): Fields {
  const out: Fields = {
    name: typeof value.name === 'string' ? value.name : '',
    address: typeof value.address === 'string' ? value.address : '',
  };
  if (chain.current >= 2) {
    out.colour = readChoice(value.colour, COLOURS, 'grey');
  }
  if (chain.current >= 3) {
    out.tags = Array.isArray(value.tags) ? value.tags : [];
  }
  return out;
}

/** A file as written and read back, through JSON as on the disk. */
const disk = (fields: Fields | null): unknown =>
  JSON.parse(JSON.stringify(fields));

function read(raw: unknown, chain: FormChain): ReadItem {
  const result = readItem(raw, ID, chain);
  assert.equal(result.status, 'ok');
  if (result.status !== 'ok') throw new Error('not read');
  return result.item;
}

/** The file an Offlane writes after changing what it read. */
function change(
  raw: unknown,
  chain: FormChain,
  edit: (value: Fields) => Fields,
  changed = T2,
): unknown {
  const item = read(raw, chain);
  const was = understood(item.value, chain);
  return disk(
    itemToWrite(
      { item, understood: was },
      { ...ID, value: edit({ ...was }), changed },
      chain,
    ),
  );
}

const form1 = disk(
  itemToWrite(
    null,
    {
      ...ID,
      value: { name: 'GitHub', address: 'https://github.com' },
      changed: T1,
    },
    V1,
  ),
);

describe('a chain of forms', () => {
  test('each made-up chain is whole', () => {
    for (const chain of [V1, V2, V3, V4])
      assert.equal(chainProblem(chain), null);
  });

  test('every kind has a whole chain of its own', () => {
    for (const kind of Object.keys(KINDS) as Kind[]) {
      const chain = CHAINS[kind];
      assert.ok(chain, kind);
      assert.equal(chain.kind, kind);
      assert.equal(chainProblem(chain), null, kind);
    }
    assert.deepEqual(Object.keys(CHAINS).sort(), Object.keys(KINDS).sort());
  });

  test('a chain with a gap, or needing more than it is, is not', () => {
    assert.equal(
      chainProblem({ ...V3, steps: { 2: V3.steps[2]! } }),
      'No step from form 1',
    );
    assert.ok(chainProblem({ ...V3, needs: 4 }));
    assert.ok(chainProblem({ ...V3, current: 0 }));
    assert.ok(chainProblem({ ...V3, needs: 0 }));
  });

  test('a step can only add', () => {
    const lose: FormChain = { ...V2, steps: { 1: () => ({}) } };
    assert.deepEqual(upgrade({ name: 'A' }, 1, lose), { name: 'A' });
  });

  test('a step cannot change a field that is already there', () => {
    // Were it to, the field would be written back as it was on the disk,
    // under the newer form's number, and read later as meaning the other.
    const change: FormChain = {
      ...V2,
      steps: { 1: () => ({ address: { kind: 'template' }, colour: 'red' }) },
    };
    assert.deepEqual(upgrade({ address: 'https://a' }, 1, change), {
      address: 'https://a',
      colour: 'red',
    });
    const item = read(form1, change);
    const after = disk(
      itemToWrite(
        { item, understood: item.value },
        { ...ID, value: { ...item.value, name: 'Hub' }, changed: T2 },
        change,
      ),
    ) as Fields;
    assert.equal(after.format, 2);
    const again = read(after, change).value;
    assert.equal(again.name, 'Hub');
    assert.equal(again.address, 'https://github.com');
  });

  test('a value at a later form is given back as it was', () => {
    const value = { name: 'A', later: 1 };
    assert.equal(upgrade(value, 5, V3), value);
  });
});

describe('a newer Offlane opens an older file', () => {
  test('it is brought up to date as it is read, and not written', () => {
    const item = read(form1, V3);
    assert.equal(item.envelope.format, 1);
    assert.deepEqual(item.value, {
      name: 'GitHub',
      address: 'https://github.com',
      colour: 'grey',
      tags: ['github'],
    });
  });

  test('written when it changes, in the newer form, changing only that', () => {
    const after = change(form1, V3, (value) => ({ ...value, colour: 'red' }));
    assert.deepEqual(after, {
      kind: 'quicklink',
      id: 'github',
      format: 3,
      needs: 1,
      changed: T2,
      // The defaults the steps added stay out, as their absence means the
      // same; only the colour changed.
      value: { name: 'GitHub', address: 'https://github.com', colour: 'red' },
    });
  });

  test('a file whose content did not change is written as it was', () => {
    const same = change(form1, V3, (value) => value, T1) as Fields;
    assert.deepEqual(same.value, (form1 as Fields).value);
    assert.equal(
      JSON.stringify(same.value),
      JSON.stringify((form1 as Fields).value),
    );
  });

  test('a step that cannot make sense of a file leaves it as damaged', () => {
    const throws: FormChain = {
      ...V2,
      steps: {
        1: () => {
          throw new Error('not a quicklink');
        },
      },
    };
    assert.deepEqual(readItem(form1, ID, throws), { status: 'bad' });
  });
});

describe('an older Offlane opens a newer file', () => {
  const form3 = disk(
    itemToWrite(
      null,
      {
        ...ID,
        value: {
          name: 'GitHub',
          address: 'https://github.com',
          colour: 'blue',
          tags: ['code'],
        },
        changed: T1,
      },
      V3,
    ),
  );

  test('what it knows works', () => {
    const item = read(form3, V1);
    assert.deepEqual(understood(item.value, V1), {
      name: 'GitHub',
      address: 'https://github.com',
    });
  });

  test('changing it keeps every field of the newer form', () => {
    const after = change(form3, V1, (value) => ({ ...value, name: 'Hub' }));
    assert.deepEqual(after, {
      kind: 'quicklink',
      id: 'github',
      format: 3,
      needs: 1,
      changed: T2,
      value: {
        name: 'Hub',
        address: 'https://github.com',
        colour: 'blue',
        tags: ['code'],
      },
    });
  });

  test('a choice it does not know is shown as the default and kept', () => {
    const teal = disk({
      ...(form3 as Fields),
      value: { ...((form3 as Fields).value as Fields), colour: 'teal' },
    });
    const item = read(teal, V2);
    assert.equal(understood(item.value, V2).colour, 'grey');
    const after = change(teal, V2, (value) => ({ ...value, name: 'Hub' }));
    assert.equal(((after as Fields).value as Fields).colour, 'teal');
    // Chosen again by the person, it is what they chose.
    const chosen = change(teal, V2, (value) => ({ ...value, colour: 'red' }));
    assert.equal(((chosen as Fields).value as Fields).colour, 'red');
  });

  test('keys beside the envelope are kept', () => {
    const extra = disk({ ...(form3 as Fields), sync: { rev: 3 } });
    const after = change(extra, V1, (value) => ({ ...value, name: 'Hub' }));
    assert.deepEqual((after as Fields).sync, { rev: 3 });
  });

  test('a form it may not use is left whole and never written', () => {
    const form4 = disk({
      ...(form3 as Fields),
      format: 4,
      needs: 4,
      value: { name: 'GitHub', address: { kind: 'template' } },
    });
    assert.deepEqual(readItem(form4, ID, V3), { status: 'newer', needs: 4 });
    // Nor can an item read as one form be written as a form it can't use.
    const item = read(form3, V3);
    const pretend: ReadItem = {
      ...item,
      envelope: { ...item.envelope, format: 4, needs: 4 },
    };
    assert.equal(
      itemToWrite(
        { item: pretend, understood: item.value },
        { ...ID, value: item.value, changed: T2 },
        V3,
      ),
      null,
    );
  });

  test('an item is never written into another item’s file', () => {
    const item = read(form3, V3);
    assert.equal(
      itemToWrite(
        { item, understood: item.value },
        { kind: 'quicklink', id: 'gitlab', value: item.value, changed: T2 },
        V3,
      ),
      null,
    );
    assert.deepEqual(readItem(form3, { kind: 'scheme', id: 'github' }, V3), {
      status: 'bad',
    });
  });
});

describe('a newer Offlane uses a file an older one changed meanwhile', () => {
  test('nothing the newer one saved is lost, and the older change is in', () => {
    // The newer one saves a colour and tags.
    const newer = change(form1, V3, (value) => ({
      ...value,
      colour: 'blue',
      tags: ['work'],
    }));
    // An older one, knowing only form 1, renames it.
    const older = change(newer, V1, (value) => ({ ...value, name: 'Hub' }));
    // The newer one reads it again.
    const item = read(older, V3);
    assert.equal(item.envelope.format, 3);
    assert.deepEqual(understood(item.value, V3), {
      name: 'Hub',
      address: 'https://github.com',
      colour: 'blue',
      tags: ['work'],
    });
  });

  test('an older one clearing a field it knows clears it', () => {
    const newer = change(form1, V3, (value) => ({ ...value, colour: 'blue' }));
    const older = change(newer, V1, (value) => {
      const { address, ...rest } = value;
      void address;
      return rest;
    });
    const value = read(older, V3).value;
    assert.equal(value.address, undefined);
    assert.equal(value.colour, 'blue');
  });
});

describe('merging a changed value', () => {
  test('objects are merged field by field, keeping what is not known', () => {
    const onDisk = { place: { x: 1, later: 'kept' }, name: 'A' };
    const was = { place: { x: 1 }, name: 'A' };
    const next = { place: { x: 2 }, name: 'A' };
    assert.deepEqual(mergeValue(onDisk, was, next), {
      place: { x: 2, later: 'kept' },
      name: 'A',
    });
  });

  test('a field that is not known is kept even if the new value names it', () => {
    assert.deepEqual(mergeValue({ later: 1 }, {}, { later: 2 }), { later: 1 });
  });

  test('a key named like an object property is kept as a field', () => {
    const onDisk = JSON.parse('{"name":"A","__proto__":{"polluted":true}}');
    const merged = mergeValue(onDisk, { name: 'A' }, { name: 'B' });
    assert.equal(merged.name, 'B');
    assert.ok(Object.hasOwn(merged, '__proto__'));
    assert.equal((merged as { polluted?: unknown }).polluted, undefined);
    assert.equal(
      JSON.stringify(merged),
      '{"name":"B","__proto__":{"polluted":true}}',
    );
  });

  test('values are compared as their JSON would be', () => {
    assert.ok(
      sameValue({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 }),
    );
    assert.ok(!sameValue({ a: 1 }, { a: 1, b: 2 }));
    assert.ok(!sameValue([1], { 0: 1 }));
    assert.ok(!sameValue([1, 2], [1]));
    assert.ok(!sameValue(null, {}));
  });

  test('a choice is one of the options, or the default', () => {
    assert.equal(readChoice('red', COLOURS, 'grey'), 'red');
    assert.equal(readChoice('teal', COLOURS, 'grey'), 'grey');
    assert.equal(readChoice(3, COLOURS, 'grey'), 'grey');
    assert.equal(readChoice('__proto__', COLOURS, 'grey'), 'grey');
  });
});
