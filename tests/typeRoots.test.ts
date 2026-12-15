// SPDX-License-Identifier: GPL-3.0-or-later
// The build of the types starts from the files it names, and a declaration
// file is seen only when it is one of them: a module's types declared
// anywhere else are missing there, though the type check of the whole
// repository finds them. So every file that declares a module, or a
// constant, for the code is named.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { TYPE_ROOTS } from '../scripts/build';

const root = path.join(__dirname, '..');

/** Every declaration file under `dir`, as a path from the repository. */
function declarations(dir: string): string[] {
  return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(
    (entry) => {
      const file = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) return declarations(file);
      return entry.name.endsWith('.d.ts') ? [file] : [];
    },
  );
}

describe('the build of the types', () => {
  test('names every declaration file the code has', () => {
    const found = [...declarations('src'), ...declarations('shared')];
    assert.ok(found.includes('src/markdown-it.d.ts'));
    for (const file of found) {
      assert.ok(TYPE_ROOTS.includes(file), `${file} isn’t a root`);
    }
  });

  test('names only files that are there', () => {
    for (const file of TYPE_ROOTS) {
      assert.ok(readFileSync(path.join(root, file), 'utf8').length > 0, file);
    }
  });

  test('sees markdown-it’s types from every file that imports it', () => {
    const importers = [
      'src/pdf/textDocuments.ts',
      'src/pdf/worker/markdown.ts',
    ];
    for (const file of importers) {
      assert.match(
        readFileSync(path.join(root, file), 'utf8'),
        /from 'markdown-it'/,
        file,
      );
      // Not by a directive of its own, which the build never needed.
      assert.doesNotMatch(
        readFileSync(path.join(root, file), 'utf8'),
        /<reference path=/,
        file,
      );
    }
  });
});
