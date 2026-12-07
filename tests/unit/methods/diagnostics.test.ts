// SPDX-License-Identifier: GPL-3.0-or-later
// Diagnostics and feedback as methods: only Offlane's own app may have a
// file made or an email opened, never an AI app or a launcher; the scope is
// checked before anything sent is read; and what is sent is checked before
// anything is made.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { addDiagnosticsMethods } from '../../../src/methods/diagnostics';
import type { Feedback } from '../../../shared/diagnostics/feedback';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import {
  grantableScopes,
  type Scope,
  scopes,
} from '../../../shared/core/scopes';

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner: principal.kind === 'app' ? localOwner(1) : ownerKey('c1', '0'),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context({ kind: 'app' });
const grant: Principal = { kind: 'grant', grant: 'grt_1', name: 'An AI App' };

function made() {
  const sent: Feedback[] = [];
  let files = 0;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let hold = false;
  const registry = new Registry({ hidden: [] });
  addDiagnosticsMethods(registry, {
    diagnostics: {
      send: async () => {
        files += 1;
        const name = `file ${files}.zip`;
        if (hold) await held;
        return { name };
      },
      feedback: async (feedback) => {
        sent.push(feedback);
        return { name: feedback.diagnostics ? 'file.zip' : null };
      },
    },
  });
  return {
    registry,
    sent,
    files: () => files,
    holdFiles: () => {
      hold = true;
    },
    release,
  };
}

describe('diagnostics and feedback as methods', () => {
  test('are these two, each needing core.control', async () => {
    const { registry, sent, files } = made();
    assert.deepEqual(registry.names(), ['diagnostics.send', 'feedback.send']);
    const without = context(
      { kind: 'app' },
      new Set(scopes.filter((scope) => scope !== 'core.control')),
    );
    for (const name of registry.names()) {
      const outcome = await registry.call(name, without, { text: 'x' });
      assert.ok('error' in outcome);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
    assert.equal(files(), 0);
    assert.deepEqual(sent, []);
  });

  test('refuse an AI app, even one handed every scope it may hold', async () => {
    const { registry, sent, files } = made();
    for (const ctx of [
      context(grant),
      context(grant, new Set(grantableScopes)),
      context({ kind: 'launcher' } as Principal),
    ]) {
      for (const name of registry.names()) {
        const outcome = await registry.call(name, ctx, { text: 'x' });
        assert.ok('error' in outcome, name);
        assert.equal(outcome.error.code, errorCodes.forbidden, name);
      }
    }
    assert.equal(files(), 0);
    assert.deepEqual(sent, []);
  });

  test('make a file for the app, answering its name alone', async () => {
    const { registry } = made();
    assert.deepEqual(await registry.call('diagnostics.send', app, undefined), {
      result: { name: 'file 1.zip' },
    });
    assert.deepEqual(await registry.call('diagnostics.send', app, {}), {
      result: { name: 'file 2.zip' },
    });
  });

  test('make one file for two presses at once', async () => {
    const { registry, files, holdFiles, release } = made();
    holdFiles();
    const first = registry.call('diagnostics.send', app, undefined);
    const second = registry.call('diagnostics.send', app, undefined);
    release();
    assert.deepEqual(await first, await second);
    assert.equal(files(), 1);
  });

  test('refuse anything sent with a call that takes nothing', async () => {
    const { registry, files } = made();
    const outcome = await registry.call('diagnostics.send', app, { to: 'x' });
    assert.ok('error' in outcome);
    assert.equal(files(), 0);
  });

  test('hand a checked form on, and refuse one that isn’t', async () => {
    const { registry, sent } = made();
    assert.deepEqual(
      await registry.call('feedback.send', app, {
        text: ' Hello ',
        email: 'sam@example.com',
        diagnostics: true,
      }),
      { result: { name: 'file.zip' } },
    );
    assert.deepEqual(sent, [
      { text: 'Hello', email: 'sam@example.com', diagnostics: true },
    ]);
    for (const [raw, says] of [
      [undefined, 'Invalid request.'],
      [{ text: '' }, 'Write a few words first.'],
      [{ text: 'x', email: 'nope' }, 'That email address doesn’t look right.'],
      [{ text: 'x', to: 'other@example.com' }, 'Invalid request.'],
    ] as const) {
      const outcome = await registry.call('feedback.send', app, raw);
      assert.ok('error' in outcome);
      assert.equal(outcome.error.message, says);
    }
    assert.equal(sent.length, 1);
  });
});
