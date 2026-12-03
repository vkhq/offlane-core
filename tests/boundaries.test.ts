// SPDX-License-Identifier: GPL-3.0-or-later
// The lint rules that keep the core's parts apart: Electron only under
// src/electron, nothing of Node, Electron or React in shared (the app's pages
// load it), and each tool to its own folder. Each rule is run on small files
// in a temporary copy of the project's layout, and each refusal is checked,
// not only the imports that are allowed.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = path.resolve(__dirname, '..');

type Case = { folder: string; from: string; refused: boolean };

const CASES: readonly Case[] = [
  // Electron, only under src/electron.
  { folder: 'src/electron', from: 'electron', refused: false },
  { folder: 'src/jobs', from: 'electron', refused: true },
  { folder: 'src/jobs', from: 'electron/main', refused: true },
  { folder: 'src/jobs', from: 'node:fs', refused: false },
  { folder: 'tests', from: 'electron', refused: true },
  { folder: 'scripts', from: 'electron', refused: true },
  // shared: no Electron, Node or React, and none of the core's own code.
  { folder: 'shared', from: 'electron', refused: true },
  { folder: 'shared', from: 'node:fs', refused: true },
  { folder: 'shared', from: 'fs', refused: true },
  { folder: 'shared', from: 'path', refused: true },
  { folder: 'shared', from: 'react', refused: true },
  { folder: 'shared', from: 'react-dom/client', refused: true },
  { folder: 'shared', from: '../src/jobs', refused: true },
  { folder: 'shared/core', from: '../../src/jobs/queue', refused: true },
  { folder: 'shared/core', from: '../types', refused: false },
  { folder: 'shared/core', from: './scopes', refused: false },
  // A tool: its own folder and the four files beside the groups.
  { folder: 'tools/video/compress', from: './options', refused: false },
  { folder: 'tools/video/compress', from: '../../backend', refused: false },
  { folder: 'tools/video/compress', from: '../../options', refused: false },
  { folder: 'tools/video/compress', from: '../../manifest', refused: false },
  { folder: 'tools/video/compress', from: '../../launch', refused: false },
  { folder: 'tools/video/compress', from: 'node:path', refused: false },
  { folder: 'tools/video/compress', from: '../trim/options', refused: true },
  { folder: 'tools/video/compress', from: './../trim/options', refused: true },
  {
    folder: 'tools/video/compress',
    from: '../../audio/convert/options',
    refused: true,
  },
  { folder: 'tools/video/compress', from: '../../ui', refused: true },
  { folder: 'tools/video/compress', from: '../../../src/jobs', refused: true },
  { folder: 'tools/video/compress', from: 'electron', refused: true },
];

/** The file each case is written to, relative to the temporary project. */
const fileOf = (index: number): string =>
  path.join(CASES[index].folder, `case${index}.ts`);

let project = '';
/** The files oxlint refused an import in, relative to the project. */
let refused = new Set<string>();

before(async () => {
  // realpath, as the temporary folder is reached through a link on macOS.
  project = await realpath(
    await mkdtemp(path.join(tmpdir(), 'offlane-boundaries-')),
  );
  const config = JSON.parse(
    await readFile(path.join(root, '.oxlintrc.json'), 'utf8'),
  ) as Record<string, unknown>;
  // The schema is named relative to the project, where node_modules is.
  delete config.$schema;
  await writeFile(path.join(project, '.oxlintrc.json'), JSON.stringify(config));
  for (const [index, { from }] of CASES.entries()) {
    const file = path.join(project, fileOf(index));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      `import { x } from '${from}';\nexport const y = x;\n`,
    );
  }
  const oxlint = path.join(root, 'node_modules', '.bin', 'oxlint');
  // oxlint exits with an error when it refuses anything, which is expected.
  const output = await run(oxlint, ['--format', 'json'], { cwd: project }).then(
    (done) => done.stdout,
    (error: { stdout?: string }) => {
      if (typeof error.stdout !== 'string' || error.stdout === '') throw error;
      return error.stdout;
    },
  );
  const report = JSON.parse(output) as {
    diagnostics: { code: string; severity: string; filename: string }[];
  };
  refused = new Set(
    report.diagnostics
      .filter(
        (diagnostic) =>
          diagnostic.severity === 'error' &&
          /no-restricted-imports|no-nodejs-modules/.test(diagnostic.code),
      )
      .map((diagnostic) => path.normalize(diagnostic.filename)),
  );
});

after(async () => {
  if (project) await rm(project, { recursive: true, force: true });
});

for (const [index, { folder, from, refused: expected }] of CASES.entries()) {
  test(`${folder} ${expected ? 'may not' : 'may'} import ${from}`, () => {
    assert.equal(refused.has(path.normalize(fileOf(index))), expected);
  });
}

/** Every source file under a folder of the project, by its path from it. */
function sourcesIn(folder: string): string[] {
  return readdirSync(path.join(root, folder), {
    recursive: true,
    encoding: 'utf8',
  })
    .filter((file) => /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(file))
    .map((file) => path.join(folder, file));
}

// The lint rule sees import statements only; Electron can also be reached
// with require() or import(), which are refused here instead.
test('nothing outside src/electron requires or imports Electron at run time', () => {
  const reached = /\b(require|import)\s*\(\s*['"]electron(\/[^'"]*)?['"]\s*\)/;
  const offenders = ['src', 'shared', 'tools', 'scripts']
    .flatMap(sourcesIn)
    .filter((file) => !file.startsWith(path.join('src', 'electron') + path.sep))
    .filter((file) =>
      reached.test(readFileSync(path.join(root, file), 'utf8')),
    );
  assert.deepEqual(offenders, []);
});
