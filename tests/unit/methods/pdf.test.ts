// The PDF methods as any caller reaches them: which scope each needs, that a
// caller other than Offlane's own app is refused, that one owner never
// reaches what another opened (a picture, a password, a file's place), and
// that pages' pictures come as binary after their answer.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  NOT_OPEN,
  NO_LOOK,
  addPdfMethods,
  askedPicture,
} from '../../../src/methods/pdf';
import { PdfDocs } from '../../../src/pdf/docs';
import { PdfLooks } from '../../../src/pdf/looks';
import { PdfOut } from '../../../src/pdf/out';
import { NO_PICTURE, PdfPictures } from '../../../src/pdf/pictures';
import type { PdfJobRunner, WorkerHandle } from '../../../src/pdf/pool';
import { PdfReader } from '../../../src/pdf/reader';
import { PdfSecrets } from '../../../src/pdf/secrets';
import { serveReader } from '../../../src/pdf/worker/serve';
import { errorCodes } from '../../../shared/core/errors';
import {
  type OwnerKey,
  localOwner,
  ownerKey,
} from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';
import type { PdfOpened } from '../../../shared/pdf/types';
import * as made from '../pdf/documents';

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'pdf-methods-')));
after(() => rmSync(dir, { recursive: true, force: true }));

/** A reader that runs the worker's code in this process. */
function inProcessWorker(): WorkerHandle {
  const events = new EventEmitter();
  const take = serveReader(
    (message) =>
      setImmediate(() => events.emit('message', structuredClone(message))),
    () => 1,
  );
  return {
    postMessage: (message) => take(structuredClone(message)),
    kill: () => {
      setImmediate(() => events.emit('exit', 0));
      return true;
    },
    on: events.on.bind(events) as WorkerHandle['on'],
  };
}

const app: Principal = { kind: 'app' };
const grant: Principal = { kind: 'grant', grant: 'g1', name: 'An AI App' };

/** A call's context: the app's, unless another principal or scopes are
 *  given, with the bytes it sends after its answer kept. */
function context(
  owner: OwnerKey,
  principal: Principal = app,
  held: ReadonlySet<Scope> = scopesFor(principal),
) {
  const sent: Uint8Array[] = [];
  const ctx: CallContext = {
    principal,
    scopes: held,
    owner,
    signal: new AbortController().signal,
    binary: (bytes) => void sent.push(bytes),
    audit: () => {},
  };
  return { ctx, sent };
}

let next = 0;
function setUp() {
  const tokens = new Map<string, string>();
  const reader = new PdfReader({ fork: inProcessWorker });
  const secrets = new PdfSecrets({ wait: () => Promise.resolve() });
  const docs = new PdfDocs({
    reader: () => reader,
    resolve: (token) => tokens.get(token) ?? null,
    secrets,
  });
  const jobs = (): PdfJobRunner =>
    ({
      run: () => Promise.reject(new Error('No job should run.')),
    }) as unknown as PdfJobRunner;
  const registry = new Registry({ hidden: [] });
  const methods = addPdfMethods(registry, {
    docs,
    secrets,
    pictures: new PdfPictures({ docs: () => docs, reader: () => reader }),
    looks: new PdfLooks({
      docs: () => docs,
      passwordOf: () => null,
      jobs,
      tempDir: dir,
    }),
    out: new PdfOut({
      docs: () => docs,
      passwordOf: () => null,
      jobs,
      dir: path.join(dir, 'out'),
    }),
    locale: () => 'en-GB',
  });
  const give = (bytes: Uint8Array) => {
    const file = path.join(dir, `${next++}.pdf`);
    writeFileSync(file, bytes);
    const token = `token-${next}`;
    tokens.set(token, file);
    return { token, file };
  };
  const call = async (owner: OwnerKey, method: string, params?: unknown) =>
    registry.call(method, context(owner).ctx, params);
  /** Opens a PDF for `owner` and gives its id. */
  const open = async (owner: OwnerKey, bytes: Uint8Array) => {
    const outcome = await call(owner, 'pdf.open', {
      token: give(bytes).token,
    });
    assert.ok('result' in outcome, JSON.stringify(outcome));
    const opened = outcome.result as PdfOpened;
    assert.equal(opened.state, 'ready');
    return {
      id: (opened as Extract<PdfOpened, { state: 'ready' }>).info.id,
      version: 1,
    };
  };
  return { registry, methods, docs, secrets, reader, give, call, open };
}

const mine = localOwner(1);
/** The same page number, on another connection: another owner. */
const elsewhere = ownerKey('c7', 1);

describe('the PDF methods', () => {
  test('need pdf.docs, and files.tokens for a file’s place', async () => {
    const { registry, reader } = setUp();
    const names = registry.names().filter((name) => name.startsWith('pdf.'));
    assert.ok(names.length >= 20, names.join(', '));
    const { ctx } = context(mine, app, new Set(['files.tokens']));
    reader.stop();
    await Promise.all(
      names.map(async (name) => {
        const outcome = await registry.call(name, ctx, {});
        const needsFiles = name === 'pdf.filePath' || name === 'pdf.madeFile';
        if (needsFiles) {
          assert.ok(
            !('error' in outcome) ||
              outcome.error.code !== errorCodes.forbidden,
            name,
          );
        } else {
          assert.ok('error' in outcome, name);
          assert.equal(outcome.error.code, errorCodes.forbidden, name);
        }
      }),
    );
  });

  test('are refused to a grant, even one handed every scope', async () => {
    const { registry, open, reader } = setUp();
    const { id } = await open(mine, await made.text(1));
    const { ctx } = context(mine, grant, new Set(scopes));
    for (const name of registry.names()) {
      const outcome = await registry.call(name, ctx, { id });
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
    reader.stop();
  });

  test('refuse params with anything more than they take', async () => {
    const { call, open, reader } = setUp();
    const { id } = await open(mine, await made.text(1));
    for (const params of [
      { id, extra: 1 },
      [id],
      'id',
      42,
      new Map([['id', id]]),
    ]) {
      const outcome = await call(mine, 'pdf.outline', params);
      assert.ok('error' in outcome);
      assert.equal(outcome.error.code, errorCodes.badParams);
    }
    const outline = await call(mine, 'pdf.outline', { id });
    assert.ok('result' in outline);
    reader.stop();
  });
});

describe('what one owner opened', () => {
  test('is closed to another, even on the same page number', async () => {
    const { call, open, reader } = setUp();
    const { id } = await open(mine, await made.text(2));
    for (const [method, params] of [
      ['pdf.outline', { id }],
      ['pdf.text', { id, at: 0 }],
      ['pdf.onDisk', { id }],
      ['pdf.filePath', { id }],
      ['pdf.setSecret', { id, password: '' }],
      ['pdf.setSecret', { id, password: 'made up' }],
      ['pdf.setSecrets', { ids: [id] }],
    ] as const) {
      const outcome = await call(elsewhere, method, params);
      assert.ok('error' in outcome, method);
      assert.match(outcome.error.message, /isn’t open|doesn’t have/, method);
    }
    // Still open, and its own, for the owner that opened it.
    const onDisk = await call(mine, 'pdf.onDisk', { id });
    assert.deepEqual(onDisk, { result: 'same' });
    reader.stop();
  });

  test('gives no password ticket to another owner, nor one it can claim', async () => {
    const { call, open, secrets, reader } = setUp();
    const { id } = await open(mine, await made.text(1));
    const ticket = await call(mine, 'pdf.setSecret', {
      id,
      password: 'made up',
    });
    assert.ok('result' in ticket);
    assert.equal(secrets.claim(elsewhere, ticket.result), false);
    assert.equal(secrets.claim(localOwner(2), ticket.result), false);
    const theirs = await call(elsewhere, 'pdf.setSecret', {
      id,
      password: '',
    });
    assert.deepEqual(theirs, {
      error: { code: errorCodes.failed, message: NOT_OPEN },
    });
    assert.equal(secrets.claim(mine, ticket.result), true);
    reader.stop();
  });

  test('is let go of when its owner goes, or its connection closes', async () => {
    const { call, open, methods, docs, reader } = setUp();
    const first = await open(mine, await made.text(1));
    const second = await open(elsewhere, await made.text(1));
    methods.dropOwner(mine);
    assert.equal(docs.find(mine, first.id), null);
    assert.ok(docs.find(elsewhere, second.id));
    methods.forgetConnection('c7');
    assert.equal(docs.find(elsewhere, second.id), null);
    const outcome = await call(mine, 'pdf.onDisk', { id: first.id });
    assert.ok('error' in outcome);
    reader.stop();
  });
});

describe('a page’s picture', () => {
  const asked = (id: string, extra: object = {}) => ({
    id,
    page: 0,
    width: 160,
    version: 1,
    priority: 'visible',
    ...extra,
  });

  test('comes as bytes after an answer that says what they are', async () => {
    const { registry, open, reader } = setUp();
    const { id } = await open(mine, await made.text(2));
    const { ctx, sent } = context(mine);
    const outcome = await registry.call('pdf.picture', ctx, asked(id));
    assert.ok('result' in outcome, JSON.stringify(outcome));
    const answer = outcome.result as { binary: true; size: number };
    assert.equal(answer.binary, true);
    assert.equal(sent.length, 1);
    assert.equal(answer.size, sent[0].byteLength);
    assert.ok(sent[0].byteLength > 0);
    reader.stop();
  });

  test('is only of a PDF the caller opened, at its version and pages', async () => {
    const { registry, open, reader } = setUp();
    const { id } = await open(mine, await made.text(2));
    const theirs = await open(localOwner(2), await made.text(1));
    for (const [owner, params] of [
      [elsewhere, asked(id)],
      [localOwner(2), asked(id)],
      [mine, asked(theirs.id)],
      [mine, asked(id, { page: 2 })],
      [mine, asked(id, { version: 2 })],
      [mine, asked('doc_never_handed_out_000')],
    ] as const) {
      const { ctx, sent } = context(owner);
      const outcome = await registry.call('pdf.picture', ctx, params);
      assert.ok('error' in outcome, JSON.stringify(params));
      assert.equal(outcome.error.message, NO_PICTURE);
      assert.deepEqual(sent, []);
    }
    reader.stop();
  });

  test('is asked for only as a picture’s address could name it', () => {
    assert.deepEqual(askedPicture(asked('doc_aaaaaaaaaaaaaaaa')), {
      id: 'doc_aaaaaaaaaaaaaaaa',
      page: 0,
      width: 160,
      version: 1,
      priority: 'visible',
    });
    for (const bad of [
      asked('doc_aaaaaaaaaaaaaaaa', { width: 161 }),
      asked('doc_aaaaaaaaaaaaaaaa', { page: -1 }),
      asked('doc_aaaaaaaaaaaaaaaa', { page: 1.5 }),
      asked('doc_aaaaaaaaaaaaaaaa', { priority: 'now' }),
      asked('doc_aaaaaaaaaaaaaaaa', { version: '1' }),
      asked('doc_aaaaaaaaaaaaaaaa', { more: true }),
      asked('../../etc/passwd'),
      asked('doc_aaaa/0.jpg?w=160&v=1&p=visible#'),
      null,
      'pdf://doc/x',
    ]) {
      assert.throws(() => askedPicture(bad), JSON.stringify(bad));
    }
  });

  test('a picture compared is only the caller’s, by its ticket', async () => {
    const { registry, reader } = setUp();
    const { ctx, sent } = context(mine);
    const outcome = await registry.call('pdf.lookPicture', ctx, {
      ticket: 'a'.repeat(32),
      side: 'before',
    });
    assert.ok('error' in outcome);
    assert.equal(outcome.error.message, NO_LOOK);
    const bad = await registry.call('pdf.lookPicture', ctx, {
      ticket: '../x',
      side: 'before',
    });
    assert.ok('error' in bad);
    assert.equal(bad.error.code, errorCodes.badParams);
    assert.deepEqual(sent, []);
    reader.stop();
  });
});

describe('the Mac’s locale', () => {
  test('is said as a plain tag', async () => {
    const { call, reader } = setUp();
    assert.deepEqual(await call(mine, 'pdf.locale'), { result: 'en-GB' });
    reader.stop();
  });
});
