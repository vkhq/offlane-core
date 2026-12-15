// SPDX-License-Identifier: GPL-3.0-or-later
// Toolkits a tool needs only for some of its files: told by the files'
// names, so a page, the launcher and the queue all ask for one only when
// such a file is there; and an option shown only for some files.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { toolkitsForFiles } from '../../shared/toolkits';
import { onlyFor, parseValues, select } from '../../shared/tools';
import { programToolkits } from '../../src/tools/queue';

describe('toolkits for some files', () => {
  const requiresFor = { documents: ['docx', 'xlsx'], media: ['mov'] };

  test('none for files that need none, or for no files', () => {
    assert.deepEqual(toolkitsForFiles(requiresFor, []), []);
    assert.deepEqual(toolkitsForFiles(requiresFor, ['Notes.md']), []);
    assert.deepEqual(toolkitsForFiles(undefined, ['Report.docx']), []);
  });

  test('each a file needs, once, in the order toolkits are listed', () => {
    assert.deepEqual(
      toolkitsForFiles(requiresFor, [
        '/Users/me/Clip.MOV',
        'Report.docx',
        'Sums.xlsx',
        'Notes.md',
      ]),
      ['media', 'documents'],
    );
  });

  test('by the last extension alone, whatever the folder is called', () => {
    assert.deepEqual(toolkitsForFiles(requiresFor, ['/a.docx/Notes']), []);
    assert.deepEqual(toolkitsForFiles(requiresFor, ['Report.docx.md']), []);
    assert.deepEqual(toolkitsForFiles(requiresFor, ['docx']), []);
    assert.deepEqual(toolkitsForFiles(requiresFor, ['.docx']), ['documents']);
  });

  test('a handler’s programs, as the launcher asks before a run', () => {
    const options = { from: select('From', ['Full', 'Preview']) };
    const handler = {
      options,
      programs: (values: Record<string, unknown>, inputs: readonly string[]) =>
        inputs.some((name) => name.endsWith('.docx')) && values.from === 'Full'
          ? [
              { toolkit: 'documents' as const, name: 'office-convert' },
              { toolkit: 'documents' as const, name: 'another' },
            ]
          : [],
    };
    assert.deepEqual(programToolkits(handler, ['A.docx']), ['documents']);
    assert.deepEqual(programToolkits(handler, ['A.md']), []);
    assert.deepEqual(programToolkits({ options }, ['A.docx']), []);
  });
});

describe('an option for some files only', () => {
  test('says which, and its value is checked as any other', () => {
    const options = {
      paper: onlyFor(select('Paper Size', ['Mac’s Default', 'A4']), ['md']),
    };
    assert.deepEqual(options.paper.onlyFor, ['md']);
    assert.equal(parseValues(options, { paper: 'A4' }).paper, 'A4');
    assert.equal(parseValues(options, { paper: 'A3' }).paper, 'Mac’s Default');
  });
});
