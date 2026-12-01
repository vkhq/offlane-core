// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { ToolSettings } from '../../main/storage/tool-settings';
import type { Launch } from '../../shared/launcher/launch';
import {
  differsFromDefaults,
  resetValues,
  startingValues,
} from '../../shared/toolSettings';
import {
  defineOptions,
  editorValue,
  file,
  pageRange,
  password,
  quality,
  select,
  text,
  time,
  toggle,
} from '../../shared/tools';

const options = defineOptions({
  quality: quality(),
  format: select('Format', ['MP3', 'WAV']),
  loud: toggle('Loud'),
  secret: password('Password'),
  pages: pageRange(),
  start: time('Start', 0),
  left: editorValue('Left'),
  attached: file('Subtitles', '.srt'),
  name: text('Name'),
});

const defaults = startingValues(options, undefined, undefined);

describe('the values a tool’s page starts with', () => {
  test('the defaults, with nothing remembered or held', () => {
    assert.equal(defaults.format, 'MP3');
    assert.equal(defaults.loud, false);
  });

  test('what was last used wins over the defaults', () => {
    const values = startingValues(options, undefined, {
      format: 'WAV',
      quality: 40,
    });
    assert.equal(values.format, 'WAV');
    assert.equal(values.quality, 40);
    assert.equal(values.loud, defaults.loud);
  });

  test('what the tab holds wins over what was last used', () => {
    // A History session and a launcher's values are put in the tab as it
    // opens, so they win the same way.
    const values = startingValues(
      options,
      { format: 'MP3', quality: 90 },
      { format: 'WAV', quality: 40, loud: true },
    );
    assert.equal(values.format, 'MP3');
    assert.equal(values.quality, 90);
    // Not held: from what was last used.
    assert.equal(values.loud, true);
  });

  test('a password, a time, pages, a box, a file or a name never come back', () => {
    const values = startingValues(options, undefined, {
      secret: 'hunter2',
      pages: '1-3',
      start: 12,
      left: 5,
      attached: '/Users/me/a.srt',
      name: 'holiday',
    });
    for (const key of [
      'secret',
      'pages',
      'start',
      'left',
      'attached',
      'name',
    ]) {
      assert.equal(values[key], defaults[key], key);
    }
  });

  test('one the options no longer offer gives way to the default', () => {
    const values = startingValues(options, undefined, {
      format: 'FLAC',
      quality: 'loud' as unknown as number,
    });
    assert.equal(values.format, 'MP3');
    assert.equal(values.quality, defaults.quality);
  });

  test('a key the options don’t have is left out', () => {
    const values = startingValues(options, { gone: 1 }, { other: 2 });
    assert.ok(!('gone' in values) && !('other' in values));
  });
});

describe('Reset to Defaults', () => {
  test('is offered only while a setting differs from its default', () => {
    assert.equal(differsFromDefaults(options, defaults), false);
    assert.equal(
      differsFromDefaults(options, { ...defaults, format: 'WAV' }),
      true,
    );
    // What belongs to the file alone isn't the settings'.
    assert.equal(
      differsFromDefaults(options, { ...defaults, start: 30, name: 'x' }),
      false,
    );
  });

  test('puts back the settings, and keeps what is the file’s', () => {
    const reset = resetValues(options, {
      ...defaults,
      format: 'WAV',
      loud: true,
      start: 30,
      name: 'holiday',
    });
    assert.equal(reset.format, 'MP3');
    assert.equal(reset.loud, false);
    assert.equal(reset.start, 30);
    assert.equal(reset.name, 'holiday');
  });
});

describe('what a new page reads of what was last used', () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'starting-')));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const launch: Launch = {
    kind: 'instant',
    action: 'Compress',
    words: { doing: 'Compressing', done: 'Compressed' },
    remember: ['quality', 'format', 'attached', 'name'],
  };

  test('every tool’s, checked, and never a path or a name', () => {
    const file = path.join(dir, 'tool-settings.json');
    const kept = new ToolSettings(file, {
      launchOf: (id) => (id === 'other' ? undefined : launch),
      optionsOf: () => options,
    });
    kept.note('tool', {
      quality: 40,
      format: 'WAV',
      attached: '/Users/me/a.srt',
      name: 'holiday/one',
    });
    kept.note('other', { quality: 10 });
    assert.deepEqual(kept.all(), { tool: { quality: 40, format: 'WAV' } });
    kept.flush();
    assert.ok(!readFileSync(file, 'utf8').includes('/'));
  });
});
