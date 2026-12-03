// SPDX-License-Identifier: GPL-3.0-or-later
// Starts a new tool: its manifest, options and handler in
// tools/<group>/<id>/, and the catalogue written again to list it. Its page
// lives in the app, so this ends by printing the one command to run there.
//
//   npm run new-tool -- video loop-video "Loop Video"

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { groups } from '../tools/groups';
import { formatted, renderAll, TOOL_ID, writeAll } from './catalog';

export type NewTool = { group: string; id: string; name: string };

/** trim-video → Trim Video: a tool's name in Title Case, from its id. */
export const nameFromId = (id: string) =>
  id
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');

/**
 * The new tool the arguments ask for, or why they can't be one: a known
 * group, an id that can be a folder and a route, and a name of plain words.
 * Whether the folder exists already is asked apart, as it needs the disk.
 */
export function readArguments(
  args: readonly string[],
): NewTool | { problem: string } {
  const [group, id, name = id ? nameFromId(id) : ''] = args;
  if (!group || !id) {
    return { problem: 'Say the group and the id: video loop-video' };
  }
  if (!groups.some((known) => known.id === group)) {
    return {
      problem: `${group} isn’t a group. Groups: ${groups.map((known) => known.id).join(', ')}.`,
    };
  }
  if (!TOOL_ID.test(id)) {
    return {
      problem:
        'An id is lower-case words joined by -, each starting with a letter.',
    };
  }
  // Written into the manifest as a quoted string, so kept to words.
  if (!/^[\p{L}\p{N}][\p{L}\p{N} &+,.()’-]*$/u.test(name) || name.length > 60) {
    return { problem: 'A name is a few plain words, such as Loop Video.' };
  }
  return { group, id, name };
}

/** The new tool's files, by name, as they are first written. */
export function newToolFiles(tool: NewTool): Map<string, string> {
  const icon = groups.find((known) => known.id === tool.group)?.icon ?? '';
  const header = '// SPDX-License-Identifier: GPL-3.0-or-later';
  return new Map([
    [
      'manifest.ts',
      [
        header,
        "import { defineTool } from '../../manifest';",
        '',
        'export default defineTool({',
        `  id: '${tool.id}',`,
        `  name: '${tool.name}',`,
        "  description: 'What it does, in one sentence.',",
        '  // Its group’s icon until it has one of its own.',
        `  icon: '${icon}',`,
        '});',
        '',
      ].join('\n'),
    ],
    [
      'options.ts',
      [
        header,
        "import { defineOptions } from '../../options';",
        '',
        '// What its page offers beside its files; none yet.',
        'export const options = defineOptions({});',
        '',
      ].join('\n'),
    ],
    [
      'handler.ts',
      [
        header,
        "import { defineHandler } from '../../backend';",
        "import { options } from './options';",
        '',
        '// Its work, run by the core once for each file the person gives it.',
        'export default defineHandler({',
        '  options,',
        '  async run() {',
        `    throw new Error('${tool.name} can’t run yet.');`,
        '  },',
        '});',
        '',
      ].join('\n'),
    ],
  ]);
}

async function main(): Promise<void> {
  const root = path.resolve(__dirname, '..');
  const asked = readArguments(process.argv.slice(2));
  if ('problem' in asked) throw new Error(asked.problem);
  const dir = path.join(root, 'tools', asked.group, asked.id);
  // An id is the tool's route and key, so it is used once in any group.
  const taken = groups.find((group) =>
    existsSync(path.join(root, 'tools', group.id, asked.id)),
  );
  if (taken) {
    throw new Error(`tools/${taken.id}/${asked.id} is there already.`);
  }
  await mkdir(dir, { recursive: true });
  for (const [file, text] of newToolFiles(asked)) {
    const relative = path.join('tools', asked.group, asked.id, file);
    await writeFile(
      path.join(root, relative),
      await formatted(root, relative, text),
      { flag: 'wx' },
    );
  }
  await writeAll(root, await renderAll(root));
  console.log(
    [
      `Made tools/${asked.group}/${asked.id}/ and listed it in the catalogue.`,
      'Now make its page in the app, which reads it once this is released:',
      `  npm run new-tool -- ${asked.group} ${asked.id}`,
    ].join('\n'),
  );
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
