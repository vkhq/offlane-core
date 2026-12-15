// SPDX-License-Identifier: GPL-3.0-or-later
// Where each item's file goes, and what each file says about itself, read
// as untrusted: a file in another's place, cut short, changed, or written
// for a later Offlane is never taken for what it isn't.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  envelopeFields,
  lockedHeader,
  MAX_DEPTH,
  MAX_ITEM_BYTES,
  MAX_LOCKED_HEADER,
  readEnvelope,
  readEnvelopeText,
  readLockedHeader,
} from '../../../shared/folder/envelope';
import {
  isItemId,
  itemAt,
  itemPath,
  type Kind,
  KINDS,
} from '../../../shared/folder/kinds';

const ID = '3fa85f6457174562b3fc2c963f66afa6';

describe('where each item goes', () => {
  test('one file per item, split by id where a kind can be large', () => {
    assert.equal(itemPath('snippet', ID), `snippets/3f/${ID}.locked`);
    assert.equal(itemPath('pad', ID), `pad/3f/${ID}.locked`);
    assert.equal(itemPath('padPicture', ID), `pad-pictures/3f/${ID}.locked`);
    assert.equal(itemPath('recipe', ID), `recipes/${ID}.locked`);
    assert.equal(itemPath('quicklink', 'github'), 'quicklinks/github.json');
    assert.equal(itemPath('scheme', 'a'), 'schemes/a.json');
    assert.equal(itemPath('snippet', 'a'), 'snippets/a0/a.locked');
    assert.equal(
      itemPath('history', '2026-12-13'),
      'history/2026/2026-12-13.locked',
    );
  });

  test('every kind has a folder of its own, and private ones are locked', () => {
    const folders = Object.values(KINDS).map((kind) => kind.folder);
    assert.equal(new Set(folders).size, folders.length);
    for (const kind of [
      'snippet',
      'recipe',
      'rule',
      'pad',
      'padPicture',
      'signature',
      'history',
    ] as const) {
      assert.equal(KINDS[kind].locked, true, kind);
    }
  });

  test('an id that could leave its folder or clash is refused', () => {
    for (const id of [
      '',
      '.',
      '..',
      '../x',
      'a/b',
      'a\\b',
      'ABC',
      '-a',
      'a b',
      'a\0',
      'x'.repeat(65),
      7,
      null,
    ]) {
      assert.equal(isItemId('snippet', id), false, String(id));
      if (typeof id === 'string') assert.equal(itemPath('snippet', id), null);
    }
    for (const day of ['2026-13-01', '2026-00-10', '2026-01-32', '26-01-01']) {
      assert.equal(itemPath('history', day), null, day);
    }
    assert.equal(itemPath('history', ID), null);
  });

  test('a path names an item only where the item would be put', () => {
    for (const kind of Object.keys(KINDS) as Kind[]) {
      const id = kind === 'history' ? '2027-01-31' : ID;
      const at = itemPath(kind, id);
      assert.ok(at);
      assert.deepEqual(itemAt(at), { kind, id });
    }
    for (const other of [
      `snippets/${ID}.locked`,
      `snippets/aa/${ID}.locked`,
      `snippets/3f/${ID}.json`,
      `quicklinks/github.locked`,
      'quicklinks/.json',
      'quicklinks/github',
      'scripts/hello.sh',
      'later-kind/x.json',
      'history/2025/2026-12-13.locked',
      '',
    ]) {
      assert.equal(itemAt(other), null, other);
    }
  });
});

const envelope = (over: Record<string, unknown> = {}) => ({
  kind: 'quicklink',
  id: 'github',
  format: 1,
  needs: 1,
  changed: 1_700_000_000_000,
  value: { name: 'GitHub' },
  ...over,
});

const where = { kind: 'quicklink' as const, id: 'github' };

describe('an item file', () => {
  test('is read with what a later Offlane added beside it kept', () => {
    const read = readEnvelope(envelope({ later: [1, 2] }), where, 1);
    assert.equal(read.status, 'ok');
    if (read.status !== 'ok') return;
    assert.deepEqual(read.envelope.value, { name: 'GitHub' });
    assert.deepEqual(read.extra, { later: [1, 2] });
    assert.deepEqual(
      envelopeFields(read.envelope, read.extra),
      envelope({ later: [1, 2] }),
    );
  });

  test('in another item’s place is refused', () => {
    assert.deepEqual(readEnvelope(envelope({ id: 'gitlab' }), where, 1), {
      status: 'bad',
    });
    assert.deepEqual(readEnvelope(envelope({ kind: 'scheme' }), where, 1), {
      status: 'bad',
    });
  });

  test('that is not sound is refused, and never read as empty', () => {
    for (const bad of [
      null,
      [],
      'x',
      envelope({ format: 0 }),
      envelope({ format: 1.5 }),
      envelope({ needs: 2, format: 1 }),
      envelope({ changed: -1 }),
      envelope({ changed: '2026' }),
      envelope({ value: [] }),
      envelope({ value: null }),
      envelope({ kind: 'later-kind' }),
    ]) {
      assert.deepEqual(readEnvelope(bad, where, 1), { status: 'bad' });
    }
  });

  test('cut short, or too big, is refused', () => {
    const text = JSON.stringify(envelope());
    assert.equal(readEnvelopeText(text, where, 1).status, 'ok');
    for (let cut = 0; cut < text.length; cut += 7) {
      assert.deepEqual(readEnvelopeText(text.slice(0, cut), where, 1), {
        status: 'bad',
      });
    }
    const big = JSON.stringify(
      envelope({ value: { name: 'x'.repeat(MAX_ITEM_BYTES) } }),
    );
    assert.deepEqual(readEnvelopeText(big, where, 1), { status: 'bad' });
  });

  test('nested deeper than it could be written again is refused', () => {
    const nest = (depth: number) =>
      JSON.stringify(envelope()).replace(
        '"value":{',
        `"later":${'['.repeat(depth)}${']'.repeat(depth)},"value":{`,
      );
    assert.equal(readEnvelopeText(nest(MAX_DEPTH - 2), where, 1).status, 'ok');
    for (const depth of [MAX_DEPTH, 500_000]) {
      assert.deepEqual(readEnvelopeText(nest(depth), where, 1), {
        status: 'bad',
      });
    }
    const deepValue = JSON.parse(
      `{"name":"A","later":${'['.repeat(500_000)}${']'.repeat(500_000)}}`,
    );
    assert.deepEqual(readEnvelope(envelope({ value: deepValue }), where, 1), {
      status: 'bad',
    });
  });

  test('written for a later Offlane is told apart from a damaged one', () => {
    // A later form that this Offlane may still use is read.
    assert.equal(
      readEnvelope(envelope({ format: 3, needs: 1 }), where, 1).status,
      'ok',
    );
    // One that needs a later form is not, whatever else it holds.
    assert.deepEqual(
      readEnvelope(
        envelope({ format: 4, needs: 4, value: 'a later shape' }),
        where,
        1,
      ),
      { status: 'newer', needs: 4 },
    );
  });
});

describe('a locked file’s start', () => {
  const header = {
    kind: 'snippet' as const,
    id: ID,
    format: 2,
    needs: 1,
    seal: 1,
  };
  const at = { kind: 'snippet' as const, id: ID };
  const sealed = new Uint8Array([9, 8, 7, 6, 5]);
  const file = (start: Uint8Array, rest = sealed) => {
    const bytes = new Uint8Array(start.length + rest.length);
    bytes.set(start);
    bytes.set(rest, start.length);
    return bytes;
  };

  test('says what it is without the password', () => {
    const start = lockedHeader(header);
    const read = readLockedHeader(file(start), at, 2);
    assert.equal(read.status, 'ok');
    if (read.status !== 'ok') return;
    assert.deepEqual(read.header, header);
    assert.deepEqual([...read.start], [...start]);
    assert.deepEqual([...read.sealed], [...sealed]);
  });

  test('in another item’s place is refused', () => {
    const start = lockedHeader({ ...header, id: 'a'.repeat(32) });
    assert.deepEqual(readLockedHeader(file(start), at, 2), { status: 'bad' });
    const other = lockedHeader({ ...header, kind: 'pad' });
    assert.deepEqual(readLockedHeader(file(other), at, 2), { status: 'bad' });
  });

  test('cut short, or changed at its start, is refused', () => {
    const whole = file(lockedHeader(header));
    const start = lockedHeader(header).length;
    for (let cut = 0; cut <= start; cut += 1) {
      assert.deepEqual(
        readLockedHeader(whole.subarray(0, cut), at, 2),
        { status: 'bad' },
        `cut at ${cut}`,
      );
    }
    const changed = whole.slice();
    changed[0] ^= 1;
    assert.deepEqual(readLockedHeader(changed, at, 2), { status: 'bad' });
    const long = new TextEncoder().encode(
      `OFFLANE LOCKED\n${' '.repeat(MAX_LOCKED_HEADER)}{}\n`,
    );
    assert.deepEqual(readLockedHeader(file(long), at, 2), { status: 'bad' });
    const notText = file(
      new Uint8Array([
        ...new TextEncoder().encode('OFFLANE LOCKED\n'),
        0xff,
        0x0a,
      ]),
    );
    assert.deepEqual(readLockedHeader(notText, at, 2), { status: 'bad' });
  });

  test('written for a later Offlane, or sealed another way, is left', () => {
    const later = lockedHeader({ ...header, format: 5, needs: 5 });
    assert.deepEqual(readLockedHeader(file(later), at, 2), {
      status: 'newer',
      needs: 5,
    });
    const seal = lockedHeader({ ...header, seal: 2 });
    assert.equal(readLockedHeader(file(seal), at, 2).status, 'newer');
  });
});
