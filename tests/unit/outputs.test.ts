import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  MAX_OUTPUTS,
  Outputs,
  SUGGESTED_OUTPUTS,
} from '../../main/launcher/service/providers/outputs';
import {
  checkRunRequest,
  describeActions,
} from '../../shared/launcher/commands';
import { parseScope } from '../../shared/launcher/query';

const dir = mkdtempSync(path.join(tmpdir(), 'launcher-outputs-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Makes files, the first the oldest. */
const make = (...names: string[]) =>
  names.map((name, index) => {
    const file = path.join(dir, name);
    writeFileSync(file, 'x');
    utimesSync(file, 1000 + index, 1000 + index);
    return file;
  });
const titles = (items: { title: string }[]) => items.map(({ title }) => title);

describe('parseScope', () => {
  test('a letter and a space pick what to search', () => {
    assert.deepEqual(parseScope('o '), { scope: 'outputs', text: '' });
    assert.deepEqual(parseScope('f my file'), {
      scope: 'files',
      text: 'my file',
    });
    assert.deepEqual(parseScope('A saf'), { scope: 'apps', text: 'saf' });
  });

  test('anything else searches everything, as typed', () => {
    for (const query of ['', 'o', 'of', 'old file', 'x y', ' o gif', 'oo x']) {
      assert.deepEqual(parseScope(query), { scope: null, text: query });
    }
  });
});

describe('Outputs', () => {
  test('the newest first, and only a few before anything is typed', () => {
    const files = make('a.gif', 'b.mp4', 'c.png', 'd.pdf');
    const outputs = new Outputs(() => files, dir);
    assert.deepEqual(titles(outputs.suggested()), ['d.pdf', 'c.png', 'b.mp4']);
    assert.equal(outputs.suggested().length, SUGGESTED_OUTPUTS);
    assert.deepEqual(titles(outputs.search('')), [
      'd.pdf',
      'c.png',
      'b.mp4',
      'a.gif',
    ]);
    const [item] = outputs.search('gif');
    assert.deepEqual(item, {
      id: `output:${files[0]}`,
      source: 'output',
      title: 'a.gif',
      subtitle: '~',
      kind: 'image',
      actions: [
        'open',
        'reveal',
        'quick-look',
        'copy-file',
        'copy-path',
        'copy-name',
        'trash',
      ],
    });
    assert.deepEqual(outputs.search('zzz'), []);
  });

  test(`at most ${MAX_OUTPUTS}, and none that are gone`, () => {
    const files = make(...Array.from({ length: 30 }, (_, i) => `n${i}.gif`));
    const outputs = new Outputs(
      () => [...files, path.join(dir, 'gone.gif'), dir],
      dir,
    );
    const found = titles(outputs.search(''));
    assert.equal(found.length, MAX_OUTPUTS);
    assert.equal(found[0], 'n29.gif');
  });

  test('one made since the last look is found on the next show', () => {
    const files = make('first.gif');
    const outputs = new Outputs(() => files, dir);
    outputs.suggested(); // As the page does when it loads, still hidden.
    files.push(...make('newer.gif'));
    outputs.refresh();
    assert.ok(titles(outputs.suggested()).includes('newer.gif'));
  });

  test('looked up once a show; only those handed out are known', () => {
    let looks = 0;
    const files = make('one.gif', 'two.gif');
    const outputs = new Outputs(() => {
      looks += 1;
      return files;
    }, dir);
    const id = `output:${files[0]}`;
    assert.equal(outputs.has(id), false);
    outputs.search('one');
    outputs.search('');
    assert.equal(looks, 1);
    assert.equal(outputs.lookup(id)?.path, files[0]);
    outputs.forget(id);
    assert.equal(outputs.has(id), false);
    outputs.search('');
    outputs.clear();
    assert.equal(outputs.has(id), false);
    outputs.suggested();
    assert.equal(looks, 3);
  });
});

test('an output has a file’s actions, with the tools that take it', () => {
  const id = 'output:/Users/me/a.gif';
  const known = new Set([id]);
  const toolIds = new Set(['compress-images']);
  assert.deepEqual(
    checkRunRequest(
      {
        itemId: id,
        action: 'open-in-tool',
        toolId: 'compress-images',
        query: '',
      },
      toolIds,
      known,
    ),
    {
      kind: 'file',
      itemId: id,
      action: 'open-in-tool',
      query: '',
      inTool: 'compress-images',
    },
  );
  assert.equal(
    checkRunRequest({ itemId: id, action: 'open', query: '' }, toolIds),
    null,
  );
  assert.equal(
    describeActions({ kind: 'file', itemId: id }, [
      { id: 'compress-images', name: 'Compress Images' },
    ]).find(({ group }) => group === 'tools')?.title,
    'Open in Compress Images',
  );
});
