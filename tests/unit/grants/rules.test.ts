// SPDX-License-Identifier: GPL-3.0-or-later
// What a grant may be made with, read as untrusted: names that could be a
// path or hide text, scopes no grant may hold, tools that aren't Offlane's,
// folders that aren't plainly one folder, dates that have passed and
// fields nobody asked for are all refused.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  GrantError,
  grantActive,
  grantFolder,
  grantName,
  grantScopes,
  grantView,
  isKeyShaped,
  keyHint,
  parseGrantChange,
  parseGrantDraft,
  type Grant,
} from '../../../shared/core/grants';
import {
  grantableScopes,
  grantDefaultScopes,
  scopes,
} from '../../../shared/core/scopes';

const now = 1_800_000_000_000;
const checks = { now, knownTool: (id: string) => id !== 'not-a-tool' };

const refused = (run: () => unknown) =>
  assert.throws(run, (error) => error instanceof GrantError);

describe('a grant’s name', () => {
  test('is trimmed and its spaces made single', () => {
    assert.equal(grantName('  Claude \n Desktop '), 'Claude Desktop');
    assert.equal(grantName('Claude\u2028Code'), 'Claude Code');
  });

  test('refuses what could be a path, hidden or unreadable', () => {
    for (const name of [
      '',
      '   ',
      'a'.repeat(65),
      '../Library',
      'a/b',
      'a:b',
      'a\\b',
      '.hidden',
      'tab\u0000nul',
      'right\u202eto left',
      'zero\u200bwidth',
      42,
      null,
      ['Claude'],
    ]) {
      refused(() => grantName(name));
    }
  });
});

describe('a grant’s scopes', () => {
  test('may be any a grant may hold, kept in order', () => {
    assert.deepEqual(
      grantScopes([...grantableScopes].reverse()),
      grantableScopes,
    );
  });

  test('never one a grant may not hold', () => {
    const never = scopes.filter((scope) => !grantableScopes.includes(scope));
    assert.ok(never.includes('launcher'));
    assert.ok(never.includes('grants.manage'));
    for (const scope of never) {
      refused(() => grantScopes(['catalog.read', scope]));
    }
    for (const odd of ['*', 'jobs.*', 'toString', '__proto__', 1, null]) {
      refused(() => grantScopes([odd]));
    }
    refused(() => grantScopes('catalog.read'));
  });
});

describe('a grant’s folders', () => {
  test('are full paths, without a trailing slash', () => {
    assert.equal(grantFolder('/Users/a/Movies/'), '/Users/a/Movies');
  });

  test('refuse anything that isn’t plainly one folder', () => {
    for (const folder of [
      '/',
      '//',
      'Movies',
      '~/Movies',
      '/Users/a/../b',
      '/Users/./a',
      '/Users//a',
      '/Users/a\nb',
      '/Users/a\u0000',
      '/Users/a\u202e',
      `/${'a'.repeat(1024)}`,
      '/cafe\u0301',
      42,
    ]) {
      refused(() => grantFolder(folder));
    }
  });
});

describe('a new grant', () => {
  test('starts at the defaults: no tools, no folders, no downloads', () => {
    assert.deepEqual(parseGrantDraft({ name: 'Claude' }, checks), {
      name: 'Claude',
      scopes: [...grantDefaultScopes],
      tools: [],
      folders: [],
      outputs: 'subfolder',
      expiresAt: null,
    });
    assert.ok(!grantDefaultScopes.includes('downloads'));
  });

  test('takes what the person chose', () => {
    const draft = parseGrantDraft(
      {
        name: 'Claude',
        scopes: ['catalog.read', 'downloads'],
        tools: ['trim-video', 'compress-pdf', 'trim-video'],
        folders: ['/Users/a/Movies', '/Users/a/Movies/'],
        outputs: 'beside',
        expiresAt: now + 1,
      },
      checks,
    );
    assert.deepEqual(draft.scopes, ['catalog.read', 'downloads']);
    assert.deepEqual(draft.tools, ['compress-pdf', 'trim-video']);
    assert.deepEqual(draft.folders, ['/Users/a/Movies']);
    assert.equal(draft.outputs, 'beside');
    assert.equal(draft.expiresAt, now + 1);
  });

  test('refuses what wasn’t asked for, and anything malformed', () => {
    for (const raw of [
      null,
      [],
      'Claude',
      { name: 'Claude', keyHash: 'a'.repeat(64) },
      { name: 'Claude', revokedAt: null },
      { name: 'Claude', id: 'grt_0000000000000000' },
      { name: 'Claude', tools: ['not-a-tool'] },
      { name: 'Claude', tools: ['Trim Video'] },
      { name: 'Claude', tools: 'trim-video' },
      { name: 'Claude', tools: Array.from({ length: 201 }, (_, i) => `t${i}`) },
      {
        name: 'Claude',
        folders: Array.from({ length: 33 }, (_, i) => `/f${i}`),
      },
      { name: 'Claude', outputs: 'anywhere' },
      { name: 'Claude', expiresAt: now },
      { name: 'Claude', expiresAt: now - 1 },
      { name: 'Claude', expiresAt: 1.5 },
      { name: 'Claude', expiresAt: '2030-01-01' },
      { name: 'Claude', scopes: ['launcher'] },
      JSON.parse('{"name":"Claude","__proto__":{"scopes":["launcher"]}}'),
      new (class {
        name = 'Claude';
      })(),
    ]) {
      refused(() => parseGrantDraft(raw, checks));
    }
  });

  test('a change names only what it changes', () => {
    assert.deepEqual(parseGrantChange({ tools: ['trim-video'] }, checks), {
      tools: ['trim-video'],
    });
    assert.deepEqual(parseGrantChange({ expiresAt: null }, checks), {
      expiresAt: null,
    });
    refused(() => parseGrantChange({ keyHash: 'x' }, checks));
    refused(() => parseGrantChange({ scopes: ['history'] }, checks));
  });
});

test('a key is our prefix and 43 URL-safe characters', () => {
  const key = `olk_${'A'.repeat(43)}`;
  assert.ok(isKeyShaped(key));
  assert.equal(keyHint(key), 'AAAA');
  for (const odd of [
    `olk_${'A'.repeat(42)}`,
    `olk_${'A'.repeat(44)}`,
    `olk_${'A'.repeat(42)}=`,
    `OLK_${'A'.repeat(43)}`,
    `olk_${'A'.repeat(42)}\n`,
    '',
    null,
    42,
  ]) {
    assert.equal(isKeyShaped(odd), false);
  }
});

test('a grant holds until revoked or past its end', () => {
  assert.ok(grantActive({ revokedAt: null, expiresAt: null }, now));
  assert.ok(grantActive({ revokedAt: null, expiresAt: now + 1 }, now));
  assert.ok(!grantActive({ revokedAt: null, expiresAt: now }, now));
  assert.ok(!grantActive({ revokedAt: now - 1, expiresAt: null }, now));
});

test('what a client sees of a grant has no hash, and is a copy', () => {
  const grant: Grant = {
    id: 'grt_0123456789abcdef',
    name: 'Claude',
    createdAt: now,
    lastUsedAt: null,
    keyHash: 'f'.repeat(64),
    keyHint: 'AAAA',
    scopes: ['catalog.read'],
    tools: [],
    folders: [],
    outputs: 'subfolder',
    expiresAt: null,
    revokedAt: null,
  };
  const view = grantView(grant);
  assert.ok(!('keyHash' in view));
  view.scopes.push('downloads');
  assert.deepEqual(grant.scopes, ['catalog.read']);
});
