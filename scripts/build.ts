// SPDX-License-Identifier: GPL-3.0-or-later
// Builds dist/, the part of the package the app runs: the core and its
// workers bundled into CommonJS files that the app's own Electron binary
// loads from inside its signed archive, the files they read beside them
// (the PDF engine and its WebAssembly, the fonts PDF text and subtitles are
// written in), the types a program loading the core is written against, and
// features.json, the list of what Offlane can do.
// Native parts are not built here; the macOS job of the release workflow
// builds them and puts them in dist/native/ afterwards.

import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { build, type BuildOptions, type Plugin } from 'esbuild';
import ts from 'typescript';

import {
  BUILT_CHARACTERS,
  NAMES_FILES,
} from '../src/launcher/features/characterNames';
import { coreFeatureSources, featureList, featuresJson } from '../src/features';
import { asciiPlugin } from './ascii';
import { BUILT_ENGINE } from '../src/pdf/worker/engine';
import { BUILT_FONTS, FONT_FILES } from '../src/pdf/worker/fonts';

/** One file the app loads, and the source it is bundled from. `coreBeside`:
 *  the core it uses is core.js beside it, loaded at run time, rather than a
 *  copy bundled into it. `program`: run by name as one of the package's
 *  `bin`, so it starts with the line that says Node runs it. */
export type Entry = {
  from: string;
  to: string;
  coreBeside?: true;
  program?: true;
};

/** The source of core.js. */
export const CORE_SOURCE = 'src/index.ts';

/**
 * What dist/ is made of: the core, and each worker it starts by its file
 * name beside it (pdf/pool.ts, images/pool.ts, sheets/run.ts, compose.ts,
 * launcher/fileIndex/client.ts, folder/writer.ts), so those names
 * must not change here alone. Workers end in .cjs, so they load as CommonJS
 * whatever the package around them says.
 */
export const ENTRIES: readonly Entry[] = [
  { from: CORE_SOURCE, to: 'core.js' },
  // The core as its own process, what the app's binary runs with --core.
  { from: 'src/main.ts', to: 'main.js', coreBeside: true },
  // What a TypeScript client connects to the core with, as offlane-core/client.
  { from: 'src/client/client.ts', to: 'client.js' },
  { from: 'src/pdf/worker/index.ts', to: 'pdf-worker.cjs' },
  { from: 'src/images/worker.ts', to: 'image-worker.cjs' },
  // The spreadsheet worker, the only file the document converter for
  // spreadsheets is bundled into, so the core never loads it.
  { from: 'src/sheets/worker.ts', to: 'sheet-worker.cjs' },
  {
    from: 'src/engines/translationWorkerMain.ts',
    to: 'translation-worker.cjs',
  },
  // The document converter's worker (engines/pandoc.ts, through
  // compose.ts).
  { from: 'src/engines/pandocWorkerMain.ts', to: 'pandoc-worker.cjs' },
  // The file index's own process (launcher/fileIndex/client.ts).
  { from: 'src/launcher/fileIndex/process.ts', to: 'file-index-worker.cjs' },
  // The thread the Offlane folder is written from (folder/writer.ts).
  { from: 'src/folder/writerThread.ts', to: 'folder-writer.cjs' },
  // The launcher's test server, for launchers to be tested against: plain
  // Node, with the core and its fixtures bundled in and no Electron.
  {
    from: 'src/launcher/testServer.ts',
    to: 'launcher-test-server.js',
    program: true,
  },
];

/**
 * What is never bundled. Electron is supplied at run time by the binary
 * that loads the core: a copy inside dist/ would not be the running
 * Electron. sharp is native and built for each Mac, so it is loaded from
 * the package's own dependency where it is installed. The PDF engine is
 * ESM that waits for its WebAssembly at load, so it is copied whole beside
 * the bundle instead (see ASSETS) and loaded from there.
 */
export const EXTERNALS: readonly string[] = ['electron', 'sharp', 'mupdf'];

/** A file copied into dist/: from a path under the project's root, to a
 *  path under dist/. */
export type Asset = { from: string; to: string };

const fontPackage = 'node_modules/@fontsource-variable/noto-sans';

/** Where the names of characters are kept, a file for each language. */
const characterData = 'shared/launcher/characters/data';

/** The files the bundles read from beside themselves, with their licences. */
export const ASSETS: readonly Asset[] = [
  ...['mupdf.js', 'mupdf-wasm.js', 'mupdf-wasm.wasm'].map((file) => ({
    from: `node_modules/mupdf/dist/${file}`,
    to: `${BUILT_ENGINE}/${file}`,
  })),
  { from: 'node_modules/mupdf/LICENSE', to: `${BUILT_ENGINE}/LICENSE` },
  ...FONT_FILES.map((file) => ({
    from: `${fontPackage}/files/${file}`,
    to: `${BUILT_FONTS}/${file}`,
  })),
  { from: `${fontPackage}/LICENSE`, to: `${BUILT_FONTS}/LICENSE` },
  // English is bundled; a Mac reads the one or two others it needs.
  ...NAMES_FILES.map((language) => ({
    from: `${characterData}/${language}.json`,
    to: `${BUILT_CHARACTERS}/${language}.json`,
  })),
  {
    from: `${characterData}/UNICODE-LICENSE.txt`,
    to: `${BUILT_CHARACTERS}/UNICODE-LICENSE.txt`,
  },
];

/** The engine's files are ESM; this, beside them, tells Node so. */
const ENGINE_PACKAGE = { type: 'module' };

/** Where the types of core.js go, and the file beside it that names them. */
export const TYPES_DIR = 'types';
export const CORE_TYPES = 'core.d.ts';

/** The file beside client.js that names its types. */
export const CLIENT_TYPES = 'client.d.ts';

/** The list of what Offlane can do (see src/features.ts), which a
 *  release carries so its documentation can be checked against it. */
export const FEATURES = 'features.json';

/** The file beside main.js that names its types. */
export const MAIN_TYPES = 'main.d.ts';

/** `to` inside `dist`, or a throw: the build writes nowhere else, and dist/
 *  is all the package ships and all this script ever deletes. */
export function insideDist(dist: string, to: string): string {
  const file = path.resolve(dist, to);
  if (!file.startsWith(dist + path.sep)) {
    throw new Error(`Output outside dist: ${to}`);
  }
  return file;
}

/**
 * Whether the bundles are an official build (see shared/brand.ts): only when
 * the release workflow sets OFFLANE_OFFICIAL_BUILD=1. Fixed in the bundle,
 * so setting the variable where the core runs changes nothing.
 */
export const officialBuild = (env: NodeJS.ProcessEnv): boolean =>
  env.OFFLANE_OFFICIAL_BUILD === '1';

/**
 * Leaves every import of the core's own entry to core.js beside the bundle,
 * so an entry that runs the core doesn't carry a second copy of it: twice
 * the size, and two of every part the core keeps once.
 */
export function coreBesidePlugin(root: string): Plugin {
  const core = path.join(root, CORE_SOURCE).replace(/\.ts$/, '');
  return {
    name: 'core-beside',
    setup(build) {
      build.onResolve({ filter: /^\.\.?\/(.*\/)?index(\.ts)?$/ }, (args) =>
        path.resolve(args.resolveDir, args.path).replace(/\.ts$/, '') === core
          ? { path: './core.js', external: true }
          : undefined,
      );
    },
  };
}

/** The zip reader's file that reads a zip's bytes from an open file. */
const ZIP_SLICER = /\/node_modules\/fd-slicer\/index\.js$/;

/** How that file makes room for what it reads, and how it does once built. */
const OLD_BUFFER = 'new Buffer(toRead)';
const NEW_BUFFER = 'Buffer.alloc(toRead)';

/**
 * The zip reader's source with its one `new Buffer(size)` written as
 * `Buffer.alloc(size)`, which gives the same zeroed bytes. Node warns of
 * the old form (DEP0005) in any code outside node_modules, which is where
 * a bundle puts the reader, so every core and worker that opened a zip
 * wrote that warning to the log. A source without exactly that one call
 * throws: a reader that changed is looked at again, not built unnoticed.
 */
export function withoutOldBuffer(source: string): string {
  const parts = source.split(OLD_BUFFER);
  if (parts.length !== 2 || /\bnew Buffer\(/.test(parts.join(''))) {
    throw new Error('The zip reader no longer makes its buffer as expected.');
  }
  return parts.join(NEW_BUFFER);
}

/** Bundles the zip reader without its deprecated call (see above). */
export function zipBufferPlugin(): Plugin {
  return {
    name: 'zip-buffer',
    setup(build) {
      build.onLoad({ filter: ZIP_SLICER }, async (args) => ({
        contents: withoutOldBuffer(await readFile(args.path, 'utf8')),
        loader: 'js',
      }));
    },
  };
}

/** The esbuild settings for one entry, kept apart so a test can read them. */
export function bundleOptions(
  root: string,
  entry: Entry,
  dist: string = path.join(root, 'dist'),
  env: NodeJS.ProcessEnv = process.env,
): BuildOptions {
  return {
    absWorkingDir: root,
    entryPoints: [path.join(root, entry.from)],
    outfile: insideDist(dist, entry.to),
    bundle: true,
    platform: 'node',
    // The Node inside the oldest Electron the app ships with.
    target: 'node22',
    format: 'cjs',
    external: [...EXTERNALS],
    define: {
      __OFFLANE_OFFICIAL_BUILD__: officialBuild(env) ? 'true' : 'false',
    },
    // Smaller, and all ASCII (see scripts/ascii.ts): the core runs all day,
    // and V8 holds its whole text for as long as it does. Names are kept,
    // so a stack trace in the log still names each function it passed
    // through, and nothing that reads a function's or a class's name sees
    // another.
    minifyWhitespace: true,
    minifySyntax: true,
    charset: 'ascii',
    // A licence written in a comment stays, at the end of its bundle.
    legalComments: 'eof',
    sourcemap: 'linked',
    // The ASCII plugin writes each file once it is done with it.
    write: false,
    logLevel: 'warning',
    plugins: [
      ...(entry.coreBeside ? [coreBesidePlugin(root)] : []),
      zipBufferPlugin(),
      asciiPlugin(),
    ],
    ...(entry.program && { banner: { js: '#!/usr/bin/env node' } }),
  };
}

/**
 * Where the build of the types starts. The constant the bundler fills in
 * is declared on its own, beside shared/, and the types of a package that
 * carries none (markdown-it) beside src/: a declaration file is seen only
 * when it is named here, not by the files that import its module.
 */
export const TYPE_ROOTS = [
  'src/index.ts',
  'src/client/client.ts',
  'src/main.ts',
  'shared/env.d.ts',
  'src/markdown-it.d.ts',
];

/** Writes the declarations of src/index.ts, src/client/client.ts,
 *  src/main.ts and all they reach into dist/types; dist/core.d.ts,
 *  dist/client.d.ts and dist/main.d.ts give them to core.js, client.js and
 *  main.js. */
function writeTypes(root: string, dist: string): void {
  const config = ts.getParsedCommandLineOfConfigFile(
    path.join(root, 'tsconfig.json'),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
  );
  if (!config) throw new Error('tsconfig.json could not be read.');
  const program = ts.createProgram(
    TYPE_ROOTS.map((file) => path.join(root, file)),
    {
      ...config.options,
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: true,
      rootDir: root,
      outDir: insideDist(dist, TYPES_DIR),
    },
  );
  const emitted = program.emit();
  const problems = [
    ...ts.getPreEmitDiagnostics(program),
    ...emitted.diagnostics,
  ].filter((problem) => problem.category === ts.DiagnosticCategory.Error);
  // TypeScript says it skipped the emit whenever a JSON file (the version,
  // from package.json) has no declaration to write, so what was meant to be
  // written is looked for instead.
  const written = [
    ['src', 'index.d.ts'],
    ['src', 'client', 'client.d.ts'],
    ['src', 'main.d.ts'],
  ].every((parts) =>
    existsSync(insideDist(dist, path.join(TYPES_DIR, ...parts))),
  );
  if (problems.length > 0 || !written) {
    throw new Error(
      ts.formatDiagnostics(problems, {
        getCanonicalFileName: (name) => name,
        getCurrentDirectory: () => root,
        getNewLine: () => '\n',
      }) || 'The types were not written.',
    );
  }
}

/** Builds the whole of dist/ for the project at `root`, into `dist`. */
export async function buildCore(
  root: string,
  dist: string = path.join(root, 'dist'),
): Promise<void> {
  // Start empty, so nothing from an older build ends up in the package.
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });
  for (const entry of ENTRIES) {
    await build(bundleOptions(root, entry, dist));
  }
  for (const asset of ASSETS) {
    const to = insideDist(dist, asset.to);
    await mkdir(path.dirname(to), { recursive: true });
    await copyFile(path.join(root, asset.from), to);
  }
  await writeFile(
    insideDist(dist, path.join(BUILT_ENGINE, 'package.json')),
    `${JSON.stringify(ENGINE_PACKAGE)}\n`,
  );
  writeTypes(root, dist);
  await writeFile(
    insideDist(dist, CORE_TYPES),
    `export * from './${TYPES_DIR}/src/index';\n`,
  );
  await writeFile(
    insideDist(dist, CLIENT_TYPES),
    `export * from './${TYPES_DIR}/src/client/client';\n`,
  );
  await writeFile(
    insideDist(dist, MAIN_TYPES),
    `export * from './${TYPES_DIR}/src/main';\n`,
  );
  await writeFile(
    insideDist(dist, FEATURES),
    featuresJson(featureList(coreFeatureSources())),
  );
}

async function main(): Promise<void> {
  const root = path.resolve(__dirname, '..');
  const missing = ENTRIES.filter(
    (entry) => !existsSync(path.join(root, entry.from)),
  );
  if (missing.length > 0) {
    throw new Error(
      `Missing: ${missing.map((entry) => entry.from).join(', ')}`,
    );
  }
  await buildCore(root);
  console.log(
    `Built ${ENTRIES.map((entry) => entry.to).join(', ')} and their files in dist.`,
  );
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
