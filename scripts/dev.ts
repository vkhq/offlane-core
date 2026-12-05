// SPDX-License-Identifier: GPL-3.0-or-later
// Keeps dist/ built while the core is being changed, for an app that runs a
// checkout of the core (the app's `npm run dev`). Builds dist/ whole once,
// as `npm run build` does, then rebuilds each bundle whenever a file it is
// made from changes: an edit, or a pull that brings changes in. After each
// round of rebuilds that all succeed it writes dist/.dev-build, which the
// app watches to restart the core and itself onto the new build.
//
// Native parts aren't built here (see scripts/build.ts): --native-from names
// a folder of them, such as the released package's dist/native, copied in
// after the first build so dist/ is whole. Types are written by the first
// build only; run `npm run build` again for them.
//
//   npm run dev -- [--native-from <folder>]

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, cp, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { context, type BuildContext, type Plugin } from 'esbuild';

import { buildCore, bundleOptions, ENTRIES, insideDist } from './build';

/** The file written after each good round, which the app watches. */
export const DEV_STAMP = '.dev-build';

/** How long after the last bundle finishes a round is taken as over. */
const SETTLE_MS = 400;

/** The programs among the native parts, made runnable once copied. */
const PROGRAMS = ['offlane-helper'];

/** The folder after --native-from, if given. */
export function nativeFrom(argv: readonly string[]): string | null {
  const at = argv.indexOf('--native-from');
  const folder = at >= 0 ? argv[at + 1] : undefined;
  return folder ? path.resolve(folder) : null;
}

async function copyNative(from: string, dist: string): Promise<void> {
  if (!existsSync(from)) {
    console.warn(`[core] No native parts at ${from}; dist/native stays empty.`);
    return;
  }
  const to = insideDist(dist, 'native');
  await cp(from, to, { recursive: true, dereference: true });
  for (const program of PROGRAMS) {
    const file = path.join(to, program);
    if (existsSync(file)) await chmod(file, 0o755);
  }
}

async function main(): Promise<void> {
  const root = path.resolve(__dirname, '..');
  const dist = path.join(root, 'dist');
  const native = nativeFrom(process.argv);

  const started = Date.now();
  await buildCore(root, dist);
  // dist/core-api.schema.json, as `npm run build` writes it after the build.
  const schema = spawnSync('npx', ['tsx', 'scripts/api-schema.ts'], {
    cwd: root,
    stdio: 'inherit',
  });
  if (schema.status !== 0)
    console.warn('[core] The API schema wasn’t written.');
  if (native) await copyNative(native, dist);
  console.log(`[core] Built dist/ in ${Date.now() - started} ms; watching.`);

  // Whether each bundle's last build failed, by its output file.
  const failed = new Map<string, boolean>();
  let round = 0;
  let settle: ReturnType<typeof setTimeout> | undefined;
  let first = true;

  const stamp = async () => {
    const broken = [...failed].filter(([, bad]) => bad).map(([to]) => to);
    if (broken.length > 0) {
      console.error(`[core] Not restarted: ${broken.join(', ')} failed.`);
      return;
    }
    round += 1;
    await writeFile(
      insideDist(dist, DEV_STAMP),
      `${JSON.stringify({ round, at: new Date().toISOString() })}\n`,
    );
    if (!first) console.log(`[core] Rebuilt (round ${round}).`);
    first = false;
  };

  const report = (to: string): Plugin => ({
    name: 'dev-report',
    setup(build) {
      build.onEnd((result) => {
        failed.set(to, result.errors.length > 0);
        clearTimeout(settle);
        settle = setTimeout(() => void stamp(), SETTLE_MS);
      });
    },
  });

  const contexts: BuildContext[] = [];
  for (const entry of ENTRIES) {
    const options = bundleOptions(root, entry, dist);
    contexts.push(
      await context({
        ...options,
        plugins: [...(options.plugins ?? []), report(entry.to)],
      }),
    );
  }
  // Each watch builds once as it starts, the same files buildCore just
  // wrote; that round's stamp tells the app the first build is ready.
  await Promise.all(contexts.map((ctx) => ctx.watch()));

  const stop = () => {
    void Promise.all(contexts.map((ctx) => ctx.dispose())).then(() =>
      process.exit(0),
    );
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
