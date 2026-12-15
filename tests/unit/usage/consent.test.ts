// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  clearUsageData,
  CONSENT_FILE,
  eraseUsage,
  markUsageAsked,
  parseConsent,
  readConsent,
  tidyUsage,
  turnUsageOff,
  turnUsageOn,
  usageDir,
} from '../../../src/usage/consent';
import {
  ensureInstallId,
  INSTALL_FILE,
  isInstallId,
  newInstallId,
  parseInstallId,
  readInstallId,
  removeInstallId,
} from '../../../src/usage/install';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'usage-consent-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
/** The usage folder of a data folder of its own; not made yet. */
const fresh = () => usageDir(path.join(root, String((made += 1))));

/** What a running core would have put there while sharing was on. */
function fill(dir: string) {
  writeFileSync(path.join(dir, 'queue.jsonl'), '{"name":"tool_run"}\n');
  writeFileSync(path.join(dir, 'recent.jsonl'), '{"name":"tool_run"}\n');
  writeFileSync(path.join(dir, 'queue.jsonl.tmp'), '');
  mkdirSync(path.join(dir, 'later', 'deep'), { recursive: true });
  writeFileSync(path.join(dir, 'later', 'deep', 'file'), 'x');
}

describe('the answer to sharing usage data', () => {
  test('a new install is off and not asked, and keeps nothing', async () => {
    const dir = fresh();
    assert.deepEqual(await readConsent(dir), { on: false, asked: false });
    assert.equal(await readInstallId(dir), null);
    assert.deepEqual(await tidyUsage(dir), { on: false, asked: false });
    // Reading makes no folder: nothing is kept before an answer.
    assert.ok(!existsSync(dir));
  });

  test('only a literal true is a yes', () => {
    for (const text of [
      '',
      '{',
      'null',
      'true',
      '[true]',
      '{"on":"true","asked":true}',
      '{"on":1,"asked":true}',
      '{"on":{"on":true}}',
      '{"ON":true}',
    ]) {
      assert.equal(parseConsent(text).on, false, text);
    }
    assert.deepEqual(parseConsent('{'), { on: false, asked: false });
    assert.deepEqual(parseConsent('{"asked":true}'), {
      on: false,
      asked: true,
    });
    assert.deepEqual(parseConsent('{"on":false,"asked":"yes"}'), {
      on: false,
      asked: false,
    });
    // A yes is an answer, whatever else the file says.
    assert.deepEqual(parseConsent('{"on":true}'), { on: true, asked: true });
  });

  test('turning on makes an id and keeps the yes', async () => {
    const dir = fresh();
    const { consent, installId } = await turnUsageOn(dir);
    assert.deepEqual(consent, { on: true, asked: true });
    assert.ok(isInstallId(installId));
    assert.equal(await readInstallId(dir), installId);
    assert.deepEqual(await readConsent(dir), { on: true, asked: true });
    assert.deepEqual(readdirSync(dir).sort(), [CONSENT_FILE, INSTALL_FILE]);
    assert.deepEqual(
      JSON.parse(readFileSync(path.join(dir, CONSENT_FILE), 'utf8')),
      {
        on: true,
        asked: true,
      },
    );
    // At the next start it is all still there.
    assert.deepEqual(await tidyUsage(dir), { on: true, asked: true });
    assert.equal(await readInstallId(dir), installId);
  });

  test('turning off leaves only the answer', async () => {
    const dir = fresh();
    await turnUsageOn(dir);
    fill(dir);
    assert.deepEqual(await turnUsageOff(dir), { on: false, asked: true });
    assert.deepEqual(readdirSync(dir), [CONSENT_FILE]);
    assert.deepEqual(
      JSON.parse(readFileSync(path.join(dir, CONSENT_FILE), 'utf8')),
      {
        on: false,
        asked: true,
      },
    );
    assert.equal(await readInstallId(dir), null);
    // Turning off what was never on keeps the no and nothing else.
    const never = fresh();
    assert.deepEqual(await turnUsageOff(never), { on: false, asked: true });
    assert.deepEqual(readdirSync(never), [CONSENT_FILE]);
  });

  test('on, off, on gives a new id', async () => {
    const dir = fresh();
    const first = await turnUsageOn(dir);
    await turnUsageOff(dir);
    const second = await turnUsageOn(dir);
    assert.ok(isInstallId(second.installId));
    assert.notEqual(second.installId, first.installId);
    assert.equal(await readInstallId(dir), second.installId);
    // Turning on twice starts again too, never carrying an old id on.
    const third = await turnUsageOn(dir);
    assert.notEqual(third.installId, second.installId);
  });

  test('Not Now is remembered without turning anything on', async () => {
    const dir = fresh();
    assert.deepEqual(await markUsageAsked(dir), { on: false, asked: true });
    assert.deepEqual(readdirSync(dir), [CONSENT_FILE]);
    assert.deepEqual(await readConsent(dir), { on: false, asked: true });
    // Nor does it turn off what is on.
    const { installId } = await turnUsageOn(dir);
    assert.deepEqual(await markUsageAsked(dir), { on: true, asked: true });
    assert.equal(await readInstallId(dir), installId);
  });

  test('a turning off cut short is finished at the next start', async () => {
    // The no was written, then the core stopped before deleting the rest.
    const dir = fresh();
    await turnUsageOn(dir);
    fill(dir);
    writeFileSync(path.join(dir, CONSENT_FILE), '{"on":false,"asked":true}');
    assert.deepEqual(await tidyUsage(dir), { on: false, asked: true });
    assert.deepEqual(readdirSync(dir), [CONSENT_FILE]);

    // The id was made, then the core stopped before the yes was written.
    const early = fresh();
    await newInstallId(early);
    assert.deepEqual(await tidyUsage(early), { on: false, asked: false });
    assert.deepEqual(readdirSync(early), []);

    // An answer that can no longer be read is a no, and is treated as one:
    // it is set aside as it was, and everything else goes.
    const damaged = fresh();
    await turnUsageOn(damaged);
    fill(damaged);
    writeFileSync(path.join(damaged, CONSENT_FILE), '{"on":tru');
    assert.deepEqual(await tidyUsage(damaged), { on: false, asked: false });
    const left = readdirSync(damaged);
    assert.equal(left.length, 1);
    assert.match(left[0], /^consent\.json\.unreadable-\d+$/);
    assert.equal(
      readFileSync(path.join(damaged, left[0]), 'utf8'),
      '{"on":tru',
    );
  });

  test('clearing keeps the answer and never reaches outside the folder', async () => {
    const dir = fresh();
    await turnUsageOn(dir);
    const outside = path.join(path.dirname(dir), 'settings.json');
    writeFileSync(outside, '{}');
    await clearUsageData(dir);
    assert.deepEqual(readdirSync(dir), [CONSENT_FILE]);
    assert.deepEqual(await readConsent(dir), { on: true, asked: true });
    assert.ok(existsSync(outside));
    // No folder is nothing to clear.
    await clearUsageData(fresh());
  });

  test('Erase All removes the folder, and the question is put again', async () => {
    const dir = fresh();
    await turnUsageOn(dir);
    fill(dir);
    const beside = path.join(path.dirname(dir), 'settings.json');
    writeFileSync(beside, '{}');
    await eraseUsage(dir);
    assert.ok(!existsSync(dir));
    assert.ok(existsSync(beside));
    assert.deepEqual(await readConsent(dir), { on: false, asked: false });
    assert.equal(await readInstallId(dir), null);
    // Erasing what isn't there is fine.
    await eraseUsage(dir);
  });
});

describe('the install id', () => {
  test('is a random UUID, different each time', async () => {
    const dir = fresh();
    const ids = new Set<string>();
    for (let i = 0; i < 20; i += 1) ids.add(await newInstallId(dir));
    assert.equal(ids.size, 20);
    for (const id of ids) assert.ok(isInstallId(id), id);
    assert.deepEqual(readdirSync(dir), [INSTALL_FILE]);
  });

  test('a file changed by hand never becomes what is sent', async () => {
    for (const text of [
      '',
      '{',
      'null',
      '{"id":"me@example.com"}',
      '{"id":"/Users/me/Documents"}',
      '{"id":"00000000-0000-1000-8000-000000000000"}',
      '{"id":"3F2504E0-4F89-41D3-9A0C-0305E82C3301"}',
      '{"id":"3f2504e0-4f89-41d3-9a0c-0305e82c3301 "}',
      '{"id":["3f2504e0-4f89-41d3-9a0c-0305e82c3301"]}',
    ]) {
      assert.equal(parseInstallId(text), null, text);
    }
    assert.equal(
      parseInstallId('{"id":"3f2504e0-4f89-41d3-9a0c-0305e82c3301"}'),
      '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    );
    const dir = fresh();
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, INSTALL_FILE), '{"id":"me@example.com"}');
    assert.equal(await readInstallId(dir), null);
    // Asked for one, a valid id replaces it.
    const id = await ensureInstallId(dir);
    assert.ok(isInstallId(id));
    assert.equal(await ensureInstallId(dir), id);
    assert.equal(await readInstallId(dir), id);
  });

  test('a maker that gives anything else is refused, and nothing is kept', async () => {
    const dir = fresh();
    await assert.rejects(newInstallId(dir, () => 'my-mac.local'));
    assert.ok(!existsSync(dir));
  });

  test('removing it leaves nothing', async () => {
    const dir = fresh();
    await newInstallId(dir);
    await removeInstallId(dir);
    assert.deepEqual(readdirSync(dir), []);
    await removeInstallId(dir);
  });
});
