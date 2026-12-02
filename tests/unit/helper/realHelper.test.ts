// The helper itself, as the app runs it: only on a Mac, and only where it
// has been built (scripts/build-helper.sh). Elsewhere these tests are
// skipped, saying why.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import sharp from 'sharp';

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

  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'helper-')));
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('reads the words in a picture, and where they are', async () => {
    const picture = path.join(dir, 'words.png');
    await sharp(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="200">' +
          '<rect width="800" height="200" fill="white"/>' +
          '<text x="40" y="120" font-family="Helvetica" font-size="72">Offline 2026</text>' +
          '</svg>',
      ),
    )
      .png()
      .toFile(picture);
    const { pages } = await runner.run(
      'recognize-text',
      { images: [picture], languages: 'auto' },
      {},
    );
    assert.equal(pages.length, 1);
    const words = pages[0].lines.map(({ text }) => text).join(' ');
    assert.match(words, /Offline\s*2026/);
    const [x, y, width, height] = pages[0].lines[0].box;
    // Near where it was drawn: left, in the middle band, from the top left.
    assert.ok(x < 0.2 && y > 0.2 && y < 0.7, `${x}, ${y}`);
    assert.ok(width > 0.3 && height > 0.1);
  });

  test('a picture it can’t open is said in words', async () => {
    await assert.rejects(
      runner.run(
        'recognize-text',
        { images: [path.join(dir, 'gone.png')], languages: 'auto' },
        {},
      ),
      (error: unknown) =>
        error instanceof HelperError && error.code === 'unreadable',
    );
  });

  const eagle = '/Library/User Pictures/Animals/Eagle.heic';
  test(
    'cuts the subject out of a photo, on a clear background',
    { skip: existsSync(eagle) ? false : 'no sample photo on this Mac' },
    async () => {
      const out = path.join(dir, 'eagle.png');
      const made = await runner.run(
        'lift-subject',
        { image: eagle, out, crop: false },
        {},
      );
      assert.equal(made.subjects, 1);
      const meta = await sharp(out).metadata();
      assert.equal(meta.hasAlpha, true);
      assert.equal(meta.width, made.width);
      // A corner is background: clear.
      const { data } = await sharp(out)
        .extract({ left: 0, top: 0, width: 1, height: 1 })
        .raw()
        .toBuffer({ resolveWithObject: true });
      assert.equal(data[3], 0);
    },
  );

  test('answers a command it can’t do yet with words, not a crash', async () => {
    await assert.rejects(
      runner.run('count-tokens', { text: 'hello' }, {}),
      (error: unknown) =>
        error instanceof HelperError && error.code === 'failed',
    );
  });
});
