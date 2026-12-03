// SPDX-License-Identifier: GPL-3.0-or-later
// The audit log: what an AI app does is written down, reads are counted,
// a month is kept and no more, no key ever reaches the file, and only
// Offlane's own app may read it.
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

import type { AuditEntry, CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addAuditMethods,
  AUDIT_KEEP_MS,
  AuditLog,
  auditLimits,
  cleanEntry,
  onlyReads,
  parseAuditQuery,
  withoutKeys,
} from '../../../src/grants/audit';
import { newKey } from '../../../src/grants/keys';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'audit-')));
after(() => rmSync(root, { recursive: true, force: true }));

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 3, 12);

const grantA = 'grt_00000000000000aa';
const grantB = 'grt_00000000000000bb';
const asGrant = (grant: string): Principal => ({
  kind: 'grant',
  grant,
  name: 'Claude',
});

let count = 0;
function made(now = { at: START }) {
  const file = path.join(root, `u${(count += 1)}`, 'core', 'audit.db');
  const log = new AuditLog({ file, now: () => now.at });
  after(() => log.close());
  return { log, file, now };
}

const run = (inputs: string[] = ['/Users/a/Movies/clip.mov']): AuditEntry => ({
  method: 'tools.run',
  tool: 'compress-video',
  inputs,
  outcome: 'done',
});

/** Every byte the log's files hold, as text, journal included. */
function onDisk(file: string): string {
  const folder = path.dirname(file);
  return readdirSync(folder)
    .map((name) => readFileSync(path.join(folder, name)).toString('latin1'))
    .join('\n');
}

describe('what is written', () => {
  test('a run, with when, which grant, the tool, its files and how it ended', () => {
    const { log } = made();
    log.record(asGrant(grantA), run());
    assert.deepEqual(log.list(), {
      entries: [
        {
          at: START,
          grant: grantA,
          method: 'tools.run',
          tool: 'compress-video',
          inputs: ['/Users/a/Movies/clip.mov'],
          moreInputs: 0,
          outcome: 'done',
        },
      ],
      reads: [],
      more: false,
    });
  });

  test('the app’s own calls are not written, nor a principal without a real grant id', () => {
    const { log } = made();
    log.record({ kind: 'app' }, run());
    log.record({ kind: 'launcher' }, run());
    log.record({ kind: 'grant', grant: newKey(), name: 'x' }, run());
    log.record({ kind: 'grant', grant: 'grt_nope', name: 'x' }, run());
    assert.deepEqual(log.list().entries, []);
  });

  test('reads are counted by grant, method and day, not each written', () => {
    const { log, now } = made();
    const status: AuditEntry = { method: 'jobs.status', outcome: 'done' };
    for (let i = 0; i < 5; i += 1) log.record(asGrant(grantA), status);
    log.record(asGrant(grantB), status);
    now.at += DAY;
    log.record(asGrant(grantA), status);
    const { entries, reads } = log.list();
    assert.deepEqual(entries, []);
    const day = START - (START % DAY);
    assert.deepEqual(reads, [
      { grant: grantA, day: day + DAY, method: 'jobs.status', count: 1 },
      { grant: grantA, day, method: 'jobs.status', count: 5 },
      { grant: grantB, day, method: 'jobs.status', count: 1 },
    ]);
  });

  test('a read that failed, was refused or named files is written in full', () => {
    assert.equal(onlyReads({ method: 'jobs.list', outcome: 'done' }), true);
    assert.equal(onlyReads({ method: 'jobs.list', outcome: 'failed' }), false);
    assert.equal(onlyReads({ method: 'jobs.get', outcome: 'refused' }), false);
    assert.equal(
      onlyReads({ method: 'jobs.get', inputs: ['/a'], outcome: 'done' }),
      false,
    );
    assert.equal(
      onlyReads({ method: 'catalog.get', tool: 'x', outcome: 'done' }),
      false,
    );
  });

  test('anything that does something is written, as is a verb it doesn’t know', () => {
    for (const method of [
      'tools.run',
      'jobs.cancel',
      'dl.start',
      'dl.lookup',
      'jobs.listen',
      'jobs.getAll',
    ]) {
      assert.equal(onlyReads({ method, outcome: 'done' }), false, method);
    }
  });

  test('a refusal is kept with its files', () => {
    const { log } = made();
    log.record(asGrant(grantA), {
      ...run(['/Users/a/.ssh/id_ed25519']),
      outcome: 'refused',
    });
    const [entry] = log.list().entries;
    assert.equal(entry.outcome, 'refused');
    assert.deepEqual(entry.inputs, ['/Users/a/.ssh/id_ed25519']);
  });

  test('entries without a method or a known outcome are dropped', () => {
    const { log } = made();
    log.record(asGrant(grantA), { method: '', outcome: 'done' });
    log.record(asGrant(grantA), {
      method: 'tools.run',
      outcome: 'maybe' as AuditEntry['outcome'],
    });
    log.record(asGrant(grantA), null as unknown as AuditEntry);
    assert.deepEqual(log.list().entries, []);
  });

  test('paths with new lines, quotes and other scripts are kept as they are', () => {
    const { log } = made();
    const odd = '/Users/a/Movies/a\nb "c" ü 動画\u0000.mov';
    log.record(asGrant(grantA), run([odd]));
    assert.deepEqual(log.list().entries[0].inputs, [odd]);
  });

  test('too many files, or too long a path, are cut to size and counted', () => {
    const { log } = made();
    const many = Array.from({ length: 100 }, (_, i) => `/f/${i}`);
    log.record(asGrant(grantA), run(many));
    log.record(asGrant(grantA), run(['/' + 'x'.repeat(10_000)]));
    log.record(asGrant(grantA), {
      method: `tools.${'r'.repeat(500)}`,
      tool: 't'.repeat(500),
      outcome: 'done',
    });
    const [long, cut, first] = log.list().entries;
    assert.equal(first.inputs.length, auditLimits.inputs);
    assert.equal(first.moreInputs, 100 - auditLimits.inputs);
    assert.equal(cut.inputs[0].length, auditLimits.input);
    assert.equal(long.method.length, auditLimits.name);
    assert.equal(long.tool?.length, auditLimits.name);
  });

  test('all of an entry’s paths together are kept to a size', () => {
    const long = '/' + 'y'.repeat(auditLimits.input - 1);
    const clean = cleanEntry(run(Array.from({ length: 20 }, () => long)));
    const kept = clean?.inputs ?? [];
    assert.ok(
      kept.join('').length <= auditLimits.inputsTotal,
      String(kept.length),
    );
    assert.equal(kept.length + (clean?.moreInputs ?? 0), 20);
  });

  test('a grant’s flood trims its own oldest entries, never another’s', () => {
    const { log, file, now } = made();
    log.record(asGrant(grantB), run(['/b/kept']));
    for (let i = 0; i < auditLimits.perGrant + 600; i += 1) {
      now.at += 1;
      log.record(asGrant(grantA), run([`/a/${i}`]));
    }
    const db = new DatabaseSync(file, { readOnly: true });
    const counts = db
      .prepare(
        'SELECT grant_id AS grant, COUNT(*) AS n FROM entries GROUP BY grant_id',
      )
      .all() as { grant: string; n: number }[];
    db.close();
    const of = (grant: string) =>
      counts.find((row) => row.grant === grant)?.n ?? 0;
    assert.ok(of(grantA) <= auditLimits.perGrant + 256, String(of(grantA)));
    assert.ok(of(grantA) >= auditLimits.perGrant, String(of(grantA)));
    assert.equal(of(grantB), 1);
    assert.equal(
      log.list({ grant: grantA }).entries[0].inputs[0],
      `/a/${auditLimits.perGrant + 599}`,
    );
  });

  test('a file that isn’t text is kept as an empty name', () => {
    assert.deepEqual(
      cleanEntry({
        method: 'tools.run',
        inputs: [42 as unknown as string],
        outcome: 'done',
      })?.inputs,
      [''],
    );
  });
});

describe('no key is ever written', () => {
  test('a key anywhere in an entry is taken out before it reaches the file', () => {
    const { log, file } = made();
    const key = newKey();
    log.record(asGrant(grantA), {
      method: `tools.run${key}`,
      tool: key,
      inputs: [
        key,
        `/Users/a/Downloads/${key}.txt`,
        `/Users/a/${key.slice(0, 20)}`,
        `/Users/a/${'x'.repeat(auditLimits.input - 30)}${key}`,
        'olk_',
      ],
      outcome: 'failed',
    });
    log.record(asGrant(grantA), { method: `jobs.${key}`, outcome: 'done' });
    log.record(asGrant(grantA), { method: 'jobs.list', outcome: 'done' });
    const listed = JSON.stringify(log.list());
    assert.doesNotMatch(listed, /olk_/);
    assert.ok(listed.includes('/Users/a/Downloads/[key removed].txt'));
    log.close();
    const disk = onDisk(file);
    assert.doesNotMatch(disk, /olk_/);
    assert.ok(!disk.includes(key.slice(4)));
  });

  test('withoutKeys cuts first, so a key cut in half still goes', () => {
    const key = newKey();
    assert.equal(withoutKeys(`ab${key}`, 10), 'ab[key removed]');
    assert.equal(withoutKeys('plain', 3), 'pla');
  });

  test('entries hold no field for a tool’s text', () => {
    const { log } = made();
    log.record(asGrant(grantA), {
      ...run(),
      text: 'the transcript said olk_secret',
    } as AuditEntry);
    const listed = JSON.stringify(log.list());
    assert.ok(!listed.includes('transcript'));
  });
});

describe('a month is kept', () => {
  test('older entries and counts are gone, from the disk too', () => {
    const { log, now, file } = made();
    log.record(asGrant(grantA), run(['/old/one.mov']));
    log.record(asGrant(grantA), { method: 'jobs.list', outcome: 'done' });
    now.at += AUDIT_KEEP_MS + 2 * DAY;
    log.record(asGrant(grantA), run(['/new/two.mov']));
    const { entries, reads } = log.list();
    assert.deepEqual(
      entries.map((entry) => entry.inputs[0]),
      ['/new/two.mov'],
    );
    assert.deepEqual(reads, []);
    log.close();
    assert.ok(!onDisk(file).includes('/old/one.mov'));
  });

  test('what is older than a month isn’t shown even before it is pruned', () => {
    const { log, now } = made();
    log.record(asGrant(grantA), run());
    now.at += AUDIT_KEEP_MS + 1;
    assert.deepEqual(log.list({ since: 0 }).entries, []);
  });

  test('pruned when opened, too', () => {
    const now = { at: START };
    const first = made(now);
    first.log.record(asGrant(grantA), run());
    first.log.close();
    now.at += AUDIT_KEEP_MS + DAY;
    const again = new AuditLog({ file: first.file, now: () => now.at });
    after(() => again.close());
    now.at = START;
    assert.deepEqual(again.list().entries, []);
  });
});

describe('listing', () => {
  test('one grant’s, or everyone’s, since a time, newest first', () => {
    const { log, now } = made();
    log.record(asGrant(grantA), run(['/a/1']));
    now.at += 1000;
    log.record(asGrant(grantB), run(['/b/1']));
    now.at += 1000;
    log.record(asGrant(grantA), run(['/a/2']));
    const firsts = (list: ReturnType<AuditLog['list']>) =>
      list.entries.map((entry) => entry.inputs[0]);
    assert.deepEqual(firsts(log.list()), ['/a/2', '/b/1', '/a/1']);
    assert.deepEqual(firsts(log.list({ grant: grantA })), ['/a/2', '/a/1']);
    assert.deepEqual(firsts(log.list({ since: START + 500 })), [
      '/a/2',
      '/b/1',
    ]);
    assert.deepEqual(
      firsts(log.list({ grant: grantB, since: START + 1500 })),
      [],
    );
  });

  test('at most a thousand entries, and says there were more', () => {
    const { log, now } = made();
    for (let i = 0; i <= auditLimits.list; i += 1) {
      now.at += 1;
      log.record(asGrant(grantA), run([`/f/${i}`]));
    }
    const list = log.list();
    assert.equal(list.entries.length, auditLimits.list);
    assert.equal(list.more, true);
    assert.equal(list.entries[0].inputs[0], `/f/${auditLimits.list}`);
  });

  test('params: a grant id and a time, nothing else', () => {
    assert.deepEqual(parseAuditQuery(undefined), {});
    assert.deepEqual(parseAuditQuery({}), {});
    assert.deepEqual(parseAuditQuery({ grant: grantA, since: 5 }), {
      grant: grantA,
      since: 5,
    });
    for (const bad of [
      [],
      'x',
      { grant: 'grt_x' },
      { grant: newKey() },
      { since: -1 },
      { since: 1.5 },
      { since: '1' },
      { since: Number.MAX_VALUE },
      { other: 1 },
      { __proto__: { grant: grantA } },
      Object.create({ grant: grantA }),
    ]) {
      assert.throws(() => parseAuditQuery(bad), JSON.stringify(bad));
    }
  });
});

describe('the file', () => {
  test('is the person’s alone, in a folder that is theirs alone', () => {
    const { file } = made();
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  });

  test('a damaged log is set aside and a new one begun', () => {
    const file = path.join(root, 'damaged', 'core', 'audit.db');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'not a database at all, '.repeat(20));
    const notes: string[] = [];
    const log = new AuditLog({ file, log: (line) => notes.push(line) });
    after(() => log.close());
    log.record(asGrant(grantA), run());
    assert.equal(log.list().entries.length, 1);
    assert.ok(existsSync(`${file}.damaged`));
    assert.equal(notes.length, 1);
    assert.ok(!notes[0].includes(root));
  });

  test('keeps entries across a close and an open', () => {
    const { log, file } = made();
    log.record(asGrant(grantA), run());
    log.close();
    const again = new AuditLog({ file, now: () => START });
    after(() => again.close());
    assert.equal(again.list().entries.length, 1);
  });

  test('closed, it writes nothing and closing again is harmless', () => {
    const { log } = made();
    log.close();
    log.close();
    log.record(asGrant(grantA), run());
    assert.deepEqual(log.list(), { entries: [], reads: [], more: false });
  });
});

describe('audit.list as a method', () => {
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

  function registered() {
    const { log } = made();
    const registry = new Registry({ hidden: [root] });
    addAuditMethods(registry, { log });
    log.record(asGrant(grantA), run());
    return registry;
  }

  test('needs grants.manage, and gives the app what was done', async () => {
    const registry = registered();
    const outcome = await registry.call(
      'audit.list',
      context({ kind: 'app' }),
      { grant: grantA },
    );
    assert.ok('result' in outcome);
    assert.equal((outcome.result as { entries: unknown[] }).entries.length, 1);
  });

  test('is refused to a grant, even its own entries, even holding every scope', async () => {
    const registry = registered();
    const grant = asGrant(grantA);
    for (const held of [scopesFor(grant), new Set<Scope>(scopes)]) {
      const outcome = await registry.call('audit.list', context(grant, held), {
        grant: grantA,
      });
      assert.ok('error' in outcome);
      assert.equal(outcome.error.code, errorCodes.forbidden);
    }
  });

  test('is refused to the launcher, and to an app without the scope', async () => {
    const registry = registered();
    const launcher = await registry.call(
      'audit.list',
      context({ kind: 'launcher' }),
      {},
    );
    assert.ok('error' in launcher);
    assert.equal(launcher.error.code, errorCodes.forbidden);
    const app = await registry.call(
      'audit.list',
      context({ kind: 'app' }, new Set<Scope>(['catalog.read'])),
      {},
    );
    assert.ok('error' in app);
    assert.equal(app.error.code, errorCodes.forbidden);
  });

  test('bad params are refused with nothing of them in the message', async () => {
    const registry = registered();
    const outcome = await registry.call(
      'audit.list',
      context({ kind: 'app' }),
      { grant: newKey() },
    );
    assert.ok('error' in outcome);
    assert.equal(outcome.error.code, errorCodes.badParams);
    assert.doesNotMatch(JSON.stringify(outcome), /olk_/);
  });
});
