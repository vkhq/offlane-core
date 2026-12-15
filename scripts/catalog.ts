// SPDX-License-Identifier: GPL-3.0-or-later
// Writes the tool catalogue from the folders in tools/: shared/tools/catalog.ts,
// every tool's manifest and options, which the app's pages read through the
// package; and src/tools/backends.ts, every tool's handler and launch, which
// only the core loads. Both are plain imports, so neither side has to search
// folders at run time, and a tool that is wrong stops the build here instead
// of being skipped quietly when Offlane starts.
//
//   npm run catalog            writes both files
//   npm run catalog -- --check fails if either is out of date

import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { externalToolNames } from '../shared/externalTools';
import type { FileKind } from '../shared/fileKinds';
import { HELPER_NEEDS } from '../shared/helper/reasons';
import { toolkitIds } from '../shared/toolkits';
import { groups } from '../tools/groups';

/** Where the two lists are written, from the project's root. */
export const CATALOG_FILE = 'shared/tools/catalog.ts';
export const BACKENDS_FILE = 'src/tools/backends.ts';

/** One tool's folder, as found on disk. */
export type FoundTool = {
  group: string;
  /** The folder's name, which must be the manifest's id. */
  folder: string;
  /** The manifest's default export, as loaded; anything, until checked. */
  manifest: unknown;
  /** Whether options.ts exports `options` (Download Video builds its own
   *  from what a link offers, so it has none). */
  hasOptions: boolean;
  hasHandler: boolean;
  hasLaunch: boolean;
};

/** A tool that passed every check: what the lists are written from. */
export type CheckedTool = Omit<FoundTool, 'manifest'> & { id: string };

/**
 * A route path, a folder's name and a key, so kept to plain words, each
 * starting with a letter: that keeps the names the lists import it by
 * apart (`a-1` and `a1` would both be `a1`).
 */
export const TOOL_ID = /^[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*$/;

const FILE_KINDS: Record<FileKind, true> = {
  video: true,
  audio: true,
  image: true,
  pdf: true,
  document: true,
  file: true,
};

/** Whether `value` is a list made only of words from `known`. */
const listOf = (value: unknown, known: readonly string[]) =>
  Array.isArray(value) &&
  value.every((item) => typeof item === 'string' && known.includes(item));

/** What is wrong with one manifest, in words; empty when nothing is. */
function manifestProblems(manifest: unknown): string[] {
  if (typeof manifest !== 'object' || manifest === null) {
    return ['its manifest.ts has no default export from defineTool'];
  }
  const fields = manifest as Record<string, unknown>;
  const problems: string[] = [];
  for (const key of ['id', 'name', 'description', 'icon']) {
    const value = fields[key];
    if (typeof value !== 'string' || value.trim() === '') {
      problems.push(`${key} must be words`);
    }
  }
  const lists: [string, readonly string[]][] = [
    ['accepts', Object.keys(FILE_KINDS)],
    ['requires', toolkitIds],
    ['needs', HELPER_NEEDS],
  ];
  for (const [key, known] of lists) {
    if (fields[key] !== undefined && !listOf(fields[key], known)) {
      problems.push(`${key} has a word Offlane doesn’t know`);
    }
  }
  const { requiresFor } = fields;
  if (
    requiresFor !== undefined &&
    !(
      typeof requiresFor === 'object' &&
      requiresFor !== null &&
      !Array.isArray(requiresFor) &&
      Object.entries(requiresFor).every(
        ([id, list]) =>
          (toolkitIds as readonly string[]).includes(id) &&
          Array.isArray(list) &&
          list.length > 0 &&
          list.every(
            (ext) => typeof ext === 'string' && /^[a-z0-9]{1,16}$/.test(ext),
          ),
      )
    )
  ) {
    problems.push(
      'requiresFor must name toolkits Offlane knows, each with lower-case extensions',
    );
  }
  const { keywords, enabledBy, extensions } = fields;
  if (
    extensions !== undefined &&
    !(
      Array.isArray(extensions) &&
      extensions.length > 0 &&
      extensions.every(
        (ext) => typeof ext === 'string' && /^[a-z0-9]{1,16}$/.test(ext),
      )
    )
  ) {
    problems.push('extensions must be lower-case extensions, without the dot');
  }
  if (
    keywords !== undefined &&
    !(
      Array.isArray(keywords) &&
      keywords.every((word) => typeof word === 'string')
    )
  ) {
    problems.push('keywords must be a list of words');
  }
  if (
    enabledBy !== undefined &&
    (typeof enabledBy !== 'string' ||
      !Object.hasOwn(externalToolNames, enabledBy))
  ) {
    problems.push('enabledBy names a program Offlane doesn’t know');
  }
  return problems;
}

/**
 * Checks every tool found, as Offlane used to when it started: the folder
 * is the id, the group is known, no id is used twice, and the manifest says
 * what it must. Throws with every problem at once, so one run of the build
 * lists them all; returns the tools in the order the lists use.
 */
export function checkTools(found: readonly FoundTool[]): CheckedTool[] {
  const known = new Set(groups.map(({ id }) => id));
  const problems: string[] = [];
  const seen = new Map<string, string>();
  const checked: CheckedTool[] = [];
  for (const tool of found) {
    const where = `tools/${tool.group}/${tool.folder}`;
    const own: string[] = [];
    if (!known.has(tool.group)) own.push(`${tool.group} isn’t a group`);
    if (!TOOL_ID.test(tool.folder)) {
      own.push(
        'its folder’s name must be lower-case words joined by -, each starting with a letter',
      );
    }
    own.push(...manifestProblems(tool.manifest));
    const id = (tool.manifest as { id?: unknown } | null)?.id;
    if (typeof id === 'string' && id !== tool.folder) {
      own.push(`its id is ${id}, not its folder’s name`);
    }
    const before = seen.get(tool.folder);
    if (before) own.push(`its id is used by ${before} too`);
    seen.set(tool.folder, where);
    if (own.length > 0) {
      problems.push(...own.map((problem) => `${where}: ${problem}`));
      continue;
    }
    checked.push({
      group: tool.group,
      folder: tool.folder,
      id: tool.folder,
      hasOptions: tool.hasOptions,
      hasHandler: tool.hasHandler,
      hasLaunch: tool.hasLaunch,
    });
  }
  if (problems.length > 0) {
    throw new Error(`The tools have problems:\n${problems.join('\n')}`);
  }
  // As they lie on disk: by group, then by id.
  return checked.sort(
    (a, b) =>
      a.group.localeCompare(b.group, 'en') || a.id.localeCompare(b.id, 'en'),
  );
}

/**
 * The name one of a tool's files is imported by, unique as its folder is:
 * trim-video's handler is trimVideoHandler. The ending keeps it from ever
 * being a word the language keeps for itself.
 */
const nameOf = (id: string, ending: string) =>
  id.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()) + ending;

const HEADER = [
  '// SPDX-License-Identifier: GPL-3.0-or-later',
  '// Written by scripts/catalog.ts from the folders in tools/; don’t change it',
  '// by hand. Run `npm run catalog` after adding, moving or removing a tool.',
];

/** shared/tools/catalog.ts: every tool's manifest and options. */
export function renderCatalog(tools: readonly CheckedTool[]): string {
  const from = (tool: CheckedTool, file: string) =>
    `'../../tools/${tool.group}/${tool.id}/${file}'`;
  return [
    ...HEADER,
    '//',
    '// No Electron, Node or React here or in what it imports: the app’s pages',
    '// read it, so a manifest and an options.ts stay as pure as shared/.',
    '',
    "import type { ToolManifest } from '../../tools/manifest';",
    "import type { Options } from '../tools';",
    ...tools.flatMap((tool) => [
      `import ${nameOf(tool.id, 'Manifest')} from ${from(tool, 'manifest')};`,
      ...(tool.hasOptions
        ? [
            `import { options as ${nameOf(tool.id, 'Options')} } from ${from(tool, 'options')};`,
          ]
        : []),
    ]),
    '',
    '/** One tool, as the sidebar, Home, quick search and its page know it. */',
    'export type CatalogEntry = {',
    '  /** The group it is listed under: the folder it sits in. */',
    '  group: string;',
    '  manifest: ToolManifest;',
    '  /** What its page offers; none where the page builds them itself, as',
    '   *  Download Video does from what a link offers. */',
    '  options?: Options;',
    '};',
    '',
    '/** Every tool, by group and then by id. */',
    'export const catalog: readonly CatalogEntry[] = [',
    ...tools.map(
      (tool) =>
        `  { group: '${tool.group}', manifest: ${nameOf(tool.id, 'Manifest')}${
          tool.hasOptions ? `, options: ${nameOf(tool.id, 'Options')}` : ''
        } },`,
    ),
    '];',
    '',
  ].join('\n');
}

/** src/tools/backends.ts: every tool's handler and launch, for the core. */
export function renderBackends(tools: readonly CheckedTool[]): string {
  const from = (tool: CheckedTool, file: string) =>
    `'../../tools/${tool.group}/${tool.id}/${file}'`;
  const handled = tools.filter((tool) => tool.hasHandler);
  const launched = tools.filter((tool) => tool.hasLaunch);
  return [
    ...HEADER,
    '',
    "import type { Launch } from '../../shared/launcher/launch';",
    "import type { ToolHandler } from './queue';",
    ...handled.map(
      (tool) =>
        `import ${nameOf(tool.id, 'Handler')} from ${from(tool, 'handler')};`,
    ),
    ...launched.map(
      (tool) =>
        `import ${nameOf(tool.id, 'Launch')} from ${from(tool, 'launch')};`,
    ),
    '',
    '/** Each tool that runs its own jobs, and its handler. */',
    'export const handlers: readonly (readonly [string, ToolHandler])[] = [',
    ...handled.map(
      (tool) => `  ['${tool.id}', ${nameOf(tool.id, 'Handler')}],`,
    ),
    '];',
    '',
    '/** Each tool the launcher can run on files it holds, and how. */',
    'export const launches: readonly (readonly [string, Launch])[] = [',
    ...launched.map(
      (tool) => `  ['${tool.id}', ${nameOf(tool.id, 'Launch')}],`,
    ),
    '];',
    '',
  ].join('\n');
}

/** Every `tools/<group>/<id>/` folder, loaded enough to be checked. */
export async function findTools(root: string): Promise<FoundTool[]> {
  const tools = path.join(root, 'tools');
  const folders = (dir: string) =>
    readdirSync(dir).filter((name) =>
      statSync(path.join(dir, name)).isDirectory(),
    );
  const found: FoundTool[] = [];
  for (const group of folders(tools)) {
    for (const folder of folders(path.join(tools, group))) {
      const dir = path.join(tools, group, folder);
      const has = (file: string) => existsSync(path.join(dir, file));
      // A folder with no manifest isn't a tool yet, but nothing may be
      // left half made: say so rather than leave it out.
      const manifest = has('manifest.ts')
        ? (
            (await import(path.join(dir, 'manifest.ts'))) as {
              default?: unknown;
            }
          ).default
        : undefined;
      const options = has('options.ts')
        ? (
            (await import(path.join(dir, 'options.ts'))) as {
              options?: unknown;
            }
          ).options
        : undefined;
      found.push({
        group,
        folder,
        manifest,
        hasOptions: typeof options === 'object' && options !== null,
        hasHandler: has('handler.ts'),
        hasLaunch: has('launch.ts'),
      });
    }
  }
  return found;
}

const run = promisify(execFile);

/** `text` as the project's formatter would leave it, so the check is fair. */
export async function formatted(root: string, file: string, text: string) {
  const bin = path.join(root, 'node_modules', '.bin', 'oxfmt');
  const child = run(bin, [`--stdin-filepath=${file}`], { cwd: root });
  child.child.stdin?.end(text);
  return (await child).stdout;
}

/** Both files' text, as they should be on disk now. */
export async function renderAll(root: string): Promise<Map<string, string>> {
  const tools = checkTools(await findTools(root));
  return new Map([
    [CATALOG_FILE, await formatted(root, CATALOG_FILE, renderCatalog(tools))],
    [
      BACKENDS_FILE,
      await formatted(root, BACKENDS_FILE, renderBackends(tools)),
    ],
  ]);
}

/** The files among `rendered` whose text on disk differs. */
export async function staleFiles(
  root: string,
  rendered: Map<string, string>,
): Promise<string[]> {
  const stale: string[] = [];
  for (const [file, text] of rendered) {
    const now = await readFile(path.join(root, file), 'utf8').catch(() => '');
    if (now !== text) stale.push(file);
  }
  return stale;
}

/** Writes what renderAll gave. */
export async function writeAll(
  root: string,
  rendered: Map<string, string>,
): Promise<void> {
  for (const [file, text] of rendered) {
    await writeFile(path.join(root, file), text);
  }
}

async function main(): Promise<void> {
  const root = path.resolve(__dirname, '..');
  const rendered = await renderAll(root);
  if (process.argv.includes('--check')) {
    const stale = await staleFiles(root, rendered);
    if (stale.length > 0) {
      throw new Error(`Out of date: ${stale.join(', ')}. Run npm run catalog.`);
    }
    return;
  }
  await writeAll(root, rendered);
  console.log(`Wrote ${[...rendered.keys()].join(' and ')}.`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
