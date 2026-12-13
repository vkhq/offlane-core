// SPDX-License-Identifier: GPL-3.0-or-later
// Intel Apps: which chips a program is built for, read from the start of
// its file as lipo reads it, and the apps that run only through Rosetta.
// The files are made here, byte by byte; nothing is run.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { ViewPatch } from '../../../shared/launcher/views';
import { appChips, archsOf } from '../../../shared/system/intelApps';
import { CARDS } from '../../../src/launcher/system/cards';
import { intelAppsFeature } from '../../../src/launcher/system/intelApps';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import { ReadList } from '../../../src/launcher/system/readList';
import { Views } from '../../../src/launcher/views';

const X86_64 = 0x01000007;
const ARM64 = 0x0100000c;

/** A one-chip program's start, as macOS writes it: little-endian. */
function thin(cputype: number): Uint8Array {
  const bytes = new Uint8Array(32);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0xfeedfacf, true);
  view.setInt32(4, cputype, true);
  return bytes;
}

/** A universal program's start: big-endian, a part for each chip. */
function universal(cputypes: number[], magic = 0xcafebabe): Uint8Array {
  const size = magic === 0xcafebabe ? 20 : 32;
  const bytes = new Uint8Array(8 + cputypes.length * size);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, magic, false);
  view.setUint32(4, cputypes.length, false);
  for (const [at, type] of cputypes.entries()) {
    view.setInt32(8 + at * size, type, false);
  }
  return bytes;
}

describe('a program’s chips', () => {
  test('read from its start', () => {
    assert.deepEqual(archsOf(thin(ARM64)), ['arm64']);
    assert.deepEqual(archsOf(thin(X86_64)), ['x86_64']);
    assert.deepEqual(archsOf(thin(7)), ['i386']);
    assert.deepEqual(archsOf(universal([X86_64, ARM64])), ['x86_64', 'arm64']);
    assert.deepEqual(archsOf(universal([X86_64, ARM64], 0xcafebabf)), [
      'x86_64',
      'arm64',
    ]);
    assert.deepEqual(archsOf(universal([18])), ['ppc']);
  });

  test('anything else is no program', () => {
    assert.equal(
      archsOf(new TextEncoder().encode('#!/bin/sh\necho hi\n')),
      null,
    );
    assert.equal(archsOf(new Uint8Array(3)), null);
    // A Java class starts the same way, with a large number after it.
    const java = new Uint8Array(64);
    new DataView(java.buffer).setUint32(0, 0xcafebabe, false);
    new DataView(java.buffer).setUint32(4, 0x00000034, false);
    assert.equal(archsOf(java), null);
  });

  test('what the chips mean', () => {
    assert.equal(appChips(['x86_64', 'arm64']), 'native');
    assert.equal(appChips(['x86_64']), 'intel');
    assert.equal(appChips(['i386']), 'old');
    assert.equal(appChips(['ppc']), 'old');
  });
});

function setup(appleSilicon = true) {
  const patches: ViewPatch[] = [];
  const list = new ReadList({
    views: new Views((patch) => patches.push(patch)),
    byHand: 'No',
  });
  const headers: Record<string, Uint8Array> = {
    '/Applications/Old.app/Contents/MacOS/Old': thin(X86_64),
    '/Applications/New.app/Contents/MacOS/New': universal([X86_64, ARM64]),
    '/Applications/Ancient.app/Contents/MacOS/Ancient': thin(7),
    '/System/Applications/Mail.app/Contents/MacOS/Mail': thin(X86_64),
  };
  const read: string[] = [];
  const feature = intelAppsFeature({
    apps: () => [
      { name: 'Old', path: '/Applications/Old.app' },
      { name: 'New', path: '/Applications/New.app' },
      { name: 'Ancient', path: '/Applications/Ancient.app' },
      { name: 'Broken', path: '/Applications/Broken.app' },
      { name: 'Mail', path: '/System/Applications/Mail.app' },
    ],
    program: async (app) => {
      if (app.includes('Broken')) throw new Error('no Info.plist');
      const name = app.split('/').at(-1)?.replace('.app', '');
      return `${app}/Contents/MacOS/${name}`;
    },
    header: async (file) => {
      read.push(file);
      const header = headers[file];
      if (!header) throw new Error('missing');
      return header;
    },
    appleSilicon: () => appleSilicon,
    reveal: () => ({ kind: 'done', hide: true }),
    open: async () => ({ kind: 'done', hide: true }),
    list,
  });
  return { feature, list, patches, read };
}

describe('the list', () => {
  test('Intel-only apps, and those that won’t open; macOS’s own aren’t read', async () => {
    const { feature, list, patches, read } = setup();
    const match = readPhrase(CARDS, 'rosetta');
    assert.equal(match?.card, 'intel-apps');
    const [row] = feature.rows(match);
    assert.equal(row.command, 'lipo -archs');
    assert.equal(read.length, 0);
    await feature.run({ action: 'run' } as PhraseRun, match, row);
    await list.settled();
    assert.ok(!read.some((file) => file.startsWith('/System/')));
    const patch = patches[0];
    assert.ok(patch.op === 'set-items');
    assert.deepEqual(
      patch.payload.map(({ title, items }) => [
        title,
        items.map((one) => one.title),
      ]),
      [
        ['Intel Only', ['Old']],
        ['Won’t Open', ['Ancient']],
      ],
    );
  });

  test('on an Intel Mac, nothing is read', async () => {
    const { feature, list, patches, read } = setup(false);
    const match = readPhrase(CARDS, 'intel apps');
    assert.ok(match);
    await feature.run(
      { action: 'run' } as PhraseRun,
      match,
      feature.rows(match)[0],
    );
    await list.settled();
    assert.deepEqual(read, []);
    const patch = patches[0];
    assert.ok(patch.op === 'set-items');
    assert.equal(
      patch.payload[0].items[0].title,
      'This Mac has an Intel chip, so every app runs as it is',
    );
  });
});
