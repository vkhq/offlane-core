// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { options as compressOptions } from '../../tools/pdf/compress-pdf/options';
import { options as pictureOptions } from '../../tools/pdf/pdf-to-images/options';

const root = path.resolve('src/tools/pdf');

/** The form a PDF tool's page gives itself as a later step, as written. */
function stepForm(tool: string): string | null {
  const page = readFileSync(path.join(root, tool, 'page.tsx'), 'utf8');
  const at = page.indexOf('withStep(');
  if (at < 0) return null;
  return page.slice(at, page.indexOf('\n});', at));
}

describe('PDF tools as a later step', () => {
  test('only Compress PDF and PDF to Images run as one; others open a tab', () => {
    const stepped = readdirSync(root)
      .filter((tool) => stepForm(tool) !== null)
      .sort();
    assert.deepEqual(stepped, ['compress-pdf', 'pdf-to-images']);
  });

  test('their forms use the tool’s own options, and ask for no password', () => {
    const own = {
      'compress-pdf': compressOptions,
      'pdf-to-images': pictureOptions,
    };
    for (const [tool, options] of Object.entries(own)) {
      const form = stepForm(tool) ?? '';
      const used = [...form.matchAll(/options\.(\w+)/g)].map(
        (match) => match[1],
      );
      assert.ok(used.length > 0, tool);
      for (const key of used) assert.ok(key in options, `${tool}: ${key}`);
      assert.doesNotMatch(form, /password/, tool);
    }
  });
});
