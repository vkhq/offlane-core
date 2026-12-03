// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  MAX_KEYS,
  MAX_TOOLS,
  ToolSettings,
} from '../../main/storage/tool-settings';
import type { Launch } from '../../shared/launcher/launch';
import {
  defineOptions,
  editorValue,
  file,
  pageRange,
  password,
  quality,
  select,
  time,
  toggle,
} from '../../shared/tools';
import { loadTools } from './toolLaunches';

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tool-settings-')));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const newFile = () => path.join(dir, `tool-settings-${++n}.json`);

const options = defineOptions({
  quality: quality(),
  format: select('Format', ['MP3', 'WAV']),
  loud: toggle('Loud'),
  secret: password('Password'),
  pages: pageRange(),
  start: time('Start', 0),
  left: editorValue('Left'),
  attached: file('Subtitles', '.srt'),
});
const launch: Launch = {
  kind: 'instant',
  action: 'Compress',
  words: { doing: 'Compressing', done: 'Compressed' },
  // As a launch.ts that got it wrong would: most of these are refused.
  remember: ['quality', 'loud', 'secret', 'pages', 'start', 'left', 'attached'],
};
const deps = {
  launchOf: (id: string) => (id.startsWith('t') ? launch : undefined),
  optionsOf: (id: string) => (id.startsWith('t') ? options : undefined),
};

describe('a tool’s settings', () => {
  test('are what it remembers, of what it last ran with', () => {
    const file = newFile();
    const kept = new ToolSettings(file, deps);
    kept.note('tool', {
      quality: 60,
      loud: true,
      format: 'WAV',
      nope: 1,
      secret: 'hunter2',
      pages: '1-3',
      start: 12,
      left: 40,
      attached: '/Users/me/a.srt',
    });
    assert.deepEqual(kept.get('tool'), { quality: 60, loud: true });
    kept.flush();
    const text = readFileSync(file, 'utf8');
    for (const never of ['hunter2', '1-3', '/Users', 'WAV', 'nope']) {
      assert.ok(!text.includes(never), never);
    }
    assert.deepEqual(new ToolSettings(file, deps).get('tool'), {
      quality: 60,
      loud: true,
    });
  });

  test('a value its options don’t take is left out, not defaulted', () => {
    const kept = new ToolSettings(newFile(), deps);
    kept.note('tool', { quality: 'high', loud: 'yes' });
    assert.equal(kept.get('tool'), undefined);
    // A slider is a share: nothing else is kept of it.
    for (const quality of [-5, 101, 1e9]) {
      kept.note('tool', { quality });
      assert.equal(kept.get('tool'), undefined, String(quality));
    }
    kept.note('tool', { quality: 70 });
    assert.deepEqual(kept.get('tool'), { quality: 70 });
    kept.flush();
  });

  test('a tool without a launch, or not one at all, keeps nothing', () => {
    const kept = new ToolSettings(newFile(), deps);
    for (const toolId of ['other', '../x', 'Tool', '', 5, null]) {
      kept.note(toolId, { quality: 10 });
    }
    kept.flush();
    assert.equal(kept.get('other'), undefined);
  });

  test('a corrupt or old file starts fresh', () => {
    for (const text of [
      '{',
      'null',
      '[]',
      JSON.stringify({ v: 2, tools: { tool: { quality: 5 } } }),
      JSON.stringify({ v: 1, tools: [] }),
    ]) {
      const file = newFile();
      writeFileSync(file, text);
      assert.equal(new ToolSettings(file, deps).get('tool'), undefined, text);
    }
  });

  test('what was changed by hand is checked as it is read', () => {
    const file = newFile();
    writeFileSync(
      file,
      JSON.stringify({
        v: 1,
        tools: {
          tool: {
            quality: 55,
            secret: 'x',
            __proto__: 1,
            loud: { evil: true },
            format: 'a'.repeat(500),
          },
          '../../etc': { quality: 1 },
          tmany: Object.fromEntries(
            Array.from({ length: 40 }, (_, at) => [`k${at}`, at]),
          ),
        },
      }),
    );
    const kept = new ToolSettings(file, deps);
    assert.deepEqual(kept.get('tool'), { quality: 55 });
    kept.note('tool', { quality: 50 });
    kept.flush();
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(saved.tools).sort(), ['tmany', 'tool']);
    assert.ok(Object.keys(saved.tools.tmany).length <= MAX_KEYS);
  });

  test('so many tools at most: those run longest ago go', () => {
    const file = newFile();
    const kept = new ToolSettings(file, deps);
    for (let at = 0; at <= MAX_TOOLS; at += 1) {
      kept.note(`t${at}`, { quality: at % 100 });
    }
    kept.flush();
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(Object.keys(saved.tools).length, MAX_TOOLS);
    assert.equal(kept.get('t0'), undefined);
    assert.deepEqual(kept.get(`t${MAX_TOOLS}`), { quality: MAX_TOOLS % 100 });
  });

  test('clearing forgets them all, at once', () => {
    const file = newFile();
    const kept = new ToolSettings(file, deps);
    kept.note('tool', { quality: 20 });
    kept.clear();
    assert.equal(kept.get('tool'), undefined);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      v: 1,
      tools: {},
    });
  });
});

test('no tool remembers what must never be kept', () => {
  for (const { id, launch: real, options: own } of loadTools()) {
    if (!real?.remember) continue;
    for (const key of real.remember) {
      const kind = own[key]?.kind;
      // A language from the Mac's own list is a choice too, checked
      // against that list each time.
      assert.ok(
        kind === 'select' ||
          kind === 'toggle' ||
          kind === 'slider' ||
          kind === 'macChoice',
        `${id}: ${key} (${kind})`,
      );
    }
  }
});
