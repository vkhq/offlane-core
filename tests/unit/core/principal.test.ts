import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  clientRule,
  clientRules,
  mayHold,
  type Principal,
  scopesFor,
} from '../../../shared/core/principal';
import {
  grantDefaultScopes,
  grantableScopes,
  isScope,
  type Scope,
  scopes,
} from '../../../shared/core/scopes';

const grant: Principal = { kind: 'grant', grant: 'g1', name: 'An AI App' };

/** What no grant may ever hold, however it was made. */
const neverGranted: Scope[] = [
  'jobs.all',
  'files.tokens',
  'history',
  'settings',
  'toolkits',
  'storage',
  'pdf.docs',
  'signatures',
  'grants.manage',
  'core.control',
  'launcher',
  'usage',
  'account',
  'shortcuts',
];

test('the scope list is fixed, with no wildcards', () => {
  assert.equal(scopes.length, 19);
  assert.equal(new Set(scopes).size, scopes.length);
  for (const scope of scopes) assert.match(scope, /^[a-z]+(\.[a-z]+)?$/);
  for (const odd of ['*', 'launcher.*', '', 'LAUNCHER', null, 1, 'toString']) {
    assert.equal(isScope(odd), false);
  }
});

test('a grant can never hold first-party scopes, whatever it lists', () => {
  const held = scopesFor(grant, [...scopes]);
  for (const scope of neverGranted) {
    assert.equal(held.has(scope), false, scope);
    assert.equal(mayHold(grant, scope), false, scope);
  }
  assert.deepEqual([...held].sort(), [...grantableScopes].sort());
});

test('a grant gets only what it lists, and unknown names are dropped', () => {
  assert.deepEqual(
    [...scopesFor(grant, ['catalog.read', 'launcher', 'everything', 7, null])],
    ['catalog.read'],
  );
  assert.equal(scopesFor(grant).size, 0);
  assert.equal(scopesFor(grant, ['downloads', 'downloads']).size, 1);
});

test('a new grant’s defaults leave downloads off and are all grantable', () => {
  assert.equal(grantDefaultScopes.includes('downloads'), false);
  for (const scope of grantDefaultScopes) {
    assert.ok(grantableScopes.includes(scope));
  }
  for (const scope of grantableScopes) {
    assert.equal(neverGranted.includes(scope), false);
  }
});

test('the app holds everything but naming files by path and Shortcuts’ actions', () => {
  const app = scopesFor({ kind: 'app' }, ['nothing']);
  assert.equal(app.has('files.granted'), false);
  assert.equal(mayHold({ kind: 'app' }, 'files.granted'), false);
  assert.equal(app.has('shortcuts'), false);
  assert.equal(mayHold({ kind: 'app' }, 'shortcuts'), false);
  assert.equal(app.size, scopes.length - 2);
  assert.ok(app.has('launcher'));
  assert.ok(app.has('grants.manage'));
});

test('a launcher principal holds the launcher and the catalogue alone', () => {
  const launcher: Principal = { kind: 'launcher' };
  assert.deepEqual([...scopesFor(launcher, [...scopes])].sort(), [
    'catalog.read',
    'launcher',
  ]);
  for (const scope of scopes) {
    assert.equal(
      mayHold(launcher, scope),
      scope === 'launcher' || scope === 'catalog.read',
      scope,
    );
  }
});

test('unknown client kinds are refused', () => {
  for (const kind of ['browser', '', null, 'App', 'Launcher', '__proto__']) {
    assert.equal(clientRule(kind), null, String(kind));
  }
});

test('the launcher must prove it is Offlane’s launcher, and becomes only the launcher', () => {
  assert.deepEqual(clientRule('launcher'), {
    principal: 'launcher',
    peer: 'launcher',
    key: false,
    accepted: true,
  });
  // No other kind may become the launcher, and the launcher's program may
  // become nothing else.
  for (const [kind, rule] of Object.entries(clientRules)) {
    if (kind === 'launcher') continue;
    assert.notEqual(rule.principal, 'launcher', kind);
    assert.notEqual(rule.peer, 'launcher', kind);
  }
});

test('each client kind must prove the right program, and grants a key', () => {
  assert.deepEqual(clientRule('app'), {
    principal: 'app',
    peer: 'offlane',
    key: false,
    accepted: true,
  });
  for (const kind of ['mcp', 'cli'] as const) {
    const rule = clientRule(kind);
    assert.equal(rule?.principal, 'grant');
    assert.equal(rule?.peer, 'bridge');
    assert.equal(rule?.key, true);
  }
  // Only Offlane's own binary may become the app.
  for (const [kind, rule] of Object.entries(clientRules)) {
    if (rule.principal === 'app') assert.equal(rule.peer, 'offlane', kind);
    if (rule.peer === 'bridge') assert.equal(rule.principal, 'grant', kind);
  }
});

test('Shortcuts’ extension holds its own actions and the catalogue alone', () => {
  const shortcuts: Principal = { kind: 'shortcuts' };
  assert.deepEqual([...scopesFor(shortcuts, [...scopes])].sort(), [
    'catalog.read',
    'shortcuts',
  ]);
  for (const scope of scopes) {
    assert.equal(
      mayHold(shortcuts, scope),
      scope === 'shortcuts' || scope === 'catalog.read',
      scope,
    );
  }
  // None of the person's data: not the launcher's, nor History, nor files.
  for (const scope of [
    'launcher',
    'history',
    'files.tokens',
    'files.granted',
    'settings',
    'tools.run',
    'jobs.all',
  ] as const) {
    assert.equal(mayHold(shortcuts, scope), false, scope);
  }
  // A launcher holds none of Shortcuts', either.
  assert.equal(mayHold({ kind: 'launcher' }, 'shortcuts'), false);
});

test('Shortcuts’ extension must prove it is that extension, and becomes only it', () => {
  assert.deepEqual(clientRule('shortcuts'), {
    principal: 'shortcuts',
    peer: 'shortcuts',
    key: false,
    accepted: true,
  });
  for (const [kind, rule] of Object.entries(clientRules)) {
    if (kind === 'shortcuts') continue;
    assert.notEqual(rule.principal, 'shortcuts', kind);
    assert.notEqual(rule.peer, 'shortcuts', kind);
  }
});
