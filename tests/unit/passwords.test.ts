// A password typed in a tool is never written down: not with a session in
// History, a run's record or the settings a tool remembers. Main checks this
// whatever a page sends, and clears any kept before it did.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';

import { PdfSecrets } from '../../main/pdf/secrets';
import { SessionStore, withoutPasswords } from '../../main/storage/sessions';
import { ToolSettings } from '../../main/storage/tool-settings';
import { type ToolHandler, ToolQueue } from '../../main/tools/queue';
import { localOwner } from '../../shared/core/owner';
import {
  type ToolJob,
  defineOptions,
  isSecretTicket,
  onlyTickets,
  password,
  secretKeys,
  select,
  withoutSecrets,
} from '../../shared/tools';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'passwords-')));
after(() => rmSync(root, { recursive: true, force: true }));
let folders = 0;
const folder = () => {
  const dir = path.join(root, `case-${folders++}`);
  mkdirSync(dir);
  return dir;
};

const options = defineOptions({
  password: password('Password', 'Required'),
  confirm: password('Confirm', 'Required'),
  level: select('Level', ['Low', 'High']),
});

/** A made-up password, unlike anything else written. */
const secret = 'Zebra, “Crème” 🔑 7781';
const ticketOf = (n: number) => `secret:${String(n).padStart(32, 'T')}`;

describe('what a password option may hold', () => {
  test('the keys that hold one', () => {
    assert.deepEqual(secretKeys(options), ['password', 'confirm']);
    assert.deepEqual(
      secretKeys(defineOptions({ level: select('L', ['a']) })),
      [],
    );
  });

  test('written down without them; the same values when there are none', () => {
    const values = { password: secret, confirm: secret, level: 'High' };
    assert.deepEqual(withoutSecrets(options, values), { level: 'High' });
    const plain = { level: 'Low' };
    assert.equal(withoutSecrets(options, plain), plain);
  });

  test('a run holds a ticket or nothing, never the password', () => {
    assert.ok(isSecretTicket(ticketOf(1)));
    for (const value of [secret, '', 'secret:short', `${ticketOf(1)}x`, 3]) {
      assert.equal(isSecretTicket(value), false);
    }
    assert.deepEqual(
      onlyTickets(options, {
        password: secret,
        confirm: ticketOf(2),
        level: 'High',
      }),
      { password: '', confirm: ticketOf(2), level: 'High' },
    );
  });
});

describe('sessions in History', () => {
  const keysOf = (toolId: string) =>
    toolId === 'add-password' ? secretKeys(options) : [];

  test('the page’s values and each step’s lose their passwords', () => {
    const state = JSON.stringify({
      values: { password: secret, level: 'High' },
      steps: [
        { id: 's1', toolId: 'add-password', values: { confirm: secret } },
        { id: 's2', toolId: 'other', values: { password: 'kept as it is' } },
      ],
      items: [],
    });
    const clean = withoutPasswords(state, 'add-password', keysOf);
    assert.ok(!clean.includes(secret));
    assert.deepEqual(JSON.parse(clean), {
      values: { level: 'High' },
      steps: [
        { id: 's1', toolId: 'add-password', values: {} },
        { id: 's2', toolId: 'other', values: { password: 'kept as it is' } },
      ],
      items: [],
    });
    // Nothing to take out: the same text, so the session keeps its time.
    const plain = JSON.stringify({ values: { level: 'Low' } });
    assert.equal(withoutPasswords(plain, 'add-password', keysOf), plain);
    assert.equal(
      withoutPasswords('not json', 'add-password', keysOf),
      'not json',
    );
    assert.equal(withoutPasswords('[1]', 'add-password', keysOf), '[1]');
  });

  test('saving takes them out, whatever the page sent', () => {
    const dir = folder();
    const store = new SessionStore(path.join(dir, 'sessions.db'), {
      secretKeys: keysOf,
    });
    after(() => store.close());
    const id = '00000000-0000-4000-8000-000000000001';
    store.save({
      id,
      toolId: 'add-password',
      title: 'Lease.pdf',
      summary: 'High',
      meta: {},
      state: JSON.stringify({ values: { password: secret, level: 'High' } }),
    });
    assert.deepEqual(JSON.parse(store.get(id)!.state), {
      values: { level: 'High' },
    });
  });

  test('those kept before are cleared once, leaving no copy on disk', () => {
    const dir = folder();
    const file = path.join(dir, 'sessions.db');
    // A database as the version before kept it, a password in a session.
    const old = new DatabaseSync(file);
    old.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, tool_id TEXT NOT NULL, title TEXT NOT NULL,
        summary TEXT NOT NULL, state TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        meta TEXT NOT NULL DEFAULT '{}',
        thumbnail_stale INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE files (
        token TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        size INTEGER NOT NULL, type TEXT NOT NULL, created_at INTEGER NOT NULL,
        preview TEXT);
      PRAGMA user_version = 3;
    `);
    const insert = old.prepare(
      `INSERT INTO sessions (id, tool_id, title, summary, state, created_at,
         updated_at) VALUES (?, ?, 'Lease.pdf', '', ?, 1, 1)`,
    );
    insert.run(
      'a',
      'add-password',
      JSON.stringify({ values: { password: secret, level: 'High' } }),
    );
    insert.run('b', 'other', JSON.stringify({ values: { level: 'Low' } }));
    // An earlier version of a session, now gone, also held one.
    insert.run(
      'c',
      'add-password',
      JSON.stringify({ values: { confirm: secret } }),
    );
    old.exec("DELETE FROM sessions WHERE id = 'c'");
    old.close();

    const store = new SessionStore(file, { secretKeys: keysOf });
    assert.deepEqual(JSON.parse(store.get('a')!.state), {
      values: { level: 'High' },
    });
    assert.deepEqual(JSON.parse(store.get('b')!.state), {
      values: { level: 'Low' },
    });
    store.close();
    assert.deepEqual(filesHolding(dir, secret), []);
  });
});

/** Every file under `dir` whose bytes hold `text`, as UTF-8 or UTF-16. */
function filesHolding(dir: string, text: string): string[] {
  const found: string[] = [];
  const forms = [Buffer.from(text, 'utf8'), Buffer.from(text, 'utf16le')];
  const visit = (at: string) => {
    for (const name of readdirSync(at)) {
      const file = path.join(at, name);
      if (statSync(file).isDirectory()) visit(file);
      else if (forms.some((form) => readFileSync(file).includes(form))) {
        found.push(path.relative(dir, file));
      }
    }
  };
  visit(dir);
  return found;
}

describe('a run with a password', () => {
  const settled = (queue: ToolQueue, id: string) =>
    new Promise<ToolJob>((resolve) => {
      const check = (job: ToolJob) => {
        if (job.id === id && !['queued', 'running'].includes(job.status)) {
          queue.off('job-updated', check);
          resolve(job);
        }
      };
      queue.on('job-updated', check);
    });

  test('the handler gets the password only by its ticket, and nothing on disk holds it', async () => {
    const dir = folder();
    const out = path.join(dir, 'out');
    mkdirSync(out);
    const input = path.join(dir, 'Lease.pdf');
    writeFileSync(input, '%PDF-1.7');
    const secrets = new PdfSecrets();
    const seen: unknown[] = [];
    const handler: ToolHandler = {
      options,
      run: async (context) => {
        const values = context.values as Record<string, unknown>;
        seen.push(values.password, values.confirm);
        const taken = secrets.take(values.password);
        // A handler's failure may name what it was given; it never holds
        // the password, so neither does the record of the run.
        if (taken !== secret) throw new Error(`No password: ${values.confirm}`);
        const output = context.outputPath('-locked', 'pdf');
        writeFileSync(output, 'locked');
      },
    };
    const queue = new ToolQueue({
      handlers: new Map([['add-password', handler]]),
      getFfmpeg: () => null,
      getOutputDir: () => out,
      file: path.join(dir, 'jobs.json'),
    });
    const settings = new ToolSettings(path.join(dir, 'tool-settings.json'), {
      launchOf: () => ({
        kind: 'instant',
        action: 'Add Password',
        remember: ['password', 'confirm', 'level'],
      }),
      optionsOf: () => options,
    });
    const sessions = new SessionStore(path.join(dir, 'sessions.db'), {
      secretKeys: (toolId) => secretKeys(queue.optionsOf(toolId) ?? {}),
    });
    after(() => sessions.close());

    // As main does for a page: the ticket is claimed for the window that
    // asked, then the run starts with it in place of the password.
    const window = 7;
    const ticket = secrets.ticket(localOwner(window), secret);
    assert.ok(secrets.claim(localOwner(window), ticket));
    const values = { password: ticket, confirm: secret, level: 'High' };
    const [job] = queue.run('add-password', {
      files: [input],
      links: [],
      values,
    });
    settings.note('add-password', values);
    sessions.save({
      id: '00000000-0000-4000-8000-000000000002',
      toolId: 'add-password',
      title: 'Lease.pdf',
      summary: 'High',
      meta: { jobs: { [job.id]: 'running' } },
      state: JSON.stringify({ values, jobs: [job.id] }),
    });
    const done = await settled(queue, job.id);
    assert.equal(done.status, 'done', done.error ?? '');
    // The ticket reached the handler; what was typed in its place didn't.
    assert.deepEqual(seen, [ticket, '']);

    // A second run naming the same ticket gets nothing for it.
    const [again] = queue.run('add-password', {
      files: [input],
      links: [],
      values,
    });
    const failed = await settled(queue, again.id);
    assert.equal(failed.status, 'failed');

    settings.flush();
    assert.ok(existsSync(path.join(dir, 'jobs.json')));
    assert.ok(existsSync(path.join(dir, 'tool-settings.json')));
    assert.deepEqual(settings.get('add-password'), { level: 'High' });
    assert.deepEqual(filesHolding(dir, secret), []);
  });
});
