// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  checkMeta,
  type SessionPage,
  sessionMethods,
} from '../../../src/methods/sessions';
import {
  SESSION_PAGE_BYTES,
  SessionStore,
} from '../../../src/storage/sessions';
import { FRAME_LIMITS, FrameKind } from '../../../shared/core/wire';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';
import type {
  FilePreview,
  SavedFile,
  SessionRecord,
  SessionSummary,
} from '../../../shared/types';

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'session-methods-')));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner:
    principal.kind === 'app' ? localOwner(1) : ownerKey('c1', principal.kind),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context({ kind: 'app' });
const grantPrincipal: Principal = {
  kind: 'grant',
  grant: 'g1',
  name: 'An AI App',
};
// Handed every scope by mistake: the registry must still refuse what a
// grant may never hold.
const grant = context(grantPrincipal, new Set(scopes));
const launcher = context({ kind: 'launcher' }, new Set(scopes));

function made(previewFile?: (file: string) => Promise<FilePreview>) {
  const sessions = new SessionStore(path.join(dir, `${++n}.db`));
  let changes = 0;
  const methods = new Registry({ hidden: [dir] });
  for (const method of sessionMethods({
    sessions,
    previewFile:
      previewFile ?? (async () => ({ thumbnail: null, duration: 3 })),
    changed: () => {
      changes += 1;
    },
  })) {
    methods.add(method);
  }
  after(() => sessions.close());
  return { methods, sessions, changes: () => changes };
}

const session = (id = randomUUID()) => ({
  id,
  toolId: 'convert-video',
  title: 'A title',
  summary: 'A summary',
  meta: { duration: 4, jobs: { [randomUUID()]: 'done' } },
  state: '{}',
});

const value = <T = unknown>(
  outcome: { result: unknown } | { error: unknown },
): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};

const codeOf = (outcome: object) =>
  'error' in outcome ? (outcome.error as { code: number }).code : null;

describe('History as methods', () => {
  test('the app saves, lists, opens, removes and clears sessions', async () => {
    const { methods, changes } = made();
    const first = session();
    const saved = value<SessionSummary>(
      await methods.call('sessions.save', app, first),
    );
    assert.equal(saved.id, first.id);
    assert.equal(changes(), 1);
    await methods.call('sessions.save', app, session());
    assert.equal(
      value<SessionSummary[]>(
        await methods.call('sessions.list', app, undefined),
      ).length,
      2,
    );
    const opened = value<SessionRecord | null>(
      await methods.call('sessions.get', app, { id: first.id }),
    );
    assert.equal(opened?.title, 'A title');
    value(await methods.call('sessions.remove', app, { id: first.id }));
    assert.equal(
      value(await methods.call('sessions.get', app, { id: first.id })),
      null,
    );
    value(await methods.call('sessions.clear', app, {}));
    assert.deepEqual(value(await methods.call('sessions.list', app, {})), []);
    assert.equal(changes(), 4);
  });

  test('History comes in pages, each small enough to send', async () => {
    const { methods } = made();
    // A picture as large as a session may keep, on every session: the
    // whole list is many times what one answer can carry.
    const thumbnail = `data:image/jpeg;base64,${'A'.repeat(500 * 1024)}`;
    const ids: string[] = [];
    for (let at = 0; at < 12; at += 1) {
      const saved = session();
      ids.unshift(saved.id);
      value(
        await methods.call('sessions.save', app, {
          ...saved,
          meta: { thumbnail },
        }),
      );
    }
    const seen: string[] = [];
    let after: string | null = null;
    let pages = 0;
    do {
      const page: SessionPage = value<SessionPage>(
        await methods.call('sessions.page', app, after ? { after } : {}),
      );
      pages += 1;
      assert.ok(page.sessions.length > 0);
      assert.ok(
        Buffer.byteLength(JSON.stringify(page)) <
          FRAME_LIMITS[FrameKind.json] - 64 * 1024,
      );
      seen.push(...page.sessions.map((each) => each.id));
      after = page.next;
    } while (after);
    // Every session once, newest first, one to a page as each is too
    // large to share one.
    assert.deepEqual(seen, ids);
    assert.equal(pages, 12);
  });

  test('small sessions share a page, up to its size or row limit', async () => {
    const { methods, sessions } = made();
    for (let at = 0; at < 150; at += 1)
      sessions.save({ ...session(), meta: {} });
    const first = value<SessionPage>(
      await methods.call('sessions.page', app, undefined),
    );
    assert.equal(first.sessions.length, 100);
    assert.ok(first.next);
    const second = value<SessionPage>(
      await methods.call('sessions.page', app, { after: first.next }),
    );
    assert.equal(second.sessions.length, 50);
    assert.equal(second.next, null);
    const all = new Set(
      [...first.sessions, ...second.sessions].map((each) => each.id),
    );
    assert.equal(all.size, 150);
    // The same order as the whole list.
    assert.deepEqual(
      [...first.sessions, ...second.sessions].map((each) => each.id),
      sessions.list().map((each) => each.id),
    );
    assert.ok(SESSION_PAGE_BYTES < FRAME_LIMITS[FrameKind.json] / 2);
  });

  test('an empty History is one empty page', async () => {
    const { methods } = made();
    assert.deepEqual(value(await methods.call('sessions.page', app, {})), {
      sessions: [],
      next: null,
    });
  });

  test('a page refuses a cursor it never gave', async () => {
    const { methods } = made();
    for (const params of [
      { after: 'x' },
      { after: '1.2.3' },
      { after: 12 },
      { after: '1'.repeat(20) + '.1' },
      { after: '1.1', more: true },
      'everything',
    ]) {
      assert.equal(
        codeOf(await methods.call('sessions.page', app, params)),
        errorCodes.badParams,
        JSON.stringify(params),
      );
    }
  });

  test('a title and summary are cut to what History shows', async () => {
    const { methods } = made();
    const saved = value<SessionSummary>(
      await methods.call('sessions.save', app, {
        ...session(),
        title: 't'.repeat(2000),
        summary: 's'.repeat(2000),
      }),
    );
    assert.equal(saved.title.length, 500);
    assert.equal(saved.summary.length, 500);
  });

  test('an AI app can never read or change History', async () => {
    const { methods, sessions, changes } = made();
    const kept = session();
    sessions.save({ ...kept, meta: {} });
    for (const caller of [grant, launcher]) {
      for (const [name, params] of [
        ['sessions.list', undefined],
        ['sessions.page', undefined],
        ['sessions.get', { id: kept.id }],
        ['sessions.save', session()],
        ['sessions.remove', { id: kept.id }],
        ['sessions.clear', undefined],
      ] as const) {
        const outcome = await methods.call(name, caller, params);
        assert.equal(codeOf(outcome), errorCodes.forbidden, name);
      }
    }
    assert.equal(sessions.list().length, 1);
    assert.equal(changes(), 0);
  });

  test('an AI app can neither add a file nor see one by its token', async () => {
    const { methods, sessions } = made();
    const file = path.join(dir, 'kept.txt');
    writeFileSync(file, 'hello');
    const { token } = sessions.addFile(file, {
      name: 'kept.txt',
      size: 5,
      type: 'text/plain',
    });
    for (const caller of [grant, launcher]) {
      const added = await methods.call('sessions.addFile', caller, {
        path: path.join(dir, 'other.txt'),
        file: { name: 'other.txt', size: 1, type: 'text/plain' },
      });
      assert.equal(codeOf(added), errorCodes.forbidden);
      const preview = await methods.call('sessions.preview', caller, { token });
      assert.equal(codeOf(preview), errorCodes.forbidden);
    }
    assert.equal(sessions.filePath(token), file);
  });

  test('bad ids and sessions are refused before anything runs', async () => {
    const { methods, changes } = made();
    for (const [name, params] of [
      ['sessions.get', { id: '../../etc' }],
      ['sessions.get', 'not an object'],
      ['sessions.remove', { id: 'x'.repeat(65) }],
      ['sessions.remove', [randomUUID()]],
      ['sessions.save', { ...session(), id: 'nope' }],
      ['sessions.save', { ...session(), toolId: 'x'.repeat(129) }],
      ['sessions.save', { ...session(), state: 42 }],
      ['sessions.save', null],
      ['sessions.list', { limit: 1 }],
      ['sessions.clear', { all: true }],
    ] as const) {
      const outcome = await methods.call(name, app, params);
      assert.equal(codeOf(outcome), errorCodes.badParams, name);
    }
    assert.equal(changes(), 0);
  });

  test('a file must be named by a whole path, with its details', async () => {
    const { methods } = made();
    const file = { name: 'a.txt', size: 1, type: 'text/plain' };
    for (const params of [
      { path: 'relative/a.txt', file },
      { path: path.join(dir, 'a.txt'), file: { ...file, size: '1' } },
      {
        path: path.join(dir, 'a.txt'),
        file: { ...file, name: 'n'.repeat(1025) },
      },
      { path: path.join(dir, 'a.txt') },
      { path: 42, file },
    ]) {
      const outcome = await methods.call('sessions.addFile', app, params);
      assert.equal(codeOf(outcome), errorCodes.badParams);
    }
    const added = value<SavedFile>(
      await methods.call('sessions.addFile', app, {
        path: path.join(dir, 'a.txt'),
        file,
      }),
    );
    assert.equal(added.kind, 'saved-file');
    assert.equal(added.name, 'a.txt');
  });

  test('a preview is made once, even when asked for twice at once', async () => {
    let made_ = 0;
    const { methods, sessions } = made(async () => {
      made_ += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { thumbnail: null, duration: 7 };
    });
    const file = path.join(dir, 'clip.mov');
    writeFileSync(file, 'x');
    const { token } = sessions.addFile(file, {
      name: 'clip.mov',
      size: 1,
      type: 'video/quicktime',
    });
    const [a, b] = await Promise.all([
      methods.call('sessions.preview', app, { token }),
      methods.call('sessions.preview', app, { token }),
    ]);
    assert.equal(value<FilePreview>(a).duration, 7);
    assert.equal(value<FilePreview>(b).duration, 7);
    assert.equal(made_, 1);
    // Kept with the file from then on.
    value(await methods.call('sessions.preview', app, { token }));
    assert.equal(made_, 1);
  });

  test('an unknown or ill-formed token has no preview', async () => {
    const { methods } = made(async () => {
      throw new Error('should not be asked');
    });
    for (const token of [randomUUID(), 42, 'x'.repeat(65), undefined]) {
      assert.deepEqual(
        value(await methods.call('sessions.preview', app, { token })),
        { thumbnail: null, duration: null },
      );
    }
  });
});

describe('a session’s meta', () => {
  test('keeps only what is well formed', () => {
    assert.deepEqual(
      checkMeta({
        thumbnail: 'javascript:alert(1)',
        duration: -3,
        aspect: 50,
        jobs: { a: 'done', b: 'exploded' },
        doing: 'x'.repeat(65),
        done: 'Converted',
        playlist: 1.5,
      }),
      { duration: 0, jobs: { a: 'done' }, done: 'Converted' },
    );
    assert.deepEqual(checkMeta(null), {});
  });
});
