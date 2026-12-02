// The helper itself, as the app runs it: only on a Mac, and only where it
// has been built (scripts/build-helper.sh). Elsewhere these tests are
// skipped, saying why.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { HelperError, HelperRunner } from '../../../main/helper/run';
import { checkCapabilities } from '../../../shared/helper/checks';

const binary = path.resolve(
  __dirname,
  '../../../main/helper/bin/offlane-helper',
);
const skip =
  process.platform !== 'darwin'
    ? 'the helper runs only on macOS'
    : !existsSync(binary)
      ? 'the helper isn’t built here'
      : false;

describe('the Mac helper', { skip }, () => {
  const runner = new HelperRunner({ program: () => ({ file: binary }) });

  test('says what this Mac can do, in a shape main accepts', async () => {
    const answer = await runner.run('capabilities', {}, {});
    const checked = checkCapabilities(answer);
    assert.ok(checked);
    assert.match(checked.macos, /^\d+\.\d+\.\d+$/);
    // Vision's text recognition is on every Mac the app runs on.
    assert.equal(checked.text.available, true);
    assert.ok(checked.text.languages.includes('en-US'));
  });

  test('answers a command it can’t do yet with words, not a crash', async () => {
    await assert.rejects(
      runner.run('count-tokens', { text: 'hello' }, {}),
      (error: unknown) =>
        error instanceof HelperError && error.code === 'failed',
    );
  });
});
