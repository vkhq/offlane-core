// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  parseUsageConfig,
  readUsageConfig,
  USAGE_CONFIG_FILE,
} from '../../../src/usage/config';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'usage-config-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
/** A resources folder of its own, holding `text` as the file if given. */
function resources(text?: string): string {
  const dir = path.join(root, String((made += 1)));
  mkdirSync(dir);
  if (text !== undefined)
    writeFileSync(path.join(dir, USAGE_CONFIG_FILE), text);
  return dir;
}

const good = { v: 1, measurementId: 'G-TEST', apiSecret: 'test-secret' };
const file = (over: object = {}) =>
  JSON.stringify({ ...good, env: 'prod', ...over });

describe('where usage sharing sends to', () => {
  test('a whole file gives the id, the secret and which property', async () => {
    assert.deepEqual(await readUsageConfig(resources(file())), {
      measurementId: 'G-TEST',
      apiSecret: 'test-secret',
      env: 'prod',
    });
    assert.equal(
      (await readUsageConfig(resources(file({ env: 'dev' }))))?.env,
      'dev',
    );
    // Only what is known is kept: nothing extra rides along.
    assert.deepEqual(
      Object.keys(parseUsageConfig(file({ extra: '/Users/me' })) ?? {}),
      ['measurementId', 'apiSecret', 'env'],
    );
  });

  test('no file, or one that can’t be read, means not available', async () => {
    assert.equal(await readUsageConfig(resources()), null);
    assert.equal(await readUsageConfig(path.join(root, 'nowhere')), null);
    // A folder where the file should be.
    const dir = resources();
    mkdirSync(path.join(dir, USAGE_CONFIG_FILE));
    assert.equal(await readUsageConfig(dir), null);
    // A file this user may not read. Root reads anything, so only the
    // absence of a throw is checked there.
    const locked = resources(file());
    chmodSync(path.join(locked, USAGE_CONFIG_FILE), 0o000);
    const read = await readUsageConfig(locked);
    if (process.getuid?.() !== 0) assert.equal(read, null);
  });

  test('bad JSON, a wrong version or a bad env means not available', async () => {
    for (const text of [
      '',
      '{',
      'null',
      '[]',
      '"G-TEST"',
      `[${file()}]`,
      `${file()} trailing`,
      file({ v: 2 }),
      file({ v: '1' }),
      file({ v: undefined }),
      file({ env: 'staging' }),
      file({ env: 'PROD' }),
      file({ env: undefined }),
      file({ env: ['prod'] }),
      file({ measurementId: undefined }),
      file({ measurementId: '' }),
      file({ measurementId: 'UA-12345-1' }),
      file({ measurementId: 'G-TEST&debug=1' }),
      file({ measurementId: 7 }),
      file({ apiSecret: undefined }),
      file({ apiSecret: '' }),
      file({ apiSecret: 'two words' }),
      file({ apiSecret: 'line\nbreak' }),
      file({ apiSecret: 'x'.repeat(129) }),
      file({ apiSecret: { value: 'test-secret' } }),
      file({ pad: 'x'.repeat(5000) }),
    ]) {
      assert.equal(parseUsageConfig(text), null, text.slice(0, 80));
      assert.equal(await readUsageConfig(resources(text)), null);
    }
  });

  test('the secret is never in a thrown message, as nothing is thrown', async () => {
    // Node's own complaint about bad JSON quotes the text it was given,
    // which is why it must never get out.
    const broken = `{"v":1,"apiSecret":"test-secret",`;
    assert.throws(() => JSON.parse('test-secret'), /test-secret/);
    for (const text of [broken, `${broken}!`, `test-secret`, `${file()}}`]) {
      assert.doesNotThrow(() => parseUsageConfig(text));
      assert.equal(parseUsageConfig(text), null);
      assert.equal(await readUsageConfig(resources(text)), null);
    }
    // Nor is anything written to the log on the way.
    const logged: unknown[] = [];
    const real = { ...console };
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      console[level] = (...args: unknown[]) => void logged.push(...args);
    }
    try {
      await readUsageConfig(resources(file()));
      await readUsageConfig(resources(`${broken}!`));
      await readUsageConfig(resources());
    } finally {
      Object.assign(console, real);
    }
    assert.deepEqual(logged, []);
  });
});
