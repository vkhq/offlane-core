// SPDX-License-Identifier: GPL-3.0-or-later
// The release workflow can be called by another workflow with a tag, and a
// tag pushed by hand still starts it. A workflow that pushes a tag with its
// own token starts nothing, so it calls this one instead and relies on what
// is checked here. The checks read the file's text: no YAML parser is a
// dependency, and GitHub itself is what runs it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

const workflows = path.resolve(__dirname, '..', '..', '.github', 'workflows');
const read = (name: string) => readFileSync(path.join(workflows, name), 'utf8');

// The expression that checks out the given tag, or the run's own commit when
// no tag was given, as on a pushed tag.
const TAG_REF =
  "${{ inputs.tag && format('refs/tags/{0}', inputs.tag) || '' }}";

// The lines of the block that starts at a line equal to `header`, up to the
// next line indented no deeper than it.
const blockOf = (text: string, header: string): string[] => {
  const lines = text.split('\n');
  const start = lines.indexOf(header);
  assert.notEqual(start, -1, `no line ${JSON.stringify(header)}`);
  const indent = header.length - header.trimStart().length;
  const block = [header];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && line.length - line.trimStart().length <= indent)
      break;
    block.push(line);
  }
  return block;
};

describe('the release workflow', () => {
  const release = read('release.yml');
  const on = blockOf(release, 'on:').join('\n');

  test('still starts on a pushed tag', () => {
    assert.match(on, /\n {2}push:\n {4}tags: \['v\*'\]\n/);
  });

  test('can be called with a tag it requires', () => {
    const call = blockOf(release, '  workflow_call:').join('\n');
    assert.match(call, /\n {6}tag:\n/);
    assert.match(
      blockOf(release, '      tag:').join('\n'),
      /\n {8}type: string\n {8}required: true$/,
    );
  });

  test('takes the dispatch token from a caller, without needing it', () => {
    const secret = blockOf(release, '      OFFLANE_APP_DISPATCH_TOKEN:').join(
      '\n',
    );
    assert.match(secret, /required: false/);
  });

  test('releases the given tag, or the pushed one', () => {
    const job = blockOf(release, '  release:').join('\n');
    assert.ok(
      job.includes('      TAG: ${{ inputs.tag || github.ref_name }}\n'),
    );
    assert.ok(job.includes(`          ref: ${TAG_REF}\n`));
    assert.ok(job.includes('--verify-tag'));
    assert.ok(job.includes('- name: Tell offlane-app'));
  });

  test('checks and builds the native parts from that same tag', () => {
    for (const job of ['  checks:', '  native:']) {
      const block = blockOf(release, job).join('\n');
      assert.ok(block.includes(`      ref: ${TAG_REF}\n`), job.trim());
    }
  });

  test('never writes a given tag into a script', () => {
    for (const line of release.split('\n')) {
      if (!line.includes('inputs.')) continue;
      assert.match(line, /^\s+(TAG|ref): \$\{\{ /, line.trim());
    }
  });
});

describe('the workflows it calls', () => {
  for (const name of ['checks.yml', 'native.yml']) {
    test(`${name} checks out the ref it is given, or the run's own`, () => {
      const text = read(name);
      const input = blockOf(text, '      ref:').join('\n');
      assert.match(input, /type: string\n {8}required: false\n {8}default: ''/);
      assert.ok(text.includes('          ref: ${{ inputs.ref }}\n'));
    });
  }
});
