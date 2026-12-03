// The launcher's real items for ranking tests: every tool, read from its
// manifest.ts as text (the manifests import icons and images, which plain
// Node can't load), and the app commands. Not a test itself.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { APP_COMMANDS } from '../../shared/launcher/commands';
import type { LauncherItem } from '../../shared/launcher/types';

const toolsDir = path.join(__dirname, '..', '..', 'tools');

/** A quoted string's text, from source: 'Video to GIF' → Video to GIF. */
const strings = (source: string) =>
  [...source.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((match) =>
    match[1].replace(/\\'/g, "'"),
  );

function readTool(file: string): LauncherItem {
  const source = readFileSync(file, 'utf8');
  const field = (name: string) =>
    new RegExp(`\\b${name}: '((?:[^'\\\\]|\\\\.)*)'`).exec(source)?.[1];
  const id = field('id');
  const name = field('name');
  if (!id || !name) throw new Error(`No id or name in ${file}`);
  const keywords = /\bkeywords: \[([\s\S]*?)\]/.exec(source);
  // On a line of its own, or the next, in single or double quotes.
  const description = /\bdescription:\s*(['"])((?:(?!\1)[^\\]|\\.)*)\1/.exec(
    source,
  )?.[2];
  return {
    id: `tool:${id}`,
    source: 'tool',
    title: name,
    keywords: keywords ? strings(keywords[1]) : undefined,
    description,
    actions: ['open'],
  };
}

export const toolItems: LauncherItem[] = readdirSync(toolsDir, {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .flatMap((group) =>
    readdirSync(path.join(toolsDir, group.name), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((tool) => path.join(toolsDir, group.name, tool.name, 'manifest.ts')),
  )
  .map(readTool);

// As the launcher lists them: not one reached by a key alone.
export const commandItems: LauncherItem[] = APP_COMMANDS.filter(
  (command) => !('unlisted' in command),
).map((command) => ({
  id: command.id,
  source: 'command',
  title: command.title,
  keywords: [...command.keywords],
  actions: ['run'],
}));

export const allItems = [...toolItems, ...commandItems];

/** A few apps every Mac has, as main lists them, so the ranking cases can
 *  check that a tool's everyday words never put it above an app that is
 *  named so. */
export const appItems: LauncherItem[] = [
  'Mail',
  'Notes',
  'Music',
  'Photos',
  'System Settings',
  'QuickTime Player',
  'Preview',
].map((name) => ({
  id: `app:/System/Applications/${name}.app`,
  source: 'app',
  title: name,
  actions: ['open'],
}));
