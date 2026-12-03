// SPDX-License-Identifier: GPL-3.0-or-later
// Builds dist/, the part of the package the app runs: the core bundled into
// CommonJS files that the app's own Electron binary loads from inside its
// signed archive. Native parts are not built here; the macOS job of the
// release workflow builds them and puts them in dist/native/ afterwards.

import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

import { build, type BuildOptions } from 'esbuild';

/** One file the app loads, and the source it is bundled from. */
export type Entry = { from: string; to: string };

/**
 * What dist/ is made of. An entry whose source doesn't exist yet is left out,
 * so the package can be built before all of the core is in this repository.
 */
export const ENTRIES: readonly Entry[] = [
  { from: 'src/index.ts', to: 'core.js' },
];

/**
 * Electron is supplied at run time by the binary that loads the core, so it
 * is never bundled: a copy inside dist/ would not be the running Electron.
 */
export const EXTERNALS: readonly string[] = ['electron'];

/** The esbuild settings for one entry, kept apart so a test can read them. */
export function bundleOptions(root: string, entry: Entry): BuildOptions {
  const dist = path.join(root, 'dist');
  const outfile = path.resolve(dist, entry.to);
  // An entry's output must stay in dist/, which is all the package ships and
  // all this script ever deletes.
  if (!outfile.startsWith(dist + path.sep)) {
    throw new Error(`Output outside dist: ${entry.to}`);
  }
  return {
    absWorkingDir: root,
    entryPoints: [path.join(root, entry.from)],
    outfile,
    bundle: true,
    platform: 'node',
    // The Node inside the oldest Electron the app ships with.
    target: 'node22',
    format: 'cjs',
    external: [...EXTERNALS],
    sourcemap: 'linked',
    logLevel: 'warning',
  };
}

async function main(): Promise<void> {
  const root = path.resolve(__dirname, '..');
  const dist = path.join(root, 'dist');
  // Start empty, so nothing from an older build ends up in the package.
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });
  const present = ENTRIES.filter((entry) =>
    existsSync(path.join(root, entry.from)),
  );
  for (const entry of present) {
    await build(bundleOptions(root, entry));
  }
  console.log(
    present.length > 0
      ? `Built ${present.map((entry) => entry.to).join(', ')} in dist.`
      : 'Nothing to bundle yet: dist is empty.',
  );
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
